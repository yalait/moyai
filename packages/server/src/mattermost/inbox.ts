import type { AgentChatMessage } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import type { MattermostClient } from "./client.js"
import { parsePosted, toAgentChatMessage, type Bot, type ChannelType, type Post } from "./messages.js"
import type { MattermostPickers } from "./pickers.js"

/** One receiver owns the cursor. Advance only after every channel has caught up. */
export class MattermostInbox {
  private readonly key: string
  private since = 0
  private readonly queues = new Map<string, Promise<void>>()

  constructor(private readonly bot: Bot, private readonly client: MattermostClient, private readonly store: Store,
    private readonly signal: AbortSignal, private readonly deliver: (message: AgentChatMessage) => Promise<void>,
    private readonly pickers?: MattermostPickers) {
    this.key = `mattermost:cursor:${bot.installation}`
  }

  async initialize() {
    const saved = Number(await this.store.getGatewayGrant(this.key))
    if (Number.isSafeInteger(saved) && saved > 0) this.since = saved
    else await this.advance(Date.now())
  }

  private async advance(time: number) {
    this.signal.throwIfAborted()
    await this.store.updateGatewayGrant(this.key, async current => {
      this.signal.throwIfAborted()
      return String(Math.max(time, Number(current) || 0))
    })
    this.since = time
  }

  // Queue per channel before fetching incomplete posts so a fast reply cannot overtake its mention.
  private enqueue(channel: string, work: () => Promise<void>) {
    const previous = this.queues.get(channel) ?? Promise.resolve()
    const next = previous.then(() => {
      this.signal.throwIfAborted()
      return work()
    }).finally(() => {
      if (this.queues.get(channel) === next) this.queues.delete(channel)
    })
    this.queues.set(channel, next)
    return next
  }

  private async handle(post: Post, type?: ChannelType) {
    this.signal.throwIfAborted()
    const channelType = type ?? await this.client.channelType(post.channel_id, this.signal)
    const message = toAgentChatMessage(post, channelType, this.bot)
    this.signal.throwIfAborted()
    if (message) await this.deliver(message)
  }

  private async catchUp(channelId: string, type?: ChannelType) {
    const posts = await this.client.posts(channelId, this.since, this.signal)
    if (!posts.length) return
    const channelType = type ?? await this.client.channelType(channelId, this.signal)
    for (const post of posts) await this.handle(post, channelType)
  }

  async sync() {
    const started = Date.now()
    const channels = await this.client.channels(this.bot.id, this.signal)
    const pending = channels.values()
    await Promise.all(Array.from({ length: Math.min(4, channels.length) }, async () => {
      for (const { id, type } of pending) await this.enqueue(id, () => this.catchUp(id, type))
    }))
    await this.advance(started)
  }

  async receive(raw: unknown) {
    const choice = this.pickers?.incoming(raw, this.bot, this.signal)
    // A reaction lookup may be forbidden on this installation. Do not tear down the message socket.
    if (choice) return this.enqueue(choice.channel, () => choice.run().catch(() => {}))
    const event = parsePosted(raw)
    if (event.kind === "ignore") return
    if (event.kind === "sync") return this.enqueue(event.channelId, () => this.catchUp(event.channelId))
    if (event.kind === "post") return this.enqueue(event.post.channel_id, () => this.handle(event.post, event.channelType))
    const load = async () => {
      const post = await this.client.post(event.postId, this.signal)
      if (post.id !== event.postId || (event.channelId && post.channel_id !== event.channelId)) return
      if (event.channelId) return this.handle(post)
      await this.enqueue(post.channel_id, () => this.handle(post))
    }
    return event.channelId ? this.enqueue(event.channelId, load) : load()
  }
}
