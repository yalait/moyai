import { progressDetail, threadProgress } from "../agentchat/progress.js"
import type { ConversationRef } from "../agentchat/types.js"
import type { WorkspaceProgress } from "../workspace/messages.js"
import { MattermostApiError, type MattermostClient } from "./client.js"

const phases: Record<WorkspaceProgress, string> = {
  queued: "Waiting in the queue…", starting: "Opening the workspace…", running: "Working…", tool: progressDetail.tool,
}

const details = new Set<string>(Object.values(progressDetail))
function label(phase: WorkspaceProgress, detail?: string) {
  if (detail === progressDetail.signIn) return "Waiting for sign-in in Moyai…"
  if (detail === progressDetail.resumed) return "Continuing the task…"
  return detail && details.has(detail) ? detail : phases[phase]
}

/** Per-prompt progress; never change the user's post or a shared thread root. */
export function postProgress(client: MattermostClient, postId: string, botId: string, signal: AbortSignal, ref: ConversationRef) {
  let current: string | undefined
  let delay: NodeJS.Timeout | undefined
  let closing: Promise<void> | undefined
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
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(3000)])
    if (placeholder) {
      await client.edit(placeholder, status.status, timeout)
      previous = status.status
    } else if (!attempted) {
      attempted = true // A timed-out create may already have reached the server.
      const root = ref.direct ? ref.replyRoot : ref.thread
      if (root) placeholder = (await client.send(ref.conversation, root, status.status, timeout)).id
      if (placeholder) previous = status.status
    }
  })
  async function stopText() {
    clearTimeout(textDelay)
    await text.finish()
  }
  async function discard(id: string) {
    await client.removePost(id, AbortSignal.timeout(3000)).catch(() => {})
  }
  function update(phase: WorkspaceProgress, detail?: string) {
    activity.update(phase)
    text.update(phase, label(phase, detail))
  }
  function finish() {
    signal.removeEventListener("abort", finish)
    clearTimeout(delay)
    return closing ??= Promise.all([activity.finish(), stopText()]).then(async () => {
      const id = placeholder
      placeholder = undefined
      if (id) await discard(id)
    })
  }
  return {
    start(phase: "queued" | "running" = "running") {
      if (closing || signal.aborted) return
      update(phase)
      // Admission and execution share one set of timers, measured from the first queue event.
      if (delay) return
      signal.addEventListener("abort", finish, { once: true })
      textDelay = setTimeout(text.start, 7000).unref()
      delay = setTimeout(activity.start, 1500).unref()
    },
    update,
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
    finish,
  }
}
