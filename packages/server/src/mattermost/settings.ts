import { randomUUID } from "node:crypto"
import type { Store } from "../db/store.js"
import { loopback, signInEndpoint } from "../gateway/url.js"
import { assertWorkspaceEncryptionSecret, type SecretBox, WorkspaceError } from "../workspace/messages.js"
import { MattermostClient, type MattermostSettings } from "./client.js"

const key = "mattermost:workspace"
type Saved = MattermostSettings & { revision: string; installation: string; botId: string }
export type ConnectionSettings = MattermostSettings & Partial<Pick<Saved, "revision" | "installation" | "botId">>

/** Deployment credentials are never copied into the database or reused for a submitted URL. */
export class MattermostWorkspace {
  constructor(private readonly store: Store, private readonly box: SecretBox, private readonly secret: string,
    readonly provided?: MattermostSettings) {
    if (provided) assertWorkspaceEncryptionSecret(secret)
  }

  private decode(raw: string | null) {
    const saved = this.box.open<Saved>(key, raw)
    if (raw && !saved) throw new WorkspaceError("Could not decrypt Mattermost settings. Check MOYAI_SESSION_SECRET.", 503)
    return saved
  }

  async current(): Promise<ConnectionSettings | undefined> {
    return this.decode(await this.store.getGatewayGrant(key)) ?? this.provided
  }

  async verify(settings: ConnectionSettings, signal: AbortSignal) {
    try {
      return await new MattermostClient(settings).identify(signal)
    } catch {
      throw new WorkspaceError("Could not verify the Mattermost bot. Check the server URL, bot token and network access.")
    }
  }

  async save(revision: string | null, input: MattermostSettings | null, signal: AbortSignal) {
    let next: Saved | undefined
    if (input) {
      assertWorkspaceEncryptionSecret(this.secret)
      let baseUrl: string
      try {
        baseUrl = signInEndpoint(input.baseUrl, "Mattermost URL")
        if (loopback(new URL(baseUrl)) && baseUrl !== this.provided?.baseUrl) throw new Error()
      } catch {
        throw new WorkspaceError("Enter an HTTPS Mattermost server URL without credentials, query or fragment.")
      }
      const settings = { baseUrl, botToken: input.botToken }
      const bot = await this.verify(settings, signal)
      // Deployment installation IDs include both URL and bot ID. This also preserves
      // links if the deployment token has already expired when its replacement is saved.
      const installation = !revision && this.provided?.baseUrl === baseUrl ? bot.installation : randomUUID()
      next = { ...settings, botId: bot.id, installation, revision: randomUUID() }
    }
    await this.store.updateGatewayGrant(key, async raw => {
      const prior = this.decode(raw)
      if ((prior?.revision ?? null) !== revision) throw new WorkspaceError("Mattermost settings changed. Refresh and try again.", 409)
      if (!next) return null
      if (prior?.baseUrl === next.baseUrl && prior.botId === next.botId) next.installation = prior.installation
      return this.box.seal(key, next)
    })
  }
}
