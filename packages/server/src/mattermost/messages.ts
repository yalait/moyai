import { ATTACHMENT_PROMPT } from "@moyai/shared"
import { z } from "zod"
import type { AgentChatMessage } from "../agentchat/types.js"

export const id = z.string().regex(/^[a-zA-Z0-9_-]+$/)
export const channelType = z.enum(["D", "G", "O", "P"])
export const postSchema = z.object({
  id, user_id: id, channel_id: id, create_at: z.number().int().nonnegative(), message: z.string(),
  root_id: id.or(z.literal("")).optional(), type: z.string().optional(),
  delete_at: z.number().optional(), file_ids: z.array(z.string()).nullish(),
})
export type Post = z.infer<typeof postSchema>
export type Bot = { id: string; username: string; installation: string }
export type ChannelType = z.infer<typeof channelType>

const envelope = z.object({
  event: z.literal("posted"),
  data: z.object({ post: z.unknown(), post_id: id.optional(), channel_type: channelType.optional() }).optional(),
  broadcast: z.object({ channel_id: id.or(z.literal("")).optional() }).optional(),
})

type Posted =
  | { kind: "post"; post: Post; channelType?: ChannelType }
  | { kind: "lookup"; postId: string; channelId?: string }
  | { kind: "sync"; channelId: string }
  | { kind: "ignore" }

export function parsePosted(raw: unknown): Posted {
  const event = envelope.safeParse(raw)
  if (!event.success) return { kind: "ignore" }
  const { data, broadcast } = event.data
  const channelId = broadcast?.channel_id || undefined
  let value = data?.post
  if (typeof value === "string") {
    try { value = JSON.parse(value) } catch { value = undefined }
  }
  const partial = postSchema.pick({ id: true, channel_id: true }).partial().safeParse(value)
  const fields = partial.success ? partial.data : undefined
  if ((fields?.channel_id && channelId && fields.channel_id !== channelId)
    || (fields?.id && data?.post_id && fields.id !== data.post_id)) return { kind: "ignore" }
  const parsed = postSchema.safeParse(value)
  if (parsed.success) return { kind: "post", post: parsed.data, channelType: data?.channel_type }
  const postId = fields?.id ?? data?.post_id
  if (postId) return { kind: "lookup", postId, channelId: channelId ?? fields?.channel_id }
  return channelId ? { kind: "sync", channelId } : { kind: "ignore" }
}

export function toAgentChatMessage(post: Post, type: ChannelType, bot: Bot): AgentChatMessage | undefined {
  if (post.user_id === bot.id || post.delete_at || post.type?.startsWith("system_")) return
  const direct = type === "D"
  const username = bot.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const mention = new RegExp(`(?<![\\p{L}\\p{N}_.@+-])@${username}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "iu")
  const mentioned = mention.test(post.message)
  if (!direct && !mentioned && !post.root_id) return
  const files = post.file_ids?.map(id => ({ id })) ?? []
  const text = post.message.replace(mention, "").trim() || (files.length ? ATTACHMENT_PROMPT : "")
  // Empty, explicitly addressed messages get a usage hint rather than a turn.
  if (!text && !mentioned) return
  return {
    id: post.id, sender: { id: post.user_id }, botName: bot.username,
    ref: {
      surface: "mattermost", installation: bot.installation, conversation: post.channel_id, direct,
      ...(direct ? { replyRoot: post.root_id || post.id } : { thread: post.root_id || post.id }),
    },
    receivedAt: post.create_at, text, mentioned, files,
    intent: direct ? "dm" : mentioned ? "mention" : "reply",
  }
}
