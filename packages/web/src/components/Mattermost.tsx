import React from "react"
import { MessagesSquare } from "lucide-react"
import type { MattermostStatus } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"

const labels = {
  disconnected: "Not connected", connecting: "Connecting…", running: "Connected", unavailable: "Connection needs attention",
  standby: "Another replica owns the message receiver",
}

export default function Mattermost() {
  const [status, setStatus] = React.useState<MattermostStatus>()
  const [dialog, setDialog] = React.useState<"credentials" | "disconnect">()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const removing = dialog === "disconnect"
  const removeLabel = status?.fallback ? "Remove override" : "Disconnect"

  React.useEffect(() => {
    if (busy || dialog || error || (status && status.state !== "connecting")) return
    let active = true
    const load = () => api.mattermostStatus().then(next => { if (active) setStatus(next) })
      .catch(err => { if (active) setError(errorMessage(err)) })
    const timer = status ? window.setTimeout(load, 2000) : undefined
    if (!status) void load()
    return () => { active = false; window.clearTimeout(timer) }
  }, [status, busy, dialog, error])

  function show(next?: typeof dialog) {
    if (error && !next) setStatus(undefined)
    setError("")
    setNotice("")
    setDialog(next)
  }

  async function submit(event?: React.FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (!status || busy) return
    setBusy(true)
    setError("")
    setNotice("")
    try {
      if (event) {
        const data = new FormData(event.currentTarget)
        setStatus(await api.saveMattermost(status.revision, removing ? undefined : {
          baseUrl: String(data.get("baseUrl")), botToken: String(data.get("botToken")),
        }))
        setDialog(undefined)
      } else {
        const next = await api.testMattermost()
        setStatus(next)
        setNotice("Bot credentials verified.")
      }
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  return <section className="settings-section">
    <PanelHeader title="Mattermost" description="Start Moyai sessions from direct messages and channel mentions." />
    {!dialog && error && <ErrorNotice>{error} <Button variant="outline" onClick={() => show()}>Reload</Button></ErrorNotice>}
    {!status && !error && <p role="status">Loading Mattermost settings…</p>}
    {status && <div className="management-row integration-access">
      <MessagesSquare size={21} />
      <div className="management-row-copy">
        <h2 className={`management-status${status.state === "running" ? " active" : ""}`}>{labels[status.state]}</h2>
        {status.baseUrl && <p>{status.username && `@${status.username} · `}{status.baseUrl}</p>}
        <p>{status.deployment ? "This bot is managed by your deployment."
          : status.fallback ? "These credentials override the bot configured by your deployment."
          : status.revision ? "Send the bot a direct message with “link” to connect your account."
          : "Connect a bot account from your Mattermost server."}</p>
        {status.issue && <p role="status">{status.issue === "credentials" ? "Check the bot token and permissions."
          : status.issue === "rate-limited" ? "Mattermost is rate limiting requests. Retrying automatically."
          : "Check the server URL and WebSocket connection. Retrying automatically."}</p>}
        {status.lastConnectedAt && <p>Last WebSocket connection: {new Date(status.lastConnectedAt).toLocaleString()}</p>}
        {status.baseUrl && <p>{status.actionsUrl
          ? <>For private buttons, allow Mattermost to POST to <code>{status.actionsUrl}</code>.</>
          : "Set an HTTPS public URL in Moyai to enable private buttons."}</p>}
      </div>
      <div className="management-actions">
        {status.baseUrl && <Button variant="outline" disabled={busy} onClick={() => submit()}>{busy && !dialog ? "Testing…" : "Test connection"}</Button>}
        <Button disabled={busy} onClick={() => show("credentials")}>{status.revision ? "Edit credentials" : status.deployment ? "Override credentials" : "Connect Mattermost"}</Button>
        {status.revision && <Button disabled={busy} variant="ghost" onClick={() => show("disconnect")}>{removeLabel}</Button>}
      </div>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {dialog && status && <ManagementDialog open onOpenChange={open => { if (!open && !busy) show() }}
      title={removing ? `${removeLabel}?` : status.revision ? "Edit Mattermost credentials" : "Connect Mattermost"}
      description={removing ? (status.fallback ? "This removes the saved credentials. Moyai will use the bot configured by your deployment again."
        : "This removes the saved credentials and stops the Mattermost bot for this workspace.")
        : status.deployment ? "Saving credentials here overrides the deployment settings. Remove the override to restore them."
        : "Create a bot account in Mattermost and copy its access token here."}
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => show()}>Cancel</Button>
        <Button type="submit" form="mattermost-credentials" variant={removing ? "destructive" : "default"} disabled={busy}>
          {removing ? (busy ? "Removing…" : removeLabel) : busy ? "Verifying…" : status.revision ? "Verify & save" : "Verify & connect"}
        </Button>
      </>}>
      <form id="mattermost-credentials" onSubmit={submit} className="management-form">
        {error && <ErrorNotice>{error}</ErrorNotice>}
        {!removing && <>
          <Field label="Server URL"><input type="url" name="baseUrl" defaultValue={status.baseUrl} placeholder="https://chat.example.com" required /></Field>
          <Field label="Bot access token"><input type="password" name="botToken" autoComplete="new-password" required /></Field>
        </>}
        {status.baseUrl && <p className="management-muted">Changing the server or bot requires users to link their accounts again.</p>}
      </form>
    </ManagementDialog>}
  </section>
}
