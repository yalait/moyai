import { DEFAULT_HARNESSES, type HarnessEntry, type Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { enabledHarnesses, readHarnessPolicy, type HarnessPolicyConfig, type HarnessSubject } from "../harness-policy.js"
import type { SenderProfile } from "../workspace/messages.js"
import type { ChatSessions } from "./commands.js"
import { matchHarness, modelIdMax } from "./session-actions.js"
import type { ModelCatalog } from "./surface.js"

export function chatSwitch(text: string) {
  const match = /^(?:please\s+)?(?:(?:switch|change)(?:\s+(?:(?:my|the|this)\s+)?(model|agent|harness))?\s+to|use)\s+([^\n]+?)[.!]?$/i.exec(text)
  if (!match) return
  const [, noun, selection] = match
  const kind = noun?.toLowerCase()
  const unquote = (value: string) => value.trim().replace(/^`([^`]+)`$/, "$1")
  if (kind === "model") return { kind, target: unquote(selection.split(/\s+with\s+/i, 1)[0]) }
  const [target, model, extra] = selection.split(/\s+with\s+(?:model\s+)?/i)
  if (extra !== undefined || (model !== undefined && !unquote(model))) return
  return { kind, target: unquote(target), model: model && unquote(model) }
}

export type ChatSwitch = NonNullable<ReturnType<typeof chatSwitch>>

/** The full harness list resolves names; only the enabled slice can be offered or picked. */
export interface HarnessCatalog {
  all: HarnessEntry[]
  enabled: HarnessEntry[]
}

const claudeTier = /^(?:haiku|sonnet|opus|fable)$/
const modelPath = (id: string) => id.toLowerCase().split("/")

function modelRelease(name: string) {
  const alias = name.endsWith("-latest")
  const numbers = name.split(/[-.@:]/).filter(token => /^\d+$/.test(token))
  const version = numbers.filter(token => token.length !== 8).map(Number)
  const date = Number(numbers.find(token => /^\d{8}$/.test(token)) ?? 0)
  return { alias, version, date }
}

function matchingModels(ids: string[], target: string, currentModel: string) {
  const name = target.toLowerCase()
  const currentPath = modelPath(currentModel)
  const provider = currentPath.length > 1 ? currentPath[0] : undefined
  const sameProvider = (id: string) => modelPath(id).length > 1 && modelPath(id)[0] === provider
  const tieBreak = (a: string, b: string) => Number(sameProvider(b)) - Number(sameProvider(a)) || a.localeCompare(b, "en")
  const exact = ids.filter(id => id.toLowerCase() === name)
  if (exact.length) return exact.includes(target) ? [target] : exact
  const byName = ids.filter(id => modelPath(id).at(-1) === name)
  if (byName.length) return [byName.sort(tieBreak)[0]]
  if (!/^[a-z0-9]+$/.test(name)) return []
  const matches = ids.filter(id => modelPath(id).at(-1)!.split(/[^a-z0-9]+/).includes(name))
  if (!claudeTier.test(name) || matches.length < 2) return matches
  const releases = matches.map(id => ({ id, basename: modelPath(id).at(-1)! }))
  if (!releases.every(({ basename }) => /(?:^|\.)claude-/.test(basename))) return matches
  const ranked = releases.map(({ id, basename }) => ({ id, ...modelRelease(basename) }))
  ranked.sort((a, b) => {
    const concrete = Number(a.alias) - Number(b.alias)
    const preferred = Number(sameProvider(b.id)) - Number(sameProvider(a.id))
    if (concrete || preferred) return concrete || preferred
    if (!a.alias) {
      for (let index = 0; index < Math.max(a.version.length, b.version.length); index++) {
        const diff = (b.version[index] ?? 0) - (a.version[index] ?? 0)
        if (diff) return diff
      }
      if (a.date !== b.date) return b.date - a.date
    }
    return tieBreak(a.id, b.id)
  })
  return [ranked[0].id]
}

const unknownModel = (wanted: string) => `I couldn’t find model \`${wanted}\` in your catalog.`
const severalModels = (wanted: string, matches: string[]) =>
  `Several models match \`${wanted}\`: ${matches.slice(0, 8).map(id => `\`${id}\``).join(", ")}. Use the exact model ID.`

/** Resolve session settings against the sender’s catalog, independently of chat markup. */
export class SessionCatalog {
  constructor(
    private readonly store: Store,
    private readonly sessions: ChatSessions,
    private readonly listModels?: ModelCatalog,
    private readonly config?: HarnessPolicyConfig,
  ) {}

  allHarnesses() {
    return this.sessions.listHarnesses?.() ?? DEFAULT_HARNESSES
  }

  /** Pickers and switches offer only harnesses an admin has not disabled; names still resolve for all. */
  async harnessCatalog(subject: HarnessSubject): Promise<HarnessCatalog> {
    const all = this.allHarnesses()
    const { disabled } = await readHarnessPolicy(this.store, subject, this.config)
    return { all, enabled: await this.sessions.listEnabledHarnesses?.(disabled) ?? enabledHarnesses(all, disabled) }
  }

  harnessName(catalog: HarnessCatalog, id: string) {
    return catalog.all.find(harness => harness.id === id)?.name ?? id
  }

  available(catalog: HarnessCatalog) {
    return catalog.enabled.map(harness => `\`${harness.id}\``).join(", ")
  }

  findHarness(catalog: HarnessCatalog, wanted: string) {
    return matchHarness(catalog.enabled, wanted)
  }

  /** The reply for a harness that exists but is switched off, or undefined when it is simply unknown. */
  disabledRefusal(catalog: HarnessCatalog, wanted: string) {
    const disabled = matchHarness(catalog.all, wanted)
    if (!disabled || catalog.enabled.some(harness => harness.id === disabled.id)) return
    return `The ${disabled.name} harness is disabled by an administrator. Available harnesses: ${this.available(catalog)}.`
  }

  isChatCommand(text: string) {
    const chat = chatSwitch(text)
    return Boolean(chat && (chat.kind || matchHarness(this.allHarnesses(), chat.target)
      || (chat.model === undefined && claudeTier.test(chat.target.toLowerCase()))))
  }

  async switchSettings(chat: ChatSwitch, sender: SenderProfile, currentModel: string) {
    const catalog = await this.harnessCatalog(sender.account)
    const command = await this.resolveChatSwitch(catalog, chat, sender, currentModel)
    if (!command || typeof command === "string") return command
    return command.action === "agent"
      ? { harnessId: command.harnessId, modelId: command.modelId ?? currentModel }
      : { modelId: command.modelId }
  }

  async resolveChatSwitch(catalog: HarnessCatalog, chat: ChatSwitch, sender: SenderProfile, currentModel: string) {
    const harness = chat.kind !== "model" && this.findHarness(catalog, chat.target)
    if (!harness && chat.kind !== "model") {
      const refusal = this.disabledRefusal(catalog, chat.target)
      if (refusal) return refusal
    }
    if (!harness && (chat.kind === "agent" || chat.kind === "harness")) {
      return `I don’t know the harness \`${chat.target}\`. Available harnesses: ${this.available(catalog)}.`
    }
    if (!harness && chat.model !== undefined) return
    const wanted = harness ? chat.model : chat.target
    const explicit = Boolean(chat.kind || harness || claudeTier.test(chat.target.toLowerCase()))
    let modelId: string | undefined
    if (wanted) {
      if (!explicit && /\s/.test(wanted)) return
      let models
      try {
        models = await this.listModels?.(sender.account.userId, sender.account.revision)
      } catch {
        return explicit ? "I couldn’t load your model catalog. Try again in a moment." : undefined
      }
      const matches = matchingModels([...new Set(models?.map(model => model.id))], wanted, currentModel)
      if (matches.length > 1) {
        if (chat.kind !== "model" && !harness) return
        return severalModels(wanted, matches)
      }
      if (!matches.length) return explicit ? unknownModel(wanted) : undefined
      modelId = matches[0]
      if (modelId.length > modelIdMax) return "That model id is too long."
    }
    return harness ? { action: "agent", harnessId: harness.id, modelId } as const : { action: "model", modelId } as const
  }

  /**
   * Turns a typed model name into the one gateway ID it means, so a name
   * without its provider prefix works. An unreadable catalog can't prove a
   * name wrong, so the typed ID is kept.
   */
  async resolveModel(
    sender: SenderProfile, wanted: string, currentModel = "",
  ): Promise<{ modelId: string; known: boolean } | { problem: string }> {
    if (wanted.length > modelIdMax) return { problem: "That model id is too long." }
    const models = await this.listModels?.(sender.account.userId, sender.account.revision, { fallback: false }).catch(() => undefined)
    if (!models?.length) return { modelId: wanted, known: false }
    const matches = matchingModels([...new Set(models.map(model => model.id))], wanted, currentModel)
    if (matches.length === 1) return { modelId: matches[0], known: true }
    return { problem: matches.length ? severalModels(wanted, matches) : unknownModel(wanted) }
  }

  /** A missing catalog proves nothing. Only refuse turns for settings known to be unavailable. */
  async turnProblem(owner: SenderProfile, session: Session, threaded: boolean): Promise<string | undefined> {
    // A bot's model and harness belong to its owner, not to this person.
    if (session.botId) return
    const retry = (command: string) =>
      `${threaded ? "In the thread, the" : "The"} session owner can send \`${command}\` to pick another. Then send your message again.`
    const catalog = await this.harnessCatalog(session)
    const refusal = this.disabledRefusal(catalog, session.harnessId)
    if (refusal) return `I didn’t start this. ${refusal} ${retry("!harness")}`
    const models = await this.listModels?.(owner.account.userId, owner.account.revision, { fallback: false }).catch(() => undefined)
    if (!models?.length || models.some(model => model.id === session.modelId)) return
    return `I didn’t start this. This session uses model \`${session.modelId}\`, which isn’t in the owner’s catalog. ${retry("!model")}`
  }
}
