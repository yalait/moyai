import type { Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import type { MattermostClient } from "./client.js"

export interface MattermostThreadStart {
  key: string
  installation: string
  botId: string
  senderId: string
  sessionId: string
  linkId: string
  text: string
  origin: { channelId: string; rootId?: string }
  channelId: string
  messageId: string
  createdAt: number
}

export interface MattermostThreadStartAuthority {
  revalidate(record: MattermostThreadStart): Promise<boolean>
  /** Admit the verified root; this callback must not post a Mattermost message. */
  start(record: MattermostThreadStart): Promise<boolean>
}

const prefix = (installation: string) => `mattermost-thread-start:${installation}:`
const ttlMs = 24 * 60 * 60 * 1000
const maxPerInstallation = 128

/** Durable, encrypted receipts for confirmed agent-authored thread roots. */
export class MattermostThreadStarts {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly client: Pick<MattermostClient, "post">,
    private readonly authority: MattermostThreadStartAuthority,
    private readonly signal: AbortSignal,
    private readonly now: () => number = Date.now,
  ) {}

  /** Remember only after Mattermost returned a confirmed root id. */
  async remember(input: Omit<MattermostThreadStart, "createdAt">): Promise<boolean> {
    if (!input.key || !input.installation || !input.botId || !input.senderId || !input.sessionId || !input.linkId || !input.text || !input.origin.channelId || !input.channelId || !input.messageId) return false
    const storageKey = prefix(input.installation) + input.key
    let created = false
    await this.store.updateGatewayGrant(storageKey, async (encrypted, tx) => {
      if (encrypted) return encrypted
      const rows = await tx.listGatewayGrants(prefix(input.installation))
      const live = rows.filter(row => {
        const prior = this.box.open<MattermostThreadStart>(row.key, row.encrypted)
        return !!prior && this.now() - prior.createdAt <= ttlMs
      })
      if (live.length >= maxPerInstallation) return null
      created = true
      return this.box.seal(storageKey, { ...input, createdAt: this.now() })
    })
    return created
  }

  /** Use for both immediate post-send admission and startup recovery. */
  async admit(record: MattermostThreadStart): Promise<boolean> {
    if (this.now() - record.createdAt > ttlMs) {
      await this.remove(record)
      return false
    }
    if (!await this.authority.revalidate(record)) {
      await this.remove(record)
      return false
    }
    let root
    try {
      root = await this.client.post(record.messageId, this.signal)
    } catch {
      return false
    }
    if (root.id !== record.messageId || root.channel_id !== record.channelId || root.user_id !== record.botId
      || root.root_id || root.delete_at || root.message !== record.text) {
      await this.remove(record)
      return false
    }
    const started = await this.authority.start(record).catch(() => false)
    if (started) await this.remove(record)
    return started
  }

  async recoverPending(installation: string): Promise<number> {
    const rows = await this.store.listGatewayGrants(prefix(installation))
    let admitted = 0
    for (const { key, encrypted } of rows) {
      const record = this.box.open<MattermostThreadStart>(key, encrypted)
      if (!record || record.installation !== installation) continue
      if (this.now() - record.createdAt > ttlMs) {
        await this.store.updateGatewayGrant(key, async () => null)
        continue
      }
      if (await this.admit(record)) admitted++
    }
    return admitted
  }

  private async remove(record: MattermostThreadStart) {
    const storageKey = prefix(record.installation) + record.key
    await this.store.updateGatewayGrant(storageKey, async encrypted => {
      const current = this.box.open<MattermostThreadStart>(storageKey, encrypted)
      return current?.messageId === record.messageId ? null : encrypted
    })
  }
}
