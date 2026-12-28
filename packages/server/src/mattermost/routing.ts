import { canSyncToChat, type Session } from "@moyai/shared"
import type { ChatSessions } from "../agentchat/commands.js"
import { chatSwitch, SessionCatalog } from "../agentchat/session-catalog.js"
import type { AgentChatConfig, AgentChatDeps } from "../agentchat/surface.js"
import type { AgentChatMessage } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import { SecretBox, type ConversationRoute, type SenderProfile, type WorkspaceMessages } from "../workspace/messages.js"
import { MattermostCommands, parseMattermostCommand } from "./commands.js"
import { sessionFiles } from "./files.js"
import type { MattermostClient } from "./client.js"
import { pickerReply, type ChatPicker } from "./pickers.js"

type ThreadAccess = { owner: string; link: string; session: string; asleep?: boolean; members: Record<string, string> }
const help = [
  "Choose a setting in a private menu, then press Save. Numbered reactions apply immediately. Filter models with `!model ?part-of-name` in a DM.",
  "For tool approvals, review the request in Moyai or use Approve once / Deny in the bot’s DM.",
  "`!post-to <channel-id>[/<thread-id>] <task>` permits one post or thread reply. `!start-thread <channel-id> <task>` opens a new session there.",
  "In a DM with tools enabled, ask to list shared channels, find a member by username, or read and search a shared channel.",
  "DM: `!files` lists uploads, published documents, images and videos. `!file <number>` sends one.",
  "DM: `!bot` lists your bots, `!bot <id>` starts one.",
  "DM: `!sync <session-id>` connects your web session. `!new` stops sharing.",
  "Channel thread: `!allow @user`, `!revoke @user`, `!sleep` (mention me to resume).",
].join("\n")

export class MattermostRouting {
  readonly catalog: SessionCatalog
  private readonly commands: MattermostCommands
  private readonly box: SecretBox
  constructor(private readonly store: Store, config: AgentChatConfig, sessions: ChatSessions,
    private readonly messages: WorkspaceMessages, deps: AgentChatDeps, private readonly client: MattermostClient,
    private readonly signal: AbortSignal) {
    this.catalog = new SessionCatalog(store, sessions, deps.listModels, config)
    this.commands = new MattermostCommands(store, config, sessions, messages, deps, this.catalog)
    this.box = new SecretBox(config.sessionSecret)
  }

