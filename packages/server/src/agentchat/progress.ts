import type { WorkspaceProgress } from "../workspace/messages.js"

export const statusRefreshMs = 60_000
const statusUpdateMs = 1500
export const progressText: Record<WorkspaceProgress, string> = {
  queued: "is getting ready…",
  starting: "is opening the workspace…",
  running: "is working…",
  tool: "is using tools…",
}

/** Safe for persistent chat posts. Runner-provided status messages are not part of this list. */
export const progressDetail = {
  command: "Running command…", edit: "Editing files…", read: "Reading files…", search: "Searching codebase…",
  tool: "Using tools…", ready: "Workspace ready…", writing: "Writing response…",
  signIn: "is waiting for you to open Moyai…", resumed: "is continuing the task…",
} as const

export const statusPriority: Record<WorkspaceProgress, number> = { queued: 0, starting: 1, running: 2, tool: 3 }

export type ThreadStatus = { phase: WorkspaceProgress; status: string; priority: number; updatedAt: number }

/** Serialize status writes and clear after the last in-flight update, even on failure. */
export function threadProgress(write: (status: ThreadStatus | undefined) => Promise<void>) {
  let next: ThreadStatus | undefined
  let active = false
  let closed = false
  let lastSent = -Infinity
  let pending: Promise<void> | undefined
  let clearing: Promise<void> | undefined
  let trailing: NodeJS.Timeout | undefined
  let refresh: NodeJS.Timeout | undefined
  const publish = () => {
    if (!active || closed || !next || pending || trailing) return
    const delay = statusUpdateMs - (Date.now() - lastSent)
    if (delay > 0) {
      trailing = setTimeout(() => {
        trailing = undefined
        publish()
      }, delay).unref()
      return
    }
    const sending = next
    lastSent = Date.now()
    pending = write(sending).catch(() => {}).finally(() => {
      pending = undefined
      if (next !== sending) publish()
    })
  }
  return {
    start() {
      if (closed || active) return
      active = true
      refresh = setInterval(publish, statusRefreshMs).unref()
      publish()
    },
    update(phase: WorkspaceProgress, detail?: string) {
      const status = detail ?? progressText[phase]
      const priority = statusPriority[phase]
      if (closed || (next?.status === status && next.priority === priority)) return
      next = { phase, status, priority, updatedAt: Date.now() }
      publish()
    },
    finish() {
      if (closed) return clearing
      closed = true
      clearTimeout(trailing)
      clearInterval(refresh)
      if (lastSent === -Infinity) return
      // Serialize the clear behind any in-flight write, but skip the cooldown.
      clearing = (pending ? pending.then(() => write(undefined)) : write(undefined)).catch(() => {})
      return clearing
    },
  }
}
