import { z } from "zod"
import type { AgentChatCard, AgentChatMessage, AgentChatReply, ConversationRef } from "../agentchat/types.js"
import type { MattermostClient } from "./client.js"
import { id, type Bot } from "./messages.js"

const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
const selectLimit = 100
const added = z.object({ event: z.literal("reaction_added"), data: z.object({ reaction: z.unknown() }),
  broadcast: z.object({ channel_id: z.string().optional() }).optional() })
const reaction = z.object({ post_id: id, user_id: id, emoji_name: z.string() })
type PickerCard = Extract<AgentChatCard, { kind: "picker" }>
export type Setting = "model" | "harness" | "profile" | "effort" | "bot"
export type ChatPicker = PickerCard & { scope: NonNullable<PickerCard["scope"]>; action: Setting; control?: "select" | "buttons" }
type Selection = Pick<ChatPicker, "scope" | "action">

export function isSessionPicker(card?: AgentChatCard): card is ChatPicker {
  return card?.kind === "picker" && !!card.scope &&
    (card.action === "model" || card.action === "harness" || card.action === "profile" || card.action === "effort" || card.action === "bot")
}

export function pickerReply(scope: ChatPicker["scope"], action: Setting, title: string,
  values: string[], label: (value: string) => string, control: ChatPicker["control"] = "buttons"): AgentChatReply {
  const options = values.slice(0, control === "select" ? selectLimit : numbers.length).map(id => ({ id, label: label(id) }))
  const numbered = options.slice(0, numbers.length)
  const lines = [title, ...numbered.map(({ id, label }, i) =>
    `${i + 1}. ${action === "bot" ? `\`!bot ${id}\` — ` : ""}${label}`)]
  if (values.length > numbered.length) {
    lines.push(action === "model" ? "Filter with `!model ?part-of-name`." : `More: ${values.slice(numbered.length, 30).join(", ")}`)
  }
  if (action === "model" && values.length > selectLimit) {
    title += `\nShowing the first ${selectLimit}. Filter with \`!model ?part-of-name\`.`
  }
  const card: ChatPicker = { kind: "picker", action, title, options, scope, control }
  return { text: lines.join("\n"), card }
}

type Menu = { ref: ConversationRef; picker: ChatPicker; expires: number }

/** Only the live receiver accepts choices. After failover the user can request a fresh menu. */
export class MattermostPickers {
  private readonly menus = new Map<string, Menu>()

  constructor(private readonly client: MattermostClient,
    private readonly choose: (message: AgentChatMessage, picker: Selection) => Promise<void>) {}

  async select(postId: string, ref: ConversationRef, picker: Selection, value: string) {
    if (!value || /[\r\n]/.test(value)) return
    await this.choose({ id: `picker-${postId}`, sender: { id: picker.scope.senderId }, ref, receivedAt: Date.now(),
      text: `!${picker.action} ${value}`, files: [], mentioned: !ref.direct, intent: ref.direct ? "dm" : "mention" }, picker)
  }

  invalidate(ref: ConversationRef, picker: ChatPicker) {
    const now = Date.now()
    for (const [id, old] of this.menus) {
      if (old.expires <= now || (old.picker.scope.senderId === picker.scope.senderId && old.picker.action === picker.action
        && old.ref.conversation === ref.conversation && old.ref.thread === ref.thread)) this.menus.delete(id)
    }
  }

  open(postId: string, ref: ConversationRef, picker: ChatPicker, bot: Bot, signal: AbortSignal) {
    if (this.menus.size >= 512) this.menus.delete(this.menus.keys().next().value!)
    const menu = { ref, picker, expires: Date.now() + 5 * 60_000 }
    this.menus.set(postId, menu)
    // Pre-seed the reactions so a choice is one click. Text commands still work if disabled by policy.
    void this.seed(postId, menu, bot.id, signal).catch(() => {})
  }

  private async seed(postId: string, menu: Menu, botId: string, signal: AbortSignal) {
    for (const name of numbers.slice(0, menu.picker.options.length)) {
      if (signal.aborted || this.menus.get(postId) !== menu) return
      await this.client.react(postId, botId, name, signal)
    }
  }

  incoming(raw: unknown, bot: Bot, signal: AbortSignal) {
    const event = added.safeParse(raw).data
    if (!event) return
    let data = event.data.reaction
    if (typeof data === "string") {
      try { data = JSON.parse(data) } catch { return }
    }
    const item = reaction.safeParse(data).data
    if (!item || item.user_id === bot.id) return
    const menu = this.menus.get(item.post_id)
    if (!menu || menu.expires <= Date.now() || menu.ref.installation !== bot.installation) return
    const { ref, picker } = menu
    if (picker.scope.senderId !== item.user_id || (event.broadcast?.channel_id && event.broadcast.channel_id !== ref.conversation)) return
    const value = picker.options[numbers.indexOf(item.emoji_name)]?.id
    if (!value || /[\r\n]/.test(value)) return
    return { channel: ref.conversation, run: async () => {
      if (this.menus.get(item.post_id) !== menu || menu.expires <= Date.now()) return
      if (!ref.direct && !await this.client.isMember(ref.conversation, item.user_id, signal)) return
      if (!await this.client.hasReaction(item.post_id, item.user_id, item.emoji_name, signal)) return
      if (signal.aborted || this.menus.get(item.post_id) !== menu || menu.expires <= Date.now()) return
      this.menus.delete(item.post_id)
      await this.select(item.post_id, ref, picker, value)
    } }
  }
}
