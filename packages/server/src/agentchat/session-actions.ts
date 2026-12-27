import type { HarnessEntry, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { GoalSummary } from "../runtime/goals.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"

export const modelIdMax = 512

export function matchHarness(harnesses: HarnessEntry[], wanted: string) {
  return harnesses.find(harness =>
    [harness.id, harness.slug, harness.name].some(name => name.toLowerCase() === wanted.toLowerCase()))
}

export async function setSessionModel(store: Store, session: Session, modelId: string, known: boolean) {
  if (modelId.length > modelIdMax) return "That model id is too long."
  if (modelId === session.modelId) return `Already using \`${modelId}\`.`
  // A level picked for the previous model may not exist on this one.
  const updated = await store.updateSession(session.id, { modelId, reasoningEffort: null })
  if (!updated) return "Start a session in this thread first."
  const resetNote = session.reasoningEffort ? " Reasoning effort is back to the model’s default." : ""
  return `Switching to \`${modelId}\` from the next turn.${resetNote}${known ? "" : " If the model id is wrong, the turn will fail — send `!model` to check."}`
}

/** Owner controls for this session's persistent goal; the agent creates goals via goal_create. */
export async function goalCommand(goals: SessionOrchestrator["goals"] | undefined, session: Session, op: "status" | "pause" | "resume" | "cancel"): Promise<string> {
  if (!goals) return "Goals aren’t available here."
  const missing = "No goal in this session. Ask for one with `!goal <objective>`."
  if (op === "status") {
    const goal = await goals.status(session.id)
    return goal ? formatGoal(goal) : missing
  }
  const result = op === "pause" ? await goals.pause(session)
    : op === "resume" ? await goals.resume(session) : await goals.cancel(session)
  if (result === null) return missing
  if (typeof result === "string") return result
  return op === "pause" ? "Goal paused; no checks run until `!goal resume`."
    : op === "resume" ? "Goal resumed; it checks again now."
      : "Goal cancelled."
}

function formatGoal(goal: GoalSummary) {
  return [
    `Goal (${goal.state}): ${goal.objective}`,
    `Done when:\n${goal.criteria.map(criterion =>
      `• ${criterion.status === "passed" ? "✅" : criterion.status === "failed" ? "❌" : "⬜"} ${criterion.text}${criterion.evidence ? ` — ${criterion.evidence}` : ""}`).join("\n")}`,
    goal.note ? `Latest note: ${goal.note}` : "",
    `Working turns used: ${goal.maxTicks === null ? goal.ticks : `${goal.ticks}/${goal.maxTicks}`}${goal.expiresAt === null ? "" : ` · expires ${goal.expiresAt.slice(0, 16).replace("T", " ")} UTC`}`,
  ].filter(Boolean).join("\n")
}
