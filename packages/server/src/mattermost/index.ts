import type pg from "pg"
import { AgentChatSurface, type AgentChatConfig, type AgentChatDeps } from "../agentchat/surface.js"
import type { AgentChatReceipt, AgentChatReply, ConversationRef } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type WorkspaceSessions } from "../workspace/messages.js"
import { MattermostApiError, MattermostClient, type MattermostSettings } from "./client.js"
import { mattermostDefinition } from "./definition.js"
import { MattermostReceiver } from "./receiver.js"

function render(ref: ConversationRef, reply: AgentChatReply) {
  const card = reply.card
  if (card?.kind === "signIn" && !ref.direct) return "Send me `link` in a direct message to connect your Moyai account."
  if (card?.kind === "link" || card?.kind === "signIn") return `${card.text}\n\n[${card.label}](${card.url})`
  return reply.text
}

export class MattermostChat extends AgentChatSurface {
  private readonly client: MattermostClient
  private readonly receiver: MattermostReceiver
  private running?: Promise<void>

  constructor(settings: MattermostSettings, store: Store, config: AgentChatConfig, sessions: WorkspaceSessions,
    deps: AgentChatDeps = {}, pool?: pg.Pool) {
    super(mattermostDefinition, store, config, sessions, deps)
    assertWorkspaceEncryptionSecret(config.sessionSecret)
    this.client = new MattermostClient(settings)
    this.receiver = new MattermostReceiver(settings, this.client, store, pool, async message => {
      if (message.text) return this.handleMessage(message)
      await this.deliverReply(`mattermost:hint:${message.ref.installation}:${message.id}`, message.ref,
        "Send a text question here, or use the Moyai web app for attachments.")
    })
  }

  override get supportsAccountLinking() { return true }
  override async currentInstallation() { return this.receiver.installation }

  override start() {
    this.running ??= this.receiver.run(this.abort.signal).catch(() => console.warn("Mattermost receiver stopped"))
  }

  override async close() {
    await super.close()
    await this.running
  }

  override async isMember(ref: ConversationRef, senderId: string) {
    return ref.installation === this.receiver.installation
      && this.client.isMember(ref.conversation, senderId, this.abort.signal)
  }

  async sendReply(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt> {
    if (ref.installation !== this.receiver.installation) throw new Error("Mattermost installation unavailable")
    const sent = await this.client.send(ref.conversation, ref.direct ? undefined : ref.thread, render(ref, reply), this.abort.signal)
    return { ref, messageId: sent.id }
  }

  override async editReply({ ref, messageId }: AgentChatReceipt, reply: AgentChatReply) {
    if (!messageId || ref.installation !== this.receiver.installation) throw new Error("Mattermost reply unavailable")
    await this.client.edit(messageId, render(ref, reply), this.abort.signal)
  }

  isRejected(error: unknown) {
    return error instanceof MattermostApiError && error.status >= 400 && error.status < 500 && error.status !== 408
  }

  override retryAfterMs(error: unknown) {
    return error instanceof MattermostApiError ? error.retryAfterMs : undefined
  }
}
