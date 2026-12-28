import { once } from "node:events"
import { setTimeout as wait } from "node:timers/promises"
import type pg from "pg"
import WebSocket from "ws"
import type { AgentChatMessage } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import { MattermostApiError, type MattermostClient, type MattermostSettings } from "./client.js"
import { MattermostInbox } from "./inbox.js"
import type { Bot } from "./messages.js"
import type { MattermostPickers } from "./pickers.js"

export class MattermostReceiver {
  bot?: Bot
  get installation() { return this.bot?.installation }
  state: "connecting" | "running" | "standby" | "unavailable" = "connecting"
  lastConnectedAt?: string
  issue: "credentials" | "rate-limited" | "connection" = "connection"
  private backoff = 1000
  private socket?: WebSocket
  private sequence = 0

  typing(channel: string, thread?: string) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ action: "user_typing", seq: ++this.sequence,
        data: { channel_id: channel, parent_id: thread ?? "" } }))
    }
  }

  constructor(private readonly settings: MattermostSettings, private readonly client: MattermostClient,
    private readonly store: Store, private readonly pool: pg.Pool | undefined,
    private readonly deliver: (message: AgentChatMessage) => Promise<void>, private readonly pickers?: MattermostPickers) {}

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      let delay = 0
      try {
        // Followers also serve account linking and web turns for the same bot.
        const bot = await this.client.identify(signal)
        this.bot = bot
        this.issue = "connection"
        const leader = await this.withLeadership(bot.installation, signal, async active => {
          const inbox = new MattermostInbox(bot, this.client, this.store, active, this.deliver, this.pickers)
          await inbox.initialize()
          await this.listen(inbox, active)
        })
        if (!leader) {
          // A different replica owns this installation's advisory lock.
          this.state = "standby"
          delay = 10_000
        } else this.state = "unavailable"
      } catch (error) {
        this.state = "unavailable"
        const status = error instanceof MattermostApiError ? error.status : undefined
        this.issue = status === 401 || status === 403 ? "credentials" : status === 429 ? "rate-limited" : "connection"
        if (this.issue === "credentials") this.bot = undefined
        if (!signal.aborted) console.warn("Mattermost receiver unavailable; reconnecting")
      }
      if (signal.aborted) break
      if (!delay) {
        delay = this.backoff
        this.backoff = Math.min(30_000, this.backoff * 2)
      }
      await wait(delay, undefined, { signal }).catch(() => {})
    }
  }

  private async withLeadership(installation: string, signal: AbortSignal, run: (active: AbortSignal) => Promise<void>) {
    const connection = await this.pool?.connect()
    const lease = new AbortController()
    const active = AbortSignal.any([signal, lease.signal])
    const lost = () => lease.abort()
    let held = true // Discard the session if the outcome of the query is unknown.
    try {
      if (connection) {
        connection.once("error", lost)
        connection.once("end", lost)
        const result = await connection.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [`mattermost:receiver:${installation}`])
        held = result.rows[0]?.locked === true
        if (!held) return false
      }
      active.throwIfAborted()
      await run(active)
      return true
    } finally {
      lease.abort()
      connection?.off("error", lost)
      connection?.off("end", lost)
      // Never return a session holding an advisory lock to the shared pool.
      connection?.release(held)
    }
  }

  private async listen(inbox: MattermostInbox, signal: AbortSignal) {
    signal.throwIfAborted()
    const url = new URL(`${this.settings.baseUrl}/api/v4/websocket`)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.settings.botToken}` }, followRedirects: false,
      handshakeTimeout: 10_000, maxPayload: 2 * 1024 * 1024,
    })
    let hello = false
    let alive = true
    let syncing = false
    let pending: unknown[] = []
    const stop = () => ws.terminate()
    const deadline = setTimeout(stop, 10_000)
    const heartbeat = setInterval(() => {
      if (!alive) return stop()
      if (ws.readyState === WebSocket.OPEN) {
        alive = false
        ws.ping()
      }
    }, 30_000)
    // Buffer events during catch-up. A failed sync keeps its cursor for the next connection.
    const sync = async () => {
      if (!hello || syncing || signal.aborted) return
      syncing = true
      try {
        await inbox.sync()
        const buffered = pending
        pending = []
        for (const event of buffered) void inbox.receive(event).catch(stop)
      } catch { stop() }
      finally { syncing = false }
    }
    const refresh = setInterval(() => void sync(), 300_000)
    signal.addEventListener("abort", stop, { once: true })
    ws.on("pong", () => { alive = true })
    ws.on("error", stop)
    ws.on("message", data => {
      let raw: unknown
      try { raw = JSON.parse(data.toString()) } catch { return }
      if (!raw || typeof raw !== "object" || !("event" in raw)) return
      if (!hello && raw.event === "hello") {
        clearTimeout(deadline)
        hello = true
        this.socket = ws
        this.state = "running"
        this.lastConnectedAt = new Date().toISOString()
        this.backoff = 1000
        void sync()
      } else if (hello && (raw.event === "posted" || raw.event === "reaction_added")) {
        if (!syncing) void inbox.receive(raw).catch(stop)
        else if (pending.length < 1000) pending.push(raw)
        else stop()
      }
    })
    try {
      await once(ws, "close")
    } finally {
      if (this.socket === ws) this.socket = undefined
      signal.removeEventListener("abort", stop)
      clearInterval(heartbeat)
      clearTimeout(deadline)
      clearInterval(refresh)
    }
  }
}
