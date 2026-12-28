import type { Session } from "@moyai/shared"
import type { ConversationRef } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import type { SessionWake } from "../runtime/session-wakes.js"
import type { SecretBox } from "../workspace/messages.js"

export type TurnWatch = { ref: ConversationRef; senderId: string; linkId: string; cursor: number; expires: number }
export const watchKey = (installation: string, runId = "") => `mattermost:watch:${installation}:${runId}`

export async function watchTurn(tx: Store, box: SecretBox, runId: string, watch: Omit<TurnWatch, "expires">) {
  const key = watchKey(watch.ref.installation, runId)
  await tx.updateGatewayGrant(key, async current => current ?? box.seal(key, { ...watch, expires: Date.now() + 24 * 60 * 60_000 }))
}

/** Only a connector wake can resume a Mattermost DM. Rebuild an allowlisted source
 * from the original event; never replay files, a write destination, or a user's instructions. */
export async function mattermostContinuation(tx: Store, box: SecretBox, session: Session, wake: SessionWake) {
  if (!wake.mattermost || !wake.connectorId || wake.slack || session.botId || session.taskKey || session.unpersonalized
    || session.isBotChat || session.userId !== wake.userId || session.teamId !== wake.teamId) return
  const { installation, channel, senderId, linkId, replyRoot } = wake.mattermost
  const origin = (await tx.turnStart(session.id, wake.originRunId))?.source as Record<string, string> | undefined
  if (!origin || origin.kind !== "mattermost" || origin.delivery !== "dm" || origin.ownerId || origin.agentAuthored
    || origin.mattermostTarget || origin.connectorId || origin.channel !== channel || origin.replyRoot !== replyRoot
    || origin.senderId !== senderId || origin.linkId !== linkId) return
  const sender = `mattermost:sender:${installation}:${senderId}`
  const link = box.open<{ linkId: string; account?: Pick<Session, "userId" | "teamId">; allowTools?: boolean }>(sender, await tx.getGatewayGrant(sender))
  const binding = `mattermost:conversation:${installation}:${senderId}:${session.userId}:${channel}`
  if (!link?.allowTools || link.linkId !== linkId || link.account?.userId !== session.userId || link.account.teamId !== session.teamId
    || box.open<{ id: string }>(binding, await tx.getGatewayGrant(binding))?.id !== session.id) return
  const ref: ConversationRef = { surface: "mattermost", installation, conversation: channel, direct: true, replyRoot }
  const source: Record<string, string> = { kind: "mattermost", delivery: "dm", channel, senderId, linkId, installation,
    ts: origin.ts, botUserId: origin.botUserId, ...(replyRoot && { replyRoot }) }
  return {
    ownerTools: true, ownerText: wake.prompt, message: { text: wake.prompt, source },
    onQueued: (store: Store, runId: string, cursor: number) => watchTurn(store, box, runId, { ref, senderId, linkId, cursor }),
  }
}
