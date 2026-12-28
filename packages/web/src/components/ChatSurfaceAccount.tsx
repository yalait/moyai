import React from "react"
import { MessagesSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ApiError, api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"

interface ChatSurfaceAccessProps {
  /** AgentChat surface ID, for example "teams". */
  surface: string
  /** Display name, matching what the bot tells users to click: "Link <name>". */
  name: string
  allowToolChoice?: boolean
  /** For admins: shown instead while the surface isn't set up, given a callback for when it is. */
  setup?: (done: () => void) => React.ReactNode
}

/** Whether web messages in this session are shared on a surface now. Unlinking or leaving the chat stops it. */
export function useChatSharing(surface: string, sessionId: string | undefined) {
  const [shared, setShared] = React.useState(false)
  React.useEffect(() => {
    setShared(false)
    if (!sessionId) return
    let active = true
    const check = () => {
      if (document.hidden) return
      void api.chatSurfaceSharing(surface, sessionId).then(result => { if (active) setShared(result.shared) })
        .catch(() => { if (active) setShared(false) })
    }
    check()
    document.addEventListener("visibilitychange", check)
    document.addEventListener("moyai:chat-sharing-changed", check)
    return () => {
      active = false
      document.removeEventListener("visibilitychange", check)
      document.removeEventListener("moyai:chat-sharing-changed", check)
    }
  }, [surface, sessionId])
  return shared
}

export function MattermostSyncDialog({ sessionId, onClose }: { sessionId: string; onClose(): void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [shared, setShared] = React.useState<boolean>()
  React.useEffect(() => {
    let active = true
    void api.chatSurfaceSharing("mattermost", sessionId).then(result => {
      if (active) setShared(result.shared)
    }).catch(err => { if (active) setError(errorMessage(err)) })
    return () => { active = false }
  }, [sessionId])
  async function connect() {
    setBusy(true)
    setError("")
    try {
      await api.syncMattermost(sessionId)
      setShared(true)
      document.dispatchEvent(new Event("moyai:chat-sharing-changed"))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return <ManagementDialog open title={shared ? "Mattermost conversation" : "Sync with Mattermost"}
    onOpenChange={open => { if (!open && !busy) onClose() }}
    footer={<>
      <Button variant="ghost" onClick={onClose} disabled={busy}>{shared ? "Done" : "Cancel"}</Button>
      {shared === false && <Button onClick={() => void connect()} disabled={busy}>
        <MessagesSquare />{busy ? "Syncing…" : "Sync with Mattermost"}
      </Button>}
    </>}>
    {shared === undefined && !error && <p role="status">Checking Mattermost access…</p>}
    {shared === false && <p>Continue this session in your linked Mattermost DM. New messages and replies will be
      shared there. Earlier messages stay in Moyai. Your current DM session will not be replaced.</p>}
    {shared && <p role="status">New messages and replies are shared in Mattermost. Send <code>!new</code> in the
      connected conversation to stop sharing.</p>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}

/**
 * Links a Moyai account to an AgentChat surface that uses the shared linking
 * routes (`/api/integrations/<surface>`). Hidden when the surface isn't set up.
 */
export function ChatSurfaceAccess({ surface, name, allowToolChoice, setup }: ChatSurfaceAccessProps) {
  const [steeringError, setSteeringError] = React.useState("")
  const [status, setStatus] = React.useState<{ available: boolean; linked: boolean; allowOrganization?: boolean } | null>()
  const [failed, setFailed] = React.useState(false)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const formId = React.useId()

  React.useEffect(() => {
    let active = true
    setFailed(false)
    setSteeringError("")
    void api.chatSurfaceStatus(surface).then(result => { if (active) setStatus(result) })
      .catch(error => {
        if (!active) return
        // The routes only exist when an admin configured this surface.
        if (error instanceof ApiError && error.status === 404) setStatus(null)
        else setFailed(true)
      })
    return () => { active = false }
  }, [surface, retry])

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError("")
    try {
      const result = await api.linkChatSurface(surface, String(form.get("code")), Boolean(allowToolChoice && form.has("allowTools")))
      setSteeringError("")
      setOpen(false)
      setStatus({ available: true, linked: true, allowOrganization: result.allowOrganization })
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function updateMattermostOrganization(value: string) {
    if (busy) return
    setBusy(true)
    setSteeringError("")
    try {
      await api.setMattermostPreferences(value === "org")
      setStatus(current => current && { ...current, allowOrganization: value === "org" })
    } catch (err) { setSteeringError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  if (status === null || status?.available === false) return setup?.(refresh) ?? null
  const linked = !!status?.linked
  const organization = status?.allowOrganization
  return <>
    <section className="management-row integration-access" aria-label={name}>
      <MessagesSquare size={21} />
      <div className="management-row-copy">
        <h2>{name}</h2>
        <p role="status">{failed ? `Couldn’t check ${name} access.` : !status ? "Checking access…"
          : linked ? `Account linked. Message Moyai in ${name} to start a session.`
            : `Send “link” to Moyai in a ${name} chat, then enter the code here.`}</p>
      </div>
      {failed ? <Button variant="outline" onClick={refresh}>Retry</Button>
        : status && <Button variant="outline" disabled={busy} onClick={() => { setError(""); setOpen(true) }}>
          {linked ? "Link another account" : `Link ${name}`}</Button>}
    </section>
    {surface === "mattermost" && linked && organization !== undefined && <section className="management-row integration-access">
      <div className="management-row-copy">
        <h2>Who can steer my Mattermost threads</h2>
        <p>{organization
          ? "Linked teammates in the same organization and channel may direct your session by replying."
          : <>To add someone in one thread, reply <code>!allow @teammate</code> in that thread.</>}</p>
        {steeringError && <ErrorNotice>{steeringError}</ErrorNotice>}
      </div>
      <SearchSelect compact label="Mattermost access" disabled={busy}
        options={[{ value: "owner", label: "Only me" }, { value: "org", label: "Anyone in my organization" }]}
        value={organization ? "org" : "owner"} onChange={value => void updateMattermostOrganization(value)} />
    </section>}
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }} title={`Link ${name}`}
      description={`Send “link” in a direct chat with Moyai in ${name}. Enter the code from that chat to start sessions as you.`}
      footer={<Button form={formId} type="submit" disabled={busy}>{busy ? "Linking…" : "Link account"}</Button>}>
      <form className="management-form" id={formId} onSubmit={link}>
        <Field label="Private code"><input required type="password" name="code" autoComplete="off" /></Field>
        {allowToolChoice && <label className="management-check">
          <input type="checkbox" name="allowTools" defaultChecked /> Use my tools and skills for my {name} requests
        </label>}
        <p className="management-muted">Send “unlink” in that chat to remove access.</p>
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </>
}
