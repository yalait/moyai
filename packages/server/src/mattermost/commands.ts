import { FEEDBACK_EXPECTATIONS_MAX, type Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { ProfileStore } from "../profiles.js"
import { parseSessionCommand, type ChatSessions, type SessionCommand } from "../agentchat/commands.js"
import { goalCommand, setSessionModel } from "../agentchat/session-actions.js"
import type { ChatSwitch, SessionCatalog } from "../agentchat/session-catalog.js"
import type { AgentChatConfig, AgentChatDeps } from "../agentchat/surface.js"
import type { AgentChatMessage, AgentChatReply, ConversationRef } from "../agentchat/types.js"
import { SecretBox, type ConversationRoute, type SenderProfile, type WorkspaceMessages } from "../workspace/messages.js"
import { pickerReply, type Setting } from "./pickers.js"
import type { MattermostSteering } from "./steering.js"

const help = [
  "`!harness [agent] [model-id]` (or `!agent`) · `!model [model-id]` · `!effort [level|default]`",
  "`!profile` · `!profile save <name>` · `!profile <name>` · `!profile delete <name>` (DM only)",
  "`!goal <objective>` · `!goal status|pause|resume|cancel` · `!pin` · `!unpin` · `!flag <feedback>`",
  "`!new` detaches this conversation. The next prompt starts a fresh session. Your old session stays in Moyai.",
  "To choose an agent before sending a task, send `!harness codex` or `!harness codex <model-id>` first.",
  "You can omit the model provider or say `switch to codex` or `use codex with <model-id>`.",
].join("\n")

type Command = SessionCommand | { action: "new"; args: string }
type RoutingCommand =
  | { action: "access"; op: "allow" | "revoke" | "sleep"; args: string }
  | { action: "post-to"; args: string }
  | { action: "start-thread"; args: string }
  | { action: "file"; args: string }
  | { action: "bot"; args: string }
  | { action: "sync"; args: string }

export function parseMattermostCommand(text: string, mentioned: boolean): Command | RoutingCommand | undefined {
  if (mentioned && /^sleep$/i.test(text)) return { action: "access", op: "sleep", args: "" }
  const match = /^[!/]([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return
  const action = match[1].toLowerCase()
  const args = match[2]?.trim() ?? ""
  switch (action) {
    case "allow": case "revoke": case "sleep":
      return { action: "access", op: action, args }
    case "files": return { action: "file", args }
    case "new": case "post-to": case "start-thread": case "file": case "bot": case "sync":
      return { action, args }
    case "model":
      if (args.startsWith("?")) return { action, modelId: args }
      break
    case "profile":
      if (args === "list") return { action, op: "list" }
  }
  return parseSessionCommand(text)
}

type Selection = Partial<Pick<Session, "harnessId" | "modelId">>
const describe = (s: Session) => `Harness: \`${s.harnessId}\` · Model: \`${s.modelId}\` · Effort: \`${s.reasoningEffort ?? "default"}\``

function choices(owner: SenderProfile, session: Session | undefined, command: Setting,
  values: string[], label: (value: string) => string = value => `\`${value}\``): AgentChatReply {
  const lines = session ? [describe(session)] : []
  if (!values.length) return { text: [...lines, `No ${command} choices available.`].join("\n") }
  lines.push(`Choose a ${command} or type \`!${command} <value>\`:`)
  return pickerReply({
    senderId: owner.senderId, linkId: owner.linkId, sessionId: session?.id, modelId: session?.modelId,
  }, command, lines.join("\n"), values, label, "select")
}

/** Text controls run inside WorkspaceMessages' admission queue, not in the model prompt. */
export class MattermostCommands {
  private readonly profiles: ProfileStore
  constructor(private readonly store: Store, private readonly config: AgentChatConfig,
    private readonly sessions: ChatSessions, private readonly messages: WorkspaceMessages,
    private readonly deps: AgentChatDeps, private readonly catalog: SessionCatalog, private readonly steering: MattermostSteering) {
    this.profiles = new ProfileStore(store, new SecretBox(config.sessionSecret))
  }

  private async models({ account }: SenderProfile) {
    const models = await this.deps.listModels?.(account.userId, account.revision, { includeAutoRouterLabels: false }).catch(() => undefined)
    return models?.map(model => model.id) ?? []
  }

  private async select(command: Command, owner: SenderProfile, direct: boolean, currentModel: string): Promise<Selection | string> {
    let harness: string | undefined, model: string | undefined
    if (command.action === "profile" && command.op === "apply") {
      const saved = await this.profiles.get(owner.account.userId, command.name)
      if (!saved) return "No such profile. Send `!profile` to list yours."
      harness = saved.harnessId
      model = saved.modelId
    } else if (command.action === "agent") {
      harness = command.harnessId
      model = command.modelId
    } else if (command.action === "model") model = command.modelId
    const selection: Selection = {}
    if (harness) {
      const target = this.catalog.findHarness(await this.catalog.harnessCatalog(owner.account), harness)
      if (!target) return "That harness is unavailable. Send `!harness` for the list."
      selection.harnessId = target.id
    }
    if (model) {
      const resolved = await this.catalog.resolveModel(owner, model, currentModel)
      if ("problem" in resolved) return direct ? resolved.problem : "Check the model ID with `!model` in a DM."
      if (!resolved.known) return "I couldn’t load your model catalog. Try again in a moment."
      selection.modelId = resolved.modelId
    }
    return selection
  }

  private async apply(owner: SenderProfile, session: Session, selection: Selection, ref: ConversationRef) {
    const { installation } = ref
    const { harnessId, modelId } = selection
    if (await this.messages.profileId(installation, owner.senderId) !== owner.linkId) return "Your account link changed. Try again."
    if (!harnessId || harnessId === session.harnessId) {
      return modelId ? setSessionModel(this.store, session, modelId, true) : describe(session)
    }
    if (!this.sessions.switchHarness) return "Harness switching isn't available here."
    const linked = await this.sessions.switchHarness({ sessionId: session.id, userId: owner.account.userId,
      harnessId, modelId, loginRevision: owner.account.revision, inPlace: true })
    if (linked.id === session.id) return `Switched harness in this session. ${describe(linked)}`
    const moved = await this.messages.rebindConversation(installation, owner.senderId, owner.account.userId,
      ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation, session.id, linked.id,
      ref.thread ? tx => this.steering.move(tx, ref, owner, session.id, linked.id) : undefined)
    return moved ? `Continuing in a linked session. ${describe(linked)}` : "The conversation changed. Open the linked session in Moyai."
  }

  private async effort(owner: SenderProfile, session: Session, args: string) {
    const levels = await this.deps.listEfforts?.(session.modelId, owner.account.userId, owner.account.revision).catch(() => undefined)
    if (!args) return levels?.length
      ? choices(owner, session, "effort", [...new Set([...levels, "default"])])
      : `${describe(session)}\nNo effort levels available.`
    const level = levels?.find(value => value === args)
    if (!level && args !== "default") return "Unsupported level. Check `!effort` or use `!effort default`."
    await this.store.updateSession(session.id, { reasoningEffort: level ?? null })
    return `Reasoning effort: \`${level ?? "default"}\` from the next turn.`
  }

  private async profilesCommand(owner: SenderProfile, command: Extract<SessionCommand, { action: "profile" }>, session?: Session) {
    const { userId } = owner.account
    if (command.op === "list") {
      const profiles = await this.profiles.all(userId)
      const keys = Object.keys(profiles)
      return keys.length ? choices(owner, session, "profile", keys,
        key => `\`${key}\`: ${profiles[key].harnessId} · ${profiles[key].modelId}`)
        : "No saved profiles. Use `!profile save <name>`."
    }
    const key = command.name
    if (command.op === "delete") return await this.profiles.remove(userId, key) ? "Profile deleted." : "No such profile."
    if (!session) return "Start a session before saving its settings."
    await this.profiles.save(userId, key, { harnessId: session.harnessId, modelId: session.modelId })
    return `Saved profile \`${key}\`.`
  }

  /** A first switch is a prompt with opening settings; later switches only configure the bound session. */
  switchRoute(message: AgentChatMessage, owner: SenderProfile, chat: ChatSwitch): ConversationRoute {
    const { ref } = message
    const receipt = `mattermost:command:${ref.installation}:${message.id}`
    const resolve = async (currentModel: string): Promise<Selection | string | undefined> => {
      const result = await this.catalog.switchSettings(chat, owner, currentModel)
      // An ambiguous name can include the owner's private catalog in the refusal.
      return typeof result === "string" && !ref.direct ? "Couldn’t switch. Check `!harness` and `!model` in a DM." : result
    }
    return {
      owner, openingSettings: resolve,
      configure: async session => {
        if (await this.store.hasWebhookDelivery(receipt)) return null
        if (!session || session.botId) return
        const selection = await resolve(session.modelId)
        if (!selection) return
        if (!await this.store.recordWebhookDelivery(receipt, "mattermost")) return null
        if (typeof selection === "string") return selection
        return this.apply(owner, session, selection, ref)
      },
    }
  }

  route(message: AgentChatMessage, owner: SenderProfile, command: Command, extraHelp: string): ConversationRoute {
    const { ref } = message
    const conversation = ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation
    const { action } = command
    const configure = async (session?: Session) => {
      if (action === "help") {
        const settings = `${this.config.publicUrl.replace(/\/+$/, "")}/settings/session-preferences`
        return `${help}\n${extraHelp}\n[Choose defaults for new sessions](${settings})`
      }
      if (action === "new") {
        if (command.args) return "Use `!new` on its own."
        if (session && !await this.messages.detachConversation(ref.installation, owner, conversation, session.id)) return "Conversation changed. Try again."
        return "Next message starts a new session. You can choose `!harness codex <model-id>` first."
      }
      if (session?.botId && (action === "model" || action === "agent" || action === "profile" || action === "effort")) {
        const change = action === "profile" ? command.op !== "list" : action === "agent" ? command.harnessId
          : action === "model" ? command.modelId : command.effort
        return change ? "Edit the bot's settings in Moyai, or send `!new` to disconnect it." : describe(session)
      }
      if (action === "profile") {
        if (!ref.direct) return "Manage personal profiles in a DM."
        if (command.op !== "apply") return this.profilesCommand(owner, command, session)
      }
      if (action === "model" || action === "agent" || action === "profile") {
        if (action === "agent" && !command.harnessId) {
          const catalog = await this.catalog.harnessCatalog(owner.account)
          return choices(owner, session, "harness", catalog.enabled.map(h => h.id))
        }
        if (action === "model" && (!command.modelId || command.modelId.startsWith("?"))) {
          if (!ref.direct) return session ? describe(session) : "Ask for the model list in a DM."
          const query = command.modelId?.slice(1).trim().toLowerCase() ?? ""
          const models = (await this.models(owner)).filter(id => id.toLowerCase().includes(query))
          // Keep exact IDs reachable even beyond the first page of partial matches.
          if (query) models.sort((a, b) => Number(b.toLowerCase() === query) - Number(a.toLowerCase() === query))
          return choices(owner, session, "model", models)
        }
        if (!session) return undefined // openingSettings chooses before creating a session
        const selection = await this.select(command, owner, ref.direct, session.modelId)
        return typeof selection === "string" ? selection : this.apply(owner, session, selection, ref)
      }
      if (!session) return "Start a session first. Send `!help` for commands."
      if (action === "effort") return this.effort(owner, session, command.effort ?? "")
      if (action === "pin") {
        const { pinned } = command
        if (!await this.store.pinSession(session.id, owner.account.userId, pinned)) return "Session no longer available."
        return pinned ? "Pinned in Moyai." : "Unpinned in Moyai."
      }
      if (action === "goal") {
        if (command.op === "status" && !ref.direct) return "Check goal status in Moyai."
        return goalCommand(this.sessions.goals, session, command.op)
      }
      if (action === "feedback") {
        if (!command.expectations) return "Use `!flag <what you expected>`."
        const outcome = await this.deps.feedback?.capture(session, { userId: owner.account.userId,
          expectations: command.expectations.slice(0, FEEDBACK_EXPECTATIONS_MAX), surface: ref.surface })
        return outcome === "sent" ? "Thanks for your feedback." : "Feedback unavailable."
      }
    }
    return { owner, configure, openingSettings: model => this.select(command, owner, ref.direct, model),
      openingCommand: async session => describe(session) }
  }
}
