import { profileNamePattern, stripFeedbackQuotes } from "@moyai/shared"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { WorkspaceSessions } from "../workspace/messages.js"

export type ChatSessions = WorkspaceSessions & Partial<Pick<SessionOrchestrator,
  "switchHarness" | "listHarnesses" | "listEnabledHarnesses" | "goals">>

export type SessionCommand =
  | { action: "model"; modelId?: string }
  | { action: "agent"; harnessId?: string; modelId?: string }
  | { action: "effort"; effort?: string }
  | { action: "feedback"; expectations: string }
  | { action: "goal"; op: "status" | "pause" | "resume" | "cancel" }
  | { action: "profile"; op: "list" } | { action: "profile"; op: "apply" | "save" | "delete"; name: string }
  | { action: "pin"; pinned: boolean }
  | { action: "help" }

const profileOps: Record<string, "save" | "delete"> = {
  save: "save", delete: "delete", remove: "delete", rm: "delete",
}

/** Only intercept known controls. Other prefixed prompts (e.g. /review) belong to the agent. */
export function parseSessionCommand(text: string): SessionCommand | undefined {
  const trimmed = text.trim()
  const [keyword, ...rest] = trimmed.split(/\s+/)
  if (!keyword.startsWith("!") && !keyword.startsWith("/")) return
  const action = keyword.slice(1).toLowerCase()
  if (action === "help" || action === "commands") return { action: "help" }
  if (action === "flag" || action === "feedback") {
    return { action: "feedback", expectations: stripFeedbackQuotes(trimmed.slice(keyword.length)) }
  }
  if (action === "goal") {
    if (!rest.length) return { action: "goal", op: "status" }
    const op = rest.length === 1 ? rest[0].toLowerCase() : undefined
    if (op === "status" || op === "pause" || op === "resume" || op === "cancel") return { action: "goal", op }
    // A new objective is a prompt for the agent, which creates the goal itself.
    return
  }
  // `/pin the dependency versions` is a prompt for the agent.
  if (action === "pin" || action === "unpin") return rest.length ? undefined : { action: "pin", pinned: action === "pin" }
  if (action !== "model" && action !== "effort" && action !== "agent" && action !== "harness"
    && action !== "profile" && action !== "profiles") return
  // Pasted identifiers may be wrapped in code formatting.
  const args = rest.map(arg => {
    let start = 0
    let end = arg.length
    while (arg[start] === "`") start++
    while (end > start && arg[end - 1] === "`") end--
    return arg.slice(start, end)
  })
  if (args.every(arg => arg && !/[<>]/.test(arg))) {
    if (action === "model" && args.length <= 1) return { action: "model", modelId: args[0] }
    if (action === "effort" && args.length <= 1) return { action: "effort", effort: args[0]?.toLowerCase() }
    if ((action === "agent" || action === "harness") && args.length <= 2) {
      return { action: "agent", harnessId: args[0], modelId: args[1] }
    }
    if (action === "profile" || action === "profiles") {
      if (!args.length) return { action: "profile", op: "list" }
      const first = args[0].toLowerCase()
      const op = Object.hasOwn(profileOps, first) ? profileOps[first] : undefined
      // A bare op word ("profile save") is missing its name and asks for usage.
      const name = args.length === 1 && !op ? first : args.length === 2 && op ? args[1].toLowerCase() : ""
      if (profileNamePattern.test(name)) return { action: "profile", op: op ?? "apply", name }
    }
  }
  return { action: "help" }
}
