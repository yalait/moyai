import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { blob } from "node:stream/consumers"
import { MAX_UPLOADS, Upload, uploadError, type Session } from "@moyai/shared"
import type { AgentChatMessage, AgentChatReply } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import { checked } from "../routes/uploads.js"
import type { SenderProfile } from "../workspace/messages.js"
import type { MattermostClient } from "./client.js"

/** Convert provider attachments to normal Moyai drafts. The runner never receives a bot credential. */
export async function stageFiles(client: MattermostClient, store: Store, message: AgentChatMessage,
  sender: SenderProfile, signal: AbortSignal): Promise<string[] | string> {
  const ids = message.files.map(f => f.id)
  if (ids.length > MAX_UPLOADS || new Set(ids).size !== ids.length) return `Send up to ${MAX_UPLOADS} distinct files.`
  const owner = { id: sender.account.userId, teamId: sender.account.teamId }
  const drafts: string[] = []
  try {
    const post = await client.post(message.id, signal)
    if (post.id !== message.id || post.user_id !== sender.senderId || post.channel_id !== message.ref.conversation ||
      post.delete_at || ids.some(id => !post.file_ids?.includes(id))) return "Could not verify these attachments."
    for (const id of ids) {
      const meta = await client.fileInfo(id, signal)
      if (meta.id !== id || meta.post_id !== post.id || meta.user_id && meta.user_id !== post.user_id || uploadError(meta)) {
        throw new Error("Invalid attachment")
      }
      const file = { id: randomUUID(), name: meta.name, size: meta.size }
      drafts.push(file.id)
      await store.attachments.draft(owner, file, {
        size: file.size, signal,
        read: async () => Readable.from(checked(file.name, await client.download(id, file.size, signal))),
      }, { staged: true })
    }
    return drafts
  } catch {
    await Promise.allSettled(drafts.map(id => store.attachments.discard(owner, id)))
    return "Could not import the attachments. Check file access, format and size, or send a text question."
  }
}

/** Only files attached in this session, not arbitrary workspace paths or URLs. */
export async function sessionFiles(store: Store, session: Session, selection: string): Promise<AgentChatReply | string> {
  const events = await store.listEvents(session.id)
  const files = events.filter(e => e.kind === "user_message").flatMap(e => Upload.array().safeParse(e.payload.uploads).data ?? [])
  if (!files.length) return "No user uploads in this session."
  if (!selection) return files.slice(-20).map((f, i) => `\`!file ${Math.max(0, files.length - 20) + i + 1}\` - ${f.name}`).join("\n")
  const file = /^\d+$/.test(selection) ? files[Number(selection) - 1] : undefined
  if (!file || uploadError(file)) return "Choose a file number from `!files`."
  return { text: "File from Moyai", upload: { sessionId: session.id, ...file } }
}

export async function sendFile(client: MattermostClient, store: Store, channel: string,
  file: NonNullable<AgentChatReply["upload"]>, signal: AbortSignal) {
  if (uploadError(file)) throw new Error("Invalid upload")
  const stored = await store.attachments.read(file.sessionId, file.id)
  if (!stored) throw new Error("File unavailable")
  const bytes = await blob(stored.body)
  if (bytes.size !== file.size) throw new Error("Invalid file size")
  return client.upload(channel, file.name, bytes, signal)
}
