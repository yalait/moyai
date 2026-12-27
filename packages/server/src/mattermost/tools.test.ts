import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@moyai/shared"
import { MattermostApiError, MattermostClient } from "./client.js"
import { MattermostTools } from "./tools.js"

const source = { kind: "mattermost", delivery: "dm", channel: "origin", senderId: "sender", linkId: "link", mattermostTarget: "approved" }
const session = { id: "session" } as Session
const signal = new AbortController().signal

function setup(options: { linked?: boolean; approved?: boolean; duplicate?: boolean; sendError?: Error } = {}) {
  const store = { recordWebhookDelivery: async () => !options.duplicate } as never
  const messages = {
    linkedSender: async () => options.linked === false ? undefined : { linkId: "link", allowTools: true },
    ownsConversation: async () => true,
  } as never
  const client = {
    postAccess: async () => options.approved === false ? "unavailable" : "allowed",
    send: async () => { if (options.sendError) throw options.sendError; return { id: "sent" } },
  } as unknown as MattermostClient
  const tools = new MattermostTools(store, messages, client, async () => "installation", signal)
  const turn = tools.forTurn(session, "run", source)!
  let invoke!: (args: { message: string }) => Promise<unknown>
  turn.register(((name: string, _config: unknown, callback: (args: { message: string }) => Promise<unknown>) => {
    if (name === "mattermost_send_message") invoke = callback
  }) as never)
  return () => invoke({ message: "hello" })
}

async function errorText(invoke: () => Promise<unknown>) {
  const result = await invoke() as { isError?: boolean; content: { text: string }[] }
  assert.equal(result.isError, true)
  return result.content[0]!.text
}

test("keeps unlinked context and unapproved destination behind the same safe denial", async () => {
  const unlinked = setup({ linked: false })
  assert.match(await errorText(unlinked), /No approved Mattermost destination/)
  const unapproved = setup({ approved: false })
  assert.match(await errorText(unapproved), /No approved Mattermost destination/)
  const duplicate = setup({ duplicate: true })
  assert.match(await errorText(duplicate), /already been submitted/)
})

test("maps upstream authorization, permission, rate-limit and not-found errors", async () => {
  for (const [status, expected] of [[401, /authentication failed/], [403, /denied this action/], [429, /rate limiting/], [404, /context is unavailable/]] as const) {
    assert.match(await errorText(setup({ sendError: new MattermostApiError(status, "post") })), expected)
  }
})

test("does not advise retrying a write with an uncertain outcome", async () => {
  for (const status of [0, 408, 503]) {
    const text = await errorText(setup({ sendError: new MattermostApiError(status, "post") }))
    assert.match(text, /result is unknown/)
    assert.match(text, /Do not retry automatically/)
  }
})

test("only a verified member can learn that the bot needs an invitation", async t => {
  const client = new MattermostClient({ baseUrl: "https://chat.example", botToken: "test" })
  let member = false
  const calls: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname.slice("/api/v4".length)
    calls.push(path)
    if (path === "/channels/c") return Response.json({ id: "c", type: "P" })
    if (path === "/channels/c/members/u" && member) return Response.json({ channel_id: "c", user_id: "u" })
    if (path === "/users/me") return Response.json({ id: "bot", username: "moyai" })
    return new Response(null, { status: 404 })
  })
  assert.equal(await client.postAccess("c", "u", signal), "unavailable")
  assert.equal(await client.postAccess("hidden", "u", signal), "unavailable")
  assert.ok(!calls.includes("/users/me"))
  member = true
  assert.equal(await client.postAccess("c", "u", signal), "bot_not_in_channel")
})
