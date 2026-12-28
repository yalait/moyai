import { approvalReference } from "@moyai/shared"
import { z } from "zod"
import type { ConversationRef } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import type { SecretBox, WorkspaceMessages, WorkspaceSessions } from "../workspace/messages.js"
import type { MattermostClient } from "./client.js"
import { id, type Bot } from "./messages.js"
import type { ChatPicker, MattermostPickers } from "./pickers.js"

export const actionPath = "/hooks/mattermost/actions"
const click = z.object({ user_id: id.max(128), channel_id: id.max(128), post_id: id.max(128),
  context: z.object({ token: z.string().regex(/^[\w-]+$/).max(8192), selected_option: z.string().regex(/^(0|[1-9]\d?)$/).optional() }) })
const stale = { ephemeral_text: "This action is no longer available. Check the session in Moyai." }
type Owner = { senderId: string; linkId: string }
type Decision = { kind: "approval"; approvalId: string; runId: string; approved: boolean }
type Choice = Pick<ChatPicker, "action" | "scope"> & ({ kind: "select" } | { kind: "picker"; value: string })
type Menu = { post: string; values?: string[] }
type Action = { ref: ConversationRef; linkId: string; expires: number } & (Decision | Choice)
const purpose = (installation: string, dm: string, post: string, sender: string) =>
  `mattermost:action:${installation}:${dm}:${post}:${sender}`
const menuKey = (ref: ConversationRef, sender: string, action: string) =>
  `mattermost:menu:${ref.installation}:${ref.conversation}:${ref.thread ?? ""}:${sender}:${action}`

/** A callback's user_id is a claim, not a credential. Put capabilities only in the
 * owner's verified DM, even when the server exposes integration.context to readers.
 * Bind the menu to its post. Only a sealed button, never selected_option itself, can apply a choice. */
export class MattermostActions {
  constructor(private readonly store: Store, private readonly box: SecretBox, private readonly messages: WorkspaceMessages,
    private readonly sessions: WorkspaceSessions, private readonly client: MattermostClient,
    private readonly pickers: MattermostPickers, private readonly publicUrl: string, private readonly signal: AbortSignal) {}

  private integration(key: string, action: Action) {
    return { url: this.publicUrl + actionPath, context: { token: this.box.seal(key, action) } }
  }

  private button(key: string, id: string, name: string, action: Action, style = "default") {
    return { id, type: "button" as const, name, style, integration: this.integration(key, action) }
  }

  async approval(ref: ConversationRef, dm: string, post: string, owner: Owner, runId: string, approvalId: string) {
    const key = purpose(ref.installation, dm, post, owner.senderId)
    const data = { kind: "approval" as const, ref, linkId: owner.linkId, runId, approvalId, expires: Date.now() + 24 * 60 * 60_000 }
    await this.client.setActions(post, [
      this.button(key, "approveonce", "Approve once", { ...data, approved: true }, "primary"),
      this.button(key, "deny", "Deny", { ...data, approved: false }, "danger"),
    ], this.signal)
  }

