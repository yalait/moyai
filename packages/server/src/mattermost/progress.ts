import { threadProgress } from "../agentchat/progress.js"
import type { ConversationRef } from "../agentchat/types.js"
import type { WorkspaceProgress } from "../workspace/messages.js"
import { MattermostApiError, type MattermostClient } from "./client.js"

const phases: Record<WorkspaceProgress, string> = {
  queued: "Waiting in the queue…", starting: "Opening the workspace…", running: "Working…", tool: "Using tools…",
}

/** Per-prompt progress; never change the user's post or a shared thread root. */
export function postProgress(client: MattermostClient, postId: string, botId: string, signal: AbortSignal, ref: ConversationRef) {
  let current: string | undefined
  let delay: NodeJS.Timeout | undefined
  const activity = threadProgress(async status => {
    const next = !status || signal.aborted ? undefined : status.phase === "tool" ? "wrench" : "hourglass_flowing_sand"
    if (next === current) return
    if (current) {
      // Cleanup should still run during a graceful shutdown.
      await client.unreact(postId, botId, current, AbortSignal.timeout(3000))
      current = undefined
    }
    if (!next || signal.aborted) return
    // A timed-out POST may have succeeded. Remember it for the final clear.
    current = next
    await client.react(postId, botId, next, AbortSignal.any([signal, AbortSignal.timeout(3000)]))
  })
  // No native assistant status: on long turns reuse one thread post for the first reply.
  // Do not publish tool names, arguments, or arbitrary event details to the channel.
  let textDelay: NodeJS.Timeout | undefined
  let attempted = false
  let placeholder: string | undefined
  let previous: string | undefined
  const text = threadProgress(async status => {
    if (!status || signal.aborted || previous === status.status) return
    previous = status.status
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(3000)])
    if (placeholder) {
      await client.edit(placeholder, status.status, timeout)
    } else if (!attempted) {
      attempted = true // A timed-out create may already have reached the server.
      const root = ref.direct ? ref.replyRoot : ref.thread
      if (root) placeholder = (await client.send(ref.conversation, root, status.status, timeout)).id
    }
  })
  text.update("running", phases.running)
  async function stopText() {
    clearTimeout(textDelay)
    await text.finish()
  }
  async function discard(id: string) {
    await client.removePost(id, AbortSignal.timeout(3000)).catch(() => {})
  }
  return {
    start() {
      // A fast answer needs no extra notifications. Commands and duplicates never start a turn.
      activity.update("running")
      textDelay = setTimeout(text.start, 7000).unref()
      delay = setTimeout(activity.start, 1500).unref()
    },
    update(phase: WorkspaceProgress, detail?: string) {
      activity.update(phase)
      text.update(phase, detail === "Writing response…" ? detail : phases[phase])
    },
    async replace(message: string) {
      await stopText()
      const id = placeholder
      if (!id) return
      placeholder = undefined
      try {
        await client.edit(id, message, signal)
        return id
      } catch (error) {
        // Only fall back to POST on a definite refusal. Never delete or duplicate
        // an answer when the edit might actually have succeeded.
        if (!(error instanceof MattermostApiError) || error.status < 400 || error.status >= 500 || error.status === 408) throw error
        if (error.status !== 403 && error.status !== 404) {
          placeholder = id // Reuse it if AgentChat retries, or discard it on finish.
          throw error
        }
        if (error.status === 403) await discard(id)
      }
    },
    async finish() {
      clearTimeout(delay)
      await Promise.all([activity.finish(), stopText()])
      if (placeholder) await discard(placeholder)
    },
  }
}
