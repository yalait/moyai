import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { blob } from "node:stream/consumers"
import { ArtifactPublication, GeneratedImageName, MAX_UPLOADS, SharedFile, SharedMediaName, Upload, uploadError, type Session } from "@moyai/shared"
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

type DeliveryFile = NonNullable<AgentChatReply["upload"]>

/** Only published items of this session. Never follow a source session, workspace path or URL. */
export async function sessionFiles(store: Store, session: Session, selection: string): Promise<AgentChatReply | string> {
  const events = await store.listEvents(session.id)
  const files: DeliveryFile[] = []
  const seen = new Set<string>()
  for (const { kind, payload } of events) {
    if (payload.sourceSession && payload.sourceSession !== session.id) continue
    if (kind === "user_message") {
      for (const file of Upload.array().safeParse(payload.uploads).data ?? []) {
        if (!uploadError(file)) files.push({ kind: "upload", sessionId: session.id, ...file })
      }
    } else if (kind === "artifact_published") {
      const artifact = ArtifactPublication.safeParse(payload).data
      if (!artifact || seen.has(artifact.id) || uploadError(artifact)) continue
      const { id, name, size } = artifact
      seen.add(id)
      files.push({ kind: "artifact", sessionId: session.id, id, name, size })
    } else if (kind === "generated_image") {
      const name = GeneratedImageName.safeParse(payload.name).data
      if (name && !seen.has(name)) {
        seen.add(name)
        files.push({ kind: "image", sessionId: session.id, name })
      }
    } else if (kind === "shared_file") {
      const media = SharedFile.safeParse(payload).data
      if (!media || seen.has(media.name)) continue
      seen.add(media.name)
      // Keep the extension derived from the actual bytes by the publication endpoint.
      const stem = media.filename.replace(/\.[^.]*$/, "").slice(0, 250) || "media"
      const name = stem + media.name.slice(media.name.lastIndexOf("."))
      files.push({ kind: "media", sessionId: session.id, id: media.name, name, size: media.size })
    }
  }
  if (!files.length) return "No files in this session."
  if (!selection) return files.slice(-20).map((f, i) => `\`!file ${Math.max(0, files.length - 20) + i + 1}\` - ${f.name}`).join("\n")
  const file = /^\d+$/.test(selection) ? files[Number(selection) - 1] : undefined
  if (!file) return "Choose a file number from `!files`."
  return { text: "File from Moyai", upload: file }
}

export async function sendFile(client: MattermostClient, store: Store, channel: string,
  file: DeliveryFile, signal: AbortSignal) {
  if (file.kind === "image") {
    const image = await store.getImage(file.sessionId, GeneratedImageName.parse(file.name))
    if (!image || uploadError({ name: file.name, size: image.length })) throw new Error("Image unavailable")
    return client.upload(channel, file.name, new Blob([Uint8Array.from(image)]), signal)
  }
  let body: Readable | undefined
  if (file.kind === "media") {
    const media = await store.media.get(file.sessionId, SharedMediaName.parse(file.id))
    if (!media || media.size !== file.size) throw new Error("Media unavailable")
    body = await store.media.read(file.sessionId, file.id, 0, file.size - 1)
  } else {
    if (uploadError(file)) throw new Error("Invalid upload")
    body = file.kind === "artifact"
      ? (await store.attachments.readImport(file.sessionId, `artifact:${ArtifactPublication.shape.id.parse(file.id)}`))?.body
      : (await store.attachments.read(file.sessionId, file.id))?.body
  }
  if (!body) throw new Error("File unavailable")
  const bytes = await blob(body)
  if (bytes.size !== file.size) throw new Error("Invalid file size")
  return client.upload(channel, file.name, bytes, signal)
}