  async menu(ref: ConversationRef, post: string, picker: ChatPicker, bot: Bot) {
    // Supersede the old choice regardless of which UI the new post can use.
    this.pickers.invalidate(ref, picker)
    const { scope, action } = picker
    if (!ref.direct || !picker.options.length || !this.publicUrl.startsWith("https://")) return false
    const key = purpose(ref.installation, ref.conversation, post, scope.senderId)
    const latest = menuKey(ref, scope.senderId, action)
    const expires = Date.now() + 5 * 60_000
    const values = picker.control === "select" ? picker.options.map(option => option.id) : undefined
    await this.store.updateGatewayGrant(latest, async () => this.box.seal(latest, { post, values }))
    if (await this.client.directChannel(bot.id, scope.senderId, this.signal) !== ref.conversation) return false
    if (values) {
      const options = picker.options.map(({ label }, index) => ({ text: label.replace(/`/g, ""), value: String(index) }))
      const integration = this.integration(key, { kind: "select", ref, linkId: scope.linkId, action, scope, expires })
      await this.client.setActions(post, [{ id: "choose", type: "select", name: `Choose a ${action}`, options, integration }],
        this.signal, picker.title)
      return true
    }
    const buttons = picker.options.map(({ id: value, label }, index) => this.button(key, `pick${index}`,
      label.replace(/`/g, "").slice(0, 70) || String(index + 1),
      { kind: "picker", ref, linkId: scope.linkId, action, scope, value, expires }))
    await this.client.setActions(post, buttons, this.signal)
    return true
  }

  async handle(body: unknown, bot: Bot) {
    const data = click.safeParse(body).data
    if (!data) return stale
    const { user_id: sender, channel_id: dm, post_id: post } = data
    const key = purpose(bot.installation, dm, post, sender)
    const task = this.box.open<Action>(key, data.context.token)
    if (!task || task.expires <= Date.now() || task.ref.installation !== bot.installation || this.signal.aborted) return stale
    const { ref } = task
    if (ref.direct && ref.conversation !== dm) return stale
    const original = await this.client.post(post, this.signal)
    if (original.id !== post || original.user_id !== bot.id || original.channel_id !== dm || original.delete_at
      || (original.root_id || undefined) !== (ref.direct ? ref.replyRoot : undefined)
      || await this.client.channelType(dm, this.signal) !== "D" || !await this.client.isMember(dm, sender, this.signal)
      || (!ref.direct && !await this.client.isMember(ref.conversation, sender, this.signal))) return stale
    if (task.kind === "picker" || task.kind === "select") {
      if (task.scope.senderId !== sender || await this.messages.profileId(bot.installation, sender) !== task.linkId) return stale
      const latest = menuKey(ref, sender, task.action)
      let value: string | undefined
      await this.store.updateGatewayGrant(latest, async raw => {
        const menu = this.box.open<Menu>(latest, raw)
        if (menu?.post !== post || this.signal.aborted) return raw
        if (task.kind === "select") {
          // Resolve an index against the exact offered catalog, not a command supplied by the callback.
          value = menu.values?.[Number(data.context.selected_option)]
          return value ? this.box.seal(latest, { post }) : raw
        }
        value = task.value
        return null
      })
      if (!value) return stale
      if (task.kind === "select") {
        const save = this.button(key, "save", `Save: ${value}`.slice(0, 70), { ...task, kind: "picker", value }, "primary")
        await this.client.setActions(post, [save], this.signal)
        return {}
      }
      await this.pickers.select(post, ref, task, value)
      await this.client.setActions(post, [], this.signal).catch(() => {})
      return {}
    }
    if (!this.sessions.decideApproval) return stale
    const approval = await this.store.getApproval(task.approvalId)
    if (!approval || approval.status !== "pending" || approval.runId !== task.runId) return stale
    const run = await this.store.getRun(task.runId)
    const session = await this.store.getSession(approval.sessionId)
    if (!session || session.botId || session.status === "archived" || !run || run.finishedAt || run.sessionId !== session.id) return stale
    const owner = await this.messages.linkedSender(ref.installation, session, sender)
    const conversation = ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation
    if (owner?.linkId !== task.linkId || !await this.messages.ownsConversation(ref.installation, sender, conversation, session)
      || this.signal.aborted) return stale
    try {
      // The orchestrator atomically decides a pending request, including races with the web UI.
      await this.sessions.decideApproval(approval.id, task.approved, session.userId)
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 409) return stale
      throw error
    }
    const result = task.approved ? "Approved once." : "Denied."
    const message = `${approvalReference(approval.id)}: ${result}\n\n[Review in Moyai](${this.publicUrl}/sessions/${encodeURIComponent(session.id)})`
    await this.client.setActions(post, [], this.signal, message).catch(() => {})
    return { ephemeral_text: result }
  }
}
