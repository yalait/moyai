import { Readable } from "node:stream"
import { createHash } from "node:crypto"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import { channelType, id, postSchema, type Bot } from "./messages.js"
import type { ConnectionSettings } from "./settings.js"

export type MattermostSettings = NonNullable<AppConfig["mattermost"]>
const channel = z.object({ id, type: channelType })
const namedChannel = channel.extend({
  name: z.string().optional(), display_name: z.string().optional(), delete_at: z.number().optional(),
})
const page = z.object({ posts: z.record(postSchema) })
const segment = (value: string) => encodeURIComponent(id.parse(value))

export class MattermostApiError extends Error {
  constructor(readonly status: number, operation: string, readonly retryAfterMs?: number) {
    super(`Mattermost ${operation} failed (${status})`)
  }
}

export class MattermostClient {
  constructor(private readonly settings: ConnectionSettings) {}

  private async request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal,
    body?: unknown, method: "GET" | "POST" | "PUT" | "DELETE" = body === undefined ? "GET" : "POST"): Promise<T> {
    const operation = `${method} ${path.split("/")[1]}`
    try {
      const res = await fetch(`${this.settings.baseUrl}/api/v4${path}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), method, redirect: "error",
        headers: { Authorization: `Bearer ${this.settings.botToken}`, ...(body instanceof FormData ? {} : { "Content-Type": "application/json" }) },
        body: body instanceof FormData ? body : JSON.stringify(body),
      })
      if (!res.ok) {
        const after = res.headers.get("retry-after")
        const delay = after && /^\d{1,8}$/.test(after) ? Number(after) * 1000 : undefined
        await res.body?.cancel()
        throw new MattermostApiError(res.status, operation, delay)
      }
      return schema.parse(res.status === 204 ? undefined : await res.json())
    } catch (error) {
      if (error instanceof MattermostApiError) throw error
      // Network failures and malformed success responses are uncertain writes.
      throw new MattermostApiError(0, operation)
    }
  }

  async identify(signal: AbortSignal): Promise<Bot> {
    const user = await this.request("/users/me", z.object({ id, username: z.string().min(1) }), signal)
    if (this.settings.botId && this.settings.botId !== user.id) throw new MattermostApiError(401, "Bot identity changed")
    const installation = this.settings.installation ??
      createHash("sha256").update(`${this.settings.baseUrl}\n${user.id}`).digest("hex")
    return { ...user, installation }
  }

  channels(botId: string, signal: AbortSignal) {
    return this.request(`/users/${segment(botId)}/channels`, z.array(channel), signal)
  }

  async sharedChannels(userId: string, query: string, cursor: number, signal: AbortSignal) {
    const bot = await this.identify(signal)
    const rooms = await this.request(`/users/${segment(bot.id)}/channels`, z.array(namedChannel), signal)
    // Page through the bot's rooms, never the user's private channel directory.
    const candidates = rooms.filter(room => !room.delete_at && (room.type === "O" || room.type === "P"))
      .sort((a, b) => a.id.localeCompare(b.id))
    const slice = candidates.slice(cursor, cursor + 24)
    const channels = []
    for (let i = 0; i < slice.length; i += 4) {
      const group = slice.slice(i, i + 4).filter(room =>
        !query || [room.name, room.display_name].some(value => value?.toLowerCase().includes(query.toLowerCase())))
      const visible = await Promise.all(group.map(room => this.isMember(room.id, userId, signal)))
      for (const [index, room] of group.entries()) {
        if (visible[index]) channels.push({ id: room.id, name: room.name, displayName: room.display_name })
      }
    }
    return { channels, nextCursor: cursor + slice.length < candidates.length ? cursor + slice.length : undefined }
  }

  async directChannel(botId: string, senderId: string, signal: AbortSignal) {
    const dm = await this.request("/channels/direct", channel, signal, [botId, senderId])
    if (dm.type !== "D" || !await this.isMember(dm.id, senderId, signal)) throw new Error("Direct chat unavailable")
    return dm.id
  }

  react(postId: string, userId: string, emoji: string, signal: AbortSignal) {
    return this.request("/reactions", z.unknown(), signal, { post_id: postId, user_id: userId, emoji_name: emoji })
  }

  async unreact(postId: string, userId: string, emoji: string, signal: AbortSignal) {
    const path = `/users/${segment(userId)}/posts/${segment(postId)}/reactions/${encodeURIComponent(emoji)}`
    try {
      await this.request(path, z.unknown(), signal, undefined, "DELETE")
    } catch (error) {
      if (!(error instanceof MattermostApiError && error.status === 404)) throw error
    }
  }

  async hasReaction(postId: string, userId: string, emoji: string, signal: AbortSignal) {
    const reactions = await this.request(`/posts/${segment(postId)}/reactions`,
      z.array(z.object({ user_id: id, post_id: id, emoji_name: z.string() })), signal)
    return reactions.some(r => r.post_id === postId && r.user_id === userId && r.emoji_name === emoji)
  }

  async thread(rootId: string, channelId: string, signal: AbortSignal) {
    const { posts } = await this.request(`/posts/${segment(rootId)}/thread`, page, signal)
    const root = posts[rootId]
    if (!root || root.channel_id !== channelId || root.id !== rootId || root.root_id || root.delete_at) {
      throw new Error("Invalid thread")
    }
    return Object.values(posts).filter(post => post.channel_id === channelId && !post.delete_at
      && !post.type?.startsWith("system_") && (post.id === rootId || post.root_id === rootId))
      .sort((a, b) => a.create_at - b.create_at || a.id.localeCompare(b.id))
  }

  async postAccess(channelId: string, userId: string, signal: AbortSignal): Promise<"allowed" | "unavailable" | "bot_not_in_channel"> {
    // Don't reveal whether a destination exists until the requester is a verified member.
    try {
      const type = await this.channelType(channelId, signal)
      if ((type !== "O" && type !== "P") || !await this.checkMember(channelId, userId, signal)) return "unavailable"
    } catch (error) {
      if (error instanceof MattermostApiError && [403, 404].includes(error.status)) return "unavailable"
      throw error
    }
    const bot = await this.identify(signal)
    try {
      return await this.checkMember(channelId, bot.id, signal) ? "allowed" : "unavailable"
    } catch (error) {
      if (error instanceof MattermostApiError && error.status === 404) return "bot_not_in_channel"
      throw error
    }
  }

  async channelType(channelId: string, signal: AbortSignal) {
    const result = await this.request(`/channels/${segment(channelId)}`, channel, signal)
    if (result.id !== channelId) throw new MattermostApiError(0, "channel")
    return result.type
  }

  async userByName(username: string, signal: AbortSignal) {
    const user = await this.request(`/users/username/${encodeURIComponent(username)}`,
      z.object({ id, username: z.string() }), signal)
    return user.username.toLowerCase() === username.toLowerCase() ? user.id : undefined
  }

  // Shared channels can also contain guests and remote members. Membership alone is not local identity.
  async isLocalTeammate(channelId: string, userId: string, signal: AbortSignal) {
    try {
      const type = await this.channelType(channelId, signal)
      if (type !== "O" && type !== "P") return false
      const user = await this.request(`/users/${segment(userId)}`, z.object({
        id, roles: z.string(), remote_id: z.string().nullish(), is_bot: z.boolean().optional(), delete_at: z.number().optional(),
      }), signal)
      const roles = user.roles.split(/\s+/)
      return user.id === userId && !user.remote_id && !user.is_bot && !user.delete_at && !roles.includes("system_guest")
        && (roles.includes("system_user") || roles.includes("system_admin"))
    } catch {
      return false
    }
  }

  private async checkMember(channelId: string, userId: string, signal: AbortSignal) {
    const member = await this.request(`/channels/${segment(channelId)}/members/${segment(userId)}`,
      z.object({ channel_id: id, user_id: id }), signal)
    return member.channel_id === channelId && member.user_id === userId
  }

  isMember(channelId: string, userId: string, signal: AbortSignal) {
    return this.checkMember(channelId, userId, signal).catch(() => false)
  }

  post(postId: string, signal: AbortSignal) {
    return this.request(`/posts/${segment(postId)}`, postSchema, signal)
  }

  async historyPage(channelId: string, before: string | undefined, signal: AbortSignal) {
    const params = new URLSearchParams({ per_page: "30" })
    if (before) params.set("before", id.parse(before))
    const result = await this.request(`/channels/${segment(channelId)}/posts?${params}`,
      page.extend({ order: z.array(id) }), signal)
    // The posts map may also include parent posts not in this page.
    const posts = result.order.slice(0, 30).map(key => result.posts[key])
      .filter((post, index) => post && post.id === result.order[index] && post.channel_id === channelId)
    const last = posts.at(-1)?.id
    return {
      posts: posts.filter(post => !post.delete_at && !post.type?.startsWith("system_")),
      nextCursor: result.order.length >= 30 && last !== before ? last : undefined,
    }
  }

  async posts(channelId: string, since: number, signal: AbortSignal) {
    const result = await this.request(`/channels/${segment(channelId)}/posts?since=${Math.max(0, since - 1)}`, page, signal)
    return Object.values(result.posts).filter(post => post.channel_id === channelId && post.create_at >= since)
      .sort((a, b) => a.create_at - b.create_at || a.id.localeCompare(b.id))
  }

  fileInfo(fileId: string, signal: AbortSignal) {
    return this.request(`/files/${segment(fileId)}/info`, z.object({
      id, post_id: id, user_id: id.optional(), name: z.string(), size: z.number().int().positive(),
    }), signal)
  }

  async download(fileId: string, size: number, signal: AbortSignal) {
    const response = await fetch(`${this.settings.baseUrl}/api/v4/files/${segment(fileId)}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), redirect: "error",
      headers: { Authorization: `Bearer ${this.settings.botToken}` },
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new MattermostApiError(response.status, "download")
    }
    const reader = response.body.getReader()
    async function* chunks() {
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > size) throw new Error("Attachment larger than declared")
          yield Buffer.from(value)
        }
        if (total !== size) throw new Error("Truncated attachment")
      } finally { await reader.cancel() }
    }
    return Readable.from(chunks())
  }

  async upload(channelId: string, name: string, data: Blob, signal: AbortSignal) {
    const body = new FormData()
    body.append("channel_id", channelId)
    body.append("files", data, name)
    const result = await this.request("/files", z.object({ file_infos: z.array(z.object({ id })).length(1) }), signal, body)
    return result.file_infos[0].id
  }

  send(channelId: string, thread: string | undefined, message: string, signal: AbortSignal, fileIds?: string[]) {
    return this.request("/posts", z.object({ id }), signal, { channel_id: channelId, root_id: thread, message, file_ids: fileIds })
  }

  async edit(postId: string, message: string, signal: AbortSignal) {
    await this.request(`/posts/${segment(postId)}/patch`, z.object({ id }), signal, { message }, "PUT")
  }

  async setActions(postId: string, actions: { id: string; name: string; type: "button" | "select"; style?: string;
    options?: { text: string; value: string }[];
    integration: { url: string; context: { token: string } } }[], signal: AbortSignal, message?: string) {
    await this.request(`/posts/${segment(postId)}/patch`, z.object({ id }), signal,
      { message, props: { attachments: actions.length ? [{ actions }] : [] } }, "PUT")
  }

  async removePost(postId: string, signal: AbortSignal) {
    await this.request(`/posts/${segment(postId)}`, z.unknown(), signal, undefined, "DELETE")
  }
}
