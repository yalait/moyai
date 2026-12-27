import { DEFAULT_HARNESSES, FEEDBACK_EXPECTATIONS_MAX, profileNamePattern, type Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { enabledHarnesses, readHarnessPolicy } from "../harness-policy.js"
import { ProfileStore } from "../profiles.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { SecretBox, type ConversationRoute, type SenderProfile, type WorkspaceMessages, type WorkspaceSessions } from "../workspace/messages.js"
import { goalCommand, matchHarness, modelIdMax, setSessionModel } from "./session-actions.js"
import type { AgentChatConfig, AgentChatDeps } from "./surface.js"
import type { AgentChatMessage, AgentChatReply, ChatPicker } from "./types.js"

export type ChatSessions = WorkspaceSessions & Partial<Pick<SessionOrchestrator,
  "switchHarness" | "listHarnesses" | "listEnabledHarnesses" | "goals">>

const help = [
  "`!harness [agent] [model-id]` (or `!agent`) · `!model [model-id]` · `!effort [level|default]`",
  "`!profile` · `!profile save <name>` · `!profile <name>` · `!profile delete <name>` (DM only)",
  "`!goal <objective>` · `!goal status|pause|resume|cancel` · `!pin` · `!unpin` · `!flag <feedback>`",
  "`!new` detaches this conversation. The next prompt starts a fresh session. Your old session stays in Moyai.",
  "To choose an agent before sending a task, send `!harness codex` or `!harness codex <model-id>` first.",
].join("\n")

export function chatCommand(text: string) {
  const match = /^[!/]([a-z]+(?:-[a-z]+)*)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return
  const name = match[1].toLowerCase()
  const args = match[2]?.trim() ?? ""
  // Like Slack, a new objective is a real agent turn, not a control request.
  if (name === "goal" && args && !/^(status|pause|resume|cancel)$/i.test(args)) return
  return { name: name === "agent" ? "harness" : name, args }
}
export interface ChatCommand { name: string; args: string }
type Selection = Partial<Pick<Session, "harnessId" | "modelId">>
const describe = (s: Session) => `Harness: \`${s.harnessId}\` · Model: \`${s.modelId}\` · Effort: \`${s.reasoningEffort ?? "default"}\``

function choices(owner: SenderProfile, session: Session | undefined, command: ChatPicker["command"],
  values: string[], label: (value: string) => string = value => `\`${value}\``): AgentChatReply {
  const lines = session ? [describe(session)] : []
  if (!values.length) return { text: [...lines, `No ${command} choices available.`].join("\n") }
  const shown = values.slice(0, 9)
  lines.push(`Choose a ${command} or type \`!${command} <value>\`:`,
    ...shown.map((value, i) => `${i + 1}. ${label(value)}`))
  if (values.length > shown.length) {
    lines.push(command === "model" ? "Filter with `!model ?part-of-name`." : `More: ${values.slice(9, 30).join(", ")}`)
  }
  return { text: lines.join("\n"), picker: {
    command, values: shown, senderId: owner.senderId, linkId: owner.linkId, sessionId: session?.id, modelId: session?.modelId,
  } }
}

/** Text controls run inside WorkspaceMessages' admission queue, not in the model prompt. */
export class ChatSessionCommands {
  private readonly profiles: ProfileStore
  constructor(private readonly store: Store, private readonly config: AgentChatConfig,
    private readonly sessions: ChatSessions, private readonly messages: WorkspaceMessages,
    private readonly deps: AgentChatDeps) {
    this.profiles = new ProfileStore(store, new SecretBox(config.sessionSecret))
  }

  private async catalog({ account }: SenderProfile) {
    const { disabled } = await readHarnessPolicy(this.store, account, this.config)
    return await this.sessions.listEnabledHarnesses?.(disabled)
      ?? enabledHarnesses(this.sessions.listHarnesses?.() ?? DEFAULT_HARNESSES, disabled)
  }

  private async models({ account }: SenderProfile) {
    const models = await this.deps.listModels?.(account.userId, account.revision, { includeAutoRouterLabels: false }).catch(() => undefined)
    return models?.map(model => model.id) ?? []
  }

  private async select({ name, args }: ChatCommand, owner: SenderProfile): Promise<Selection | string> {
    let harness: string | undefined, model: string | undefined
    if (name === "profile") {
      const saved = await this.profiles.get(owner.account.userId, args)
      if (!saved) return "No such profile. Send `!profile` to list yours."
      harness = saved.harnessId
      model = saved.modelId
    } else if (name === "harness") {
      const parts = args.split(/\s+/)
      if (parts.length > 2) return "Use `!harness <agent> [model-id]`."
      harness = parts[0]
      model = parts[1]
    } else model = args
    const selection: Selection = {}
    if (harness) {
      const target = matchHarness(await this.catalog(owner), harness)
      if (!target) return "That harness is unavailable. Send `!harness` for the list."
      selection.harnessId = target.id
    }
    if (model) {
      if (model.length > modelIdMax || !(await this.models(owner)).includes(model)) {
        return "Model not found in your catalog. Check `!model` in a DM and use the exact ID."
      }
      selection.modelId = model
    }
    return selection
  }

  private async apply(owner: SenderProfile, session: Session, selection: Selection, installation: string, conversation: string) {
    const { harnessId, modelId } = selection
    if (await this.messages.profileId(installation, owner.senderId) !== owner.linkId) return "Your account link changed. Try again."
    if (!harnessId || harnessId === session.harnessId) {
      return modelId ? setSessionModel(this.store, session, modelId, true) : describe(session)
    }
    if (!this.sessions.switchHarness) return "Harness switching isn't available here."
    const linked = await this.sessions.switchHarness({ sessionId: session.id, userId: owner.account.userId,
      harnessId, modelId, loginRevision: owner.account.revision })
    const moved = await this.messages.rebindConversation(installation, owner.senderId, owner.account.userId,
      conversation, session.id, linked.id)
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

  private async profilesCommand(owner: SenderProfile, args: string, session?: Session) {
    const { userId } = owner.account
    if (!args || args === "list") {
      const profiles = await this.profiles.all(userId)
      const keys = Object.keys(profiles)
      return keys.length ? choices(owner, session, "profile", keys,
        key => `\`${key}\`: ${profiles[key].harnessId} · ${profiles[key].modelId}`)
        : "No saved profiles. Use `!profile save <name>`."
    }
    const [op, key, extra] = args.split(/\s+/)
    if (!key || extra || !profileNamePattern.test(key)) return "Use `!profile save <name>` or `!profile delete <name>`."
    if (op === "delete") return await this.profiles.remove(userId, key) ? "Profile deleted." : "No such profile."
    if (!session) return "Start a session before saving its settings."
    await this.profiles.save(userId, key, { harnessId: session.harnessId, modelId: session.modelId })
    return `Saved profile \`${key}\`.`
  }

  route(message: AgentChatMessage, owner: SenderProfile, command: ChatCommand, extraHelp: string): ConversationRoute {
    const { ref } = message
    const conversation = ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation
    const { name, args } = command
    const profileAdmin = !args || /^(list|save|delete)(\s|$)/.test(args)
    const configure = async (session?: Session) => {
      if (name === "help") {
        const settings = `${this.config.publicUrl.replace(/\/+$/, "")}/settings/session-preferences`
        return `${help}\n${extraHelp}\n[Choose defaults for new sessions](${settings})`
      }
      if (name === "new") {
        if (args) return "Use `!new` on its own."
        if (session && !await this.messages.detachConversation(ref.installation, owner, conversation, session.id)) return "Conversation changed. Try again."
        return "Next message starts a new session. You can choose `!harness codex <model-id>` first."
      }
      if (session?.botId && ["model", "harness", "profile", "effort"].includes(name)) {
        return args ? "Edit the bot's settings in Moyai, or send `!new` to disconnect it." : describe(session)
      }
      if (name === "profile") {
        if (!ref.direct) return "Manage personal profiles in a DM."
        if (profileAdmin) return this.profilesCommand(owner, args, session)
        if (!profileNamePattern.test(args)) return "Use `!profile <name>`."
      }
      if (name === "model" || name === "harness" || name === "profile") {
        if (name === "harness" && !args) return choices(owner, session, name, (await this.catalog(owner)).map(h => h.id))
        if (name === "model" && (!args || args.startsWith("?"))) {
          if (!ref.direct) return session ? describe(session) : "Ask for the model list in a DM."
          const query = args.slice(1).trim().toLowerCase()
          const models = (await this.models(owner)).filter(id => id.toLowerCase().includes(query))
          return choices(owner, session, name, models)
        }
        if (!session) return undefined // openingSettings chooses before creating a session
        const selection = await this.select(command, owner)
        return typeof selection === "string" ? selection : this.apply(owner, session, selection, ref.installation, conversation)
      }
      if (!session) return "Start a session first. Send `!help` for commands."
      if (name === "effort") return this.effort(owner, session, args)
      if (name === "pin" || name === "unpin") {
        const pinned = name === "pin"
        if (!await this.store.pinSession(session.id, owner.account.userId, pinned)) return "Session no longer available."
        return pinned ? "Pinned in Moyai." : "Unpinned in Moyai."
      }
      if (name === "goal") {
        const op = args.toLowerCase()
        if ((!op || op === "status") && !ref.direct) return "Check goal status in Moyai."
        return goalCommand(this.sessions.goals, session, op === "resume" || op === "pause" || op === "cancel" ? op : "status")
      }
      if (name === "flag") {
        if (!args) return "Use `!flag <what you expected>`."
        const outcome = await this.deps.feedback?.capture(session, { userId: owner.account.userId,
          expectations: args.slice(0, FEEDBACK_EXPECTATIONS_MAX), surface: ref.surface })
        return outcome === "sent" ? "Thanks for your feedback." : "Feedback unavailable."
      }
      return "Unknown command. Send `!help` to list commands."
    }
    return { owner, configure, openingSettings: () => this.select(command, owner), openingCommand: async session => describe(session) }
  }
}