  async route(message: AgentChatMessage, sender: SenderProfile,
    botSelection?: ChatPicker["scope"]): Promise<ConversationRoute | string | undefined> {
    const { ref, text } = message
    const command = parseMattermostCommand(text, message.mentioned)
    const { installation, conversation: channel, thread } = ref
    const conversation = thread ? `${channel}:${thread}` : channel
    const key = `mattermost:thread-access:${installation}:${conversation}`
    const read = async () => this.box.open<ThreadAccess>(key, await this.store.getGatewayGrant(key))
    const access = thread && await read()
    if (access && access.owner !== sender.senderId && access.members[sender.senderId] === sender.linkId) {
      // Delegation is for prompts only, never for settings, files or approval actions.
      if (command || access.asleep || message.files.length || this.catalog.isChatCommand(text)) return
      const owner = await this.messages.profile(installation, access.owner)
      if (!owner || owner.linkId !== access.link || owner.account.teamId !== sender.account.teamId) return
      const allowed = async () => {
        const current = await read()
        return !!current && !current.asleep && current.owner === owner.senderId && current.link === owner.linkId
          && current.session === access.session && current.members[sender.senderId] === sender.linkId
          && await this.messages.profileId(installation, sender.senderId) === sender.linkId
          && await this.messages.ownsConversation(installation, owner.senderId, conversation,
            { id: access.session, userId: owner.account.userId, teamId: owner.account.teamId })
          && await this.client.isMember(channel, owner.senderId, this.signal)
          && await this.client.isMember(channel, sender.senderId, this.signal)
      }
      return { owner, allowed, disableTools: true, source: { ownerId: owner.senderId } }
    }
    if (access && access.asleep && access.owner === sender.senderId && access.link === sender.linkId) {
      if (!message.mentioned) return
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.box.open<ThreadAccess>(key, raw)
        return current?.link === sender.linkId ? this.box.seal(key, { ...current, asleep: false }) : raw
      })
    }
    if (!command) {
      const chat = !message.files.length && chatSwitch(text)
      const route: ConversationRoute = chat ? this.commands.switchRoute(message, sender, chat) : { owner: sender }
      if (!ref.direct) return route
      return { ...route, configure: async session => {
        if (session?.botId && !await this.ownedBot(sender, session.botId)) {
          return "This bot is unavailable. Send `!new` to disconnect it."
        }
        return route.configure?.(session)
      } }
    }
    if (command.action === "post-to" || command.action === "start-thread") {
      const match = /^([a-z0-9]{26})(?:\/([a-z0-9]{26}))?\s+\S/i.exec(command.args)
      const start = command.action === "start-thread"
      if (!match || (start && match[2])) return `Use \`!${command.action} <channel-id> <task>\`.`
      const [, destination, root] = match
      if (!(ref.direct ? sender.allowTools : sender.allowChannelTools)) return "Enable tools for this conversation in Moyai first."
      const access = await this.client.postAccess(destination, sender.senderId, this.signal).catch(() => undefined)
      if (!access) return "Could not check Mattermost access. Try again later."
      if (access === "bot_not_in_channel") return "Invite the bot to this channel first."
      if (access !== "allowed") return "Choose a channel you and the bot both belong to."
      return { owner: sender, source: { mattermostTarget: destination,
        ...(root && { mattermostRoot: root }), ...(start && { mattermostStart: "true" }) },
        configure: async session => session?.botId ? "Send `!new` first. Bot sessions cannot post to other channels." : undefined }
    }
    if (message.intent === "reply" && !await this.messages.conversationSession(installation, sender.senderId, sender.account.userId, conversation)) return
    // Side effects may not repeat on REST catch-up, even after !new has removed the binding.
    if (!await this.store.recordWebhookDelivery(`mattermost:command:${installation}:${message.id}`, "mattermost")) return
    if (command.action === "bot") {
      if (!ref.direct) return "Use your personal bots in a DM."
      if (botSelection?.sessionId) {
        if (sender.senderId !== botSelection.senderId || sender.linkId !== botSelection.linkId) return
        const current = await this.messages.conversationSession(installation, sender.senderId, sender.account.userId, conversation)
        const stale = "Session changed. Send `!bot` for a fresh menu."
        if (current?.id !== botSelection.sessionId || current.modelId !== botSelection.modelId
          || current.teamId !== sender.account.teamId) return stale
        if (!await this.ownedBot(sender, command.args)) return "That bot is unavailable."
        if (await this.store.hasUnfinishedRun(current.id)) return "Wait for the current task to finish, then send `!bot` again."
        // Only a confirmed menu choice may replace the binding, never a typed command or a stale click.
        if (this.signal.aborted || !await this.messages.detachConversation(installation, sender, conversation, current.id)) return stale
      }
      return this.botRoute(sender, command.args)
    }
    if (command.action === "file") {
      if (!ref.direct) return "Retrieve files in a private chat."
      return { owner: sender, configure: async session => session
        ? sessionFiles(this.store, session, command.args) : "No session connected." }
    }
    if (command.action === "sync") {
      if (!ref.direct) return "Only sync a session in a DM."
      return { owner: sender, configure: session => this.sync(message, sender, command.args, session) }
    }
    if (command.action === "access") {
      if (!thread) return "Use this command in a channel thread."
      return { owner: sender, configure: async session => {
        if (!session || !await this.client.isMember(channel, sender.senderId, this.signal)) return "Start your own session in this thread first."
        const { op: name, args } = command
        const username = /^@([\w.-]{1,64})$/.exec(args)?.[1]
        const id = username && await this.client.userByName(username, this.signal).catch(() => undefined)
        if (name !== "sleep" && (!id || id === sender.senderId)) return `Use \`!${name} @teammate\`.`
        const target = name === "allow" && id ? await this.messages.profile(installation, id) : undefined
        if (name === "allow" && (!target || target.account.teamId !== sender.account.teamId ||
          !await this.client.isMember(channel, target.senderId, this.signal))) return "Choose a linked teammate in this channel."
        let changed = false
        await this.store.updateGatewayGrant(key, async (raw, tx) => {
          const saved = this.box.open<ThreadAccess>(key, raw)
          if (saved && saved.owner !== sender.senderId) return raw
          if (!await this.messages.profileUnchanged(tx, installation, sender)) return raw
          const state: ThreadAccess = saved?.session === session.id && saved.link === sender.linkId ? saved :
            { owner: sender.senderId, link: sender.linkId, session: session.id, members: {} }
          if (name === "sleep") state.asleep = true
          else if (target) state.members[target.senderId] = target.linkId
          else if (id) delete state.members[id]
          changed = true
          return this.box.seal(key, state)
        })
        if (!changed) return "Only the thread owner can change access."
        if (name === "sleep") return "Paused. Mention me again to resume."
        return name === "allow" ? "Teammate can now steer this session." : "Teammate access revoked."
      } }
    }
    return this.commands.route(message, sender, command, help)
  }

  private async ownedBot(sender: SenderProfile, id: string) {
    const bot = await this.store.getBot(id)
    return bot?.enabled && !bot.incognito && bot.ownerId === sender.account.userId ? bot : undefined
  }

  // Use the configured identity; unlike Slack managed apps, this needs no admin token.
  private botRoute(owner: SenderProfile, id: string): ConversationRoute {
    return {
      owner,
      configure: async session => {
        if (!id) {
          const bots = (await this.store.listBots()).filter(bot =>
            bot.ownerId === owner.account.userId && bot.enabled && !bot.incognito)
          const scope = { senderId: owner.senderId, linkId: owner.linkId, sessionId: session?.id, modelId: session?.modelId }
          if (!bots.length) {
            const empty = "No available personal bots. Create or enable one in Moyai."
            if (session?.botId) return empty
            const { enabled } = await this.catalog.harnessCatalog(owner.account)
            if (!enabled.length) return empty
            return pickerReply(scope, "harness", `${empty}\nTo choose a harness instead (\`!harness\`):`,
              enabled.map(h => h.id), id => `\`${id}\``)
          }
          const title = session
            ? "Choose a personal bot to start a new session. Your current session will stay in Moyai."
            : "Choose a personal bot:"
          return pickerReply(scope, "bot", title, bots.map(bot => bot.id), id => bots.find(bot => bot.id === id)!.name)
        }
        if (session) return "Send `!new` before starting a bot session."
      },
      openingSettings: async () => {
        const bot = await this.ownedBot(owner, id)
        if (!bot) return "That bot is unavailable."
        return { botId: bot.id, harnessId: bot.harnessId, modelId: bot.modelId, blueprintId: bot.blueprintId }
      },
      openingCommand: async session => `Connected to bot \`${session.botId}\`. Send a task or \`!new\` to disconnect.`,
    }
  }

  private async sync(message: AgentChatMessage, sender: SenderProfile, id: string, previous?: Session) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return "Use `!sync <session-id>` with the ID from your Moyai session URL."
    const { installation, conversation } = message.ref
    const { userId, teamId } = sender.account
    const target = await this.store.getSession(id)
    if (!target || target.userId !== userId || target.teamId !== teamId || !canSyncToChat(target)) {
      return "That session is unavailable."
    }
    if (previous?.id === id) return "Already connected to this session."
    if (previous) return "Send `!new` to disconnect your current session before syncing another."
    const bound = await this.messages.rebindConversation(installation, sender.senderId, userId, conversation, null, id,
      undefined, { linkId: sender.linkId, replyRoot: message.ref.replyRoot })
    return bound ? "Connected. Future messages from this session are shared here. Send `!new` to disconnect." : "Session already connected or link changed."
  }
}
