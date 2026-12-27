import { threadProgress } from "../agentchat/progress.js"
import type { WorkspaceProgress } from "../workspace/messages.js"
import type { MattermostClient } from "./client.js"

/** Each turn owns only the bot's reaction on the prompt, never a shared thread root. */
export function postProgress(client: MattermostClient, postId: string, botId: string, signal: AbortSignal) {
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
  return {
    start() {
      // A fast answer needs no extra notifications. Commands and duplicates never start a turn.
      activity.update("running")
      delay = setTimeout(activity.start, 1500).unref()
    },
    update: (phase: WorkspaceProgress) => activity.update(phase),
    finish() {
      clearTimeout(delay)
      return activity.finish()
    },
  }
}
