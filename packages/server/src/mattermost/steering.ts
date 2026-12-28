import type { AgentChatMessage, ConversationRef } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import type { ConversationRoute, SecretBox, SenderProfile, WorkspaceMessages } from "../workspace/messages.js"
import type { MattermostClient } from "./client.js"

// Older entries stored just the link ID. Keep the post time even after revocation
// so out-of-order delivery cannot restore access or admit pre-grant messages.
type Grant = { at: number; linkId?: string }

type ThreadAccess = {
  owner: string; link: string; session: string; asleep?: boolean
  policyId?: string; members: Record<string, Grant | string>
}

const key = (ref: ConversationRef) => `mattermost:thread-access:${ref.installation}:${ref.conversation}:${ref.thread}`

function grant(thread: ThreadAccess, sender: string): Grant | undefined {
  const entry = thread.members[sender]
  return typeof entry === "string" ? { at: 0, linkId: entry } : entry
}

function permitted(thread: ThreadAccess, owner: SenderProfile, sender: SenderProfile, at: number) {
  if (thread.asleep || thread.owner !== owner.senderId || thread.link !== owner.linkId
    || owner.account.teamId !== sender.account.teamId) return false
  // Older grants predate policy IDs. Changing policy invalidates them even after switching back.
  if (owner.allowOrganization) return true
  const entry = grant(thread, sender.senderId)
  return (thread.policyId ?? thread.link) === owner.policyId && entry?.linkId === sender.linkId && entry.at < at
}

export class MattermostSteering {
  constructor(private readonly store: Store, private readonly box: SecretBox, private readonly messages: WorkspaceMessages,
    private readonly client: MattermostClient, private readonly signal: AbortSignal) {}

  private async read(id: string) {
    return this.box.open<ThreadAccess>(id, await this.store.getGatewayGrant(id))
  }

  // Wait for the actual binding so a rejected setup command cannot reserve a thread.
  async bound(message: AgentChatMessage, session: string, owner: string) {
    const { ref } = message
    if (ref.direct || !ref.thread || owner !== message.sender.id) return
    const id = key(ref)
    const link = await this.messages.profileId(ref.installation, owner)
    if (!link) return
    await this.store.updateGatewayGrant(id, async raw => {
      const current = this.box.open<ThreadAccess>(id, raw)
      if (current && (current.owner !== owner || (current.link === link && current.session === session))) return raw
      return this.box.seal(id, { owner, link, session, members: {} })
    })
  }

  // Switching harnesses continues the same thread. Move its grants with the conversation binding.
  async move(tx: Store, ref: ConversationRef, owner: SenderProfile, from: string, to: string) {
    const id = key(ref)
    await tx.updateGatewayGrant(id, async raw => {
      const current = this.box.open<ThreadAccess>(id, raw)
      if (current?.owner !== owner.senderId || current.link !== owner.linkId || current.session !== from) return raw
      return this.box.seal(id, { ...current, session: to })
    })
  }

  /** true continues owner routing. Other senders may only contribute a prompt. */
  async route(message: AgentChatMessage, sender: SenderProfile, command: boolean): Promise<true | ConversationRoute | undefined> {
    const { ref } = message
    const { installation, conversation: channel, thread } = ref
    const id = key(ref)
    const access = await this.read(id)
    if (!access) return true
    if (access.owner === sender.senderId) {
      if (access.asleep && access.link === sender.linkId) {
        if (!message.mentioned) return
        await this.store.updateGatewayGrant(id, async raw => {
          const current = this.box.open<ThreadAccess>(id, raw)
          return current?.link === sender.linkId ? this.box.seal(id, { ...current, asleep: false }) : raw
        })
      }
      return true
    }
    if (command || message.files.length || access.asleep) return
    const owner = await this.messages.profile(installation, access.owner)
    if (!owner || !permitted(access, owner, sender, message.receivedAt)) return
    const allowed = async () => {
      const [ownerMember, senderMember, local] = await Promise.all([
        this.client.isMember(channel, owner.senderId, this.signal),
        this.client.isMember(channel, sender.senderId, this.signal),
        this.client.isLocalTeammate(channel, sender.senderId, this.signal),
      ])
      if (!ownerMember || !senderMember || !local || this.signal.aborted) return false
      const [current, profile, participant] = await Promise.all([
        this.read(id), this.messages.profile(installation, owner.senderId), this.messages.profile(installation, sender.senderId),
      ])
      return !!current && current.session === access.session && !!profile && profile.linkId === owner.linkId
        && profile.policyId === owner.policyId && participant?.linkId === sender.linkId
        && permitted(current, profile, participant, message.receivedAt)
        && (profile.allowOrganization || grant(current, sender.senderId)?.at === grant(access, sender.senderId)?.at)
        && await this.messages.ownsConversation(installation, owner.senderId, `${channel}:${thread}`,
          { id: access.session, userId: owner.account.userId, teamId: owner.account.teamId })
    }
    return { owner, allowed, disableTools: true, source: { ownerId: owner.senderId } }
  }

  change({ ref, receivedAt }: AgentChatMessage, sender: SenderProfile, op: "allow" | "revoke" | "sleep", args: string): ConversationRoute {
    const { installation, conversation: channel } = ref
    const id = key(ref)
    return { owner: sender, configure: async session => {
      if (!session || !await this.client.isMember(channel, sender.senderId, this.signal)) return "Start your own session in this thread first."
      if (op !== "sleep" && sender.allowOrganization) {
        return "Anyone in your organization can steer. Switch to Only me in Mattermost settings to limit access."
      }
      const username = /^@([\w.-]{1,64})$/.exec(args)?.[1]
      const user = username && await this.client.userByName(username, this.signal).catch(() => undefined)
      if (op !== "sleep" && (!user || user === sender.senderId)) return `Use \`!${op} @teammate\`.`
      const target = op === "allow" && user ? await this.messages.profile(installation, user) : undefined
      if (op === "allow" && (!target || target.account.teamId !== sender.account.teamId ||
        !await this.client.isMember(channel, target.senderId, this.signal) ||
        !await this.client.isLocalTeammate(channel, target.senderId, this.signal))) return "Choose a linked teammate in this channel."
      let changed = false
      await this.store.updateGatewayGrant(id, async (raw, tx) => {
        const state = this.box.open<ThreadAccess>(id, raw)
        if (!state || state.owner !== sender.senderId || state.link !== sender.linkId || state.session !== session.id
          || !await this.messages.profileUnchanged(tx, installation, sender)) return raw
        if ((state.policyId ?? state.link) !== sender.policyId) state.members = {}
        state.policyId = sender.policyId
        if (op === "sleep") state.asleep = true
        else if (user) {
          const previous = grant(state, user)
          if (previous && (previous.at > receivedAt || (previous.at === receivedAt && op === "allow"))) return raw
          if (target && !await this.messages.profileUnchanged(tx, installation, target)) return raw
          state.members[user] = { at: receivedAt, linkId: target?.linkId }
        }
        changed = true
        return this.box.seal(id, state)
      })
      if (!changed) return "Thread access changed. Try again."
      if (op === "sleep") return "Paused. Mention me again to resume."
      return op === "allow" ? "Teammate can now steer this session." : "Teammate access revoked."
    } }
  }
}
