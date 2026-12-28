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

function registered(tools: MattermostTools, context: Record<string, string>) {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>
  const handlers = new Map<string, Handler>()
  tools.forTurn(session, "run", context)!.register(((name: string, _: unknown, callback: Handler) => {
    handlers.set(name, callback)
  }) as never)
  return {
    names: [...handlers.keys()],
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await handlers.get(`mattermost_${name}`)!(args)
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    },
  }
}

const dm = { kind: "mattermost", delivery: "dm", channel: "origin", senderId: "sender", linkId: "link", ts: "10" }
const thread = { ...dm, channel: "shared", delivery: "thread", threadTs: "root" }

test("DM tools page only shared channels, members and matching posts; channel turns cannot switch rooms", async t => {
  const client = new MattermostClient({ baseUrl: "https://chat.example", botToken: "test" })
  let linked = true
  const messages = {
    linkedSender: async () => linked && { linkId: "link", allowTools: true, allowChannelTools: true },
    ownsConversation: async () => true,
  } as never
  const tools = new MattermostTools({} as never, messages, client, async () => "installation", signal)
  const post = { channel_id: "shared", user_id: "member", message: "An answer", create_at: 100 }
  const posts = {
    root: { ...post, id: "root", message: "Question" },
    reply: { ...post, id: "reply", root_id: "root", create_at: 110 },
    private: { ...post, id: "private", channel_id: "hidden" },
    late: { ...post, id: "late", create_at: 11000 },
    system: { ...post, id: "system", type: "system_join_channel" },
    deleted: { ...post, id: "deleted", delete_at: 200 },
  }
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input)
    const path = url.pathname.slice("/api/v4".length)
    if (path === "/users/me") return Response.json({ id: "bot", username: "moyai" })
    if (path === "/users/bot/channels") return Response.json([
      { id: "hidden", type: "P", name: "secret" }, { id: "shared", type: "P", name: "platform" },
      { id: "origin", type: "D" }, { id: "old", type: "O", delete_at: 20 },
    ])
    if (path === "/channels/shared" || path === "/channels/hidden") return Response.json({ id: path.split("/")[2], type: "P" })
    if (/^\/channels\/shared\/members\/(sender|bot|member)$/.test(path)) {
      return Response.json({ channel_id: "shared", user_id: path.split("/").at(-1) })
    }
    if (path.startsWith("/users/username/")) return Response.json({ id: path.split("/").at(-1), username: path.split("/").at(-1) })
    if (path === "/posts/root/thread") return Response.json({ posts })
    if (path === "/channels/shared/posts" && url.searchParams.get("per_page") === "30") {
      return Response.json({ posts, order: url.searchParams.get("before") === "reply" ? ["root"] : ["late", "private", "reply", "system", "deleted"] })
    }
    return new Response(null, { status: 404 })
  })
  const { names, call } = registered(tools, dm)
  assert.ok(!names.includes("mattermost_send_message"))
  assert.deepEqual(await call("list_channels"), { channels: [{ id: "shared", name: "platform" }] })
  const room = { channelId: "shared" }
  assert.deepEqual(await call("find_user", { ...room, username: "@member" }), { id: "member", username: "member" })
  assert.equal(await call("find_user", { ...room, username: "outsider" }), null)
  await assert.rejects(call("read_channel_history", { channelId: "hidden" }), /unavailable/)
  const ids = (posts: { id: string }[]) => posts.map(item => item.id)
  assert.deepEqual(ids((await call("read_channel_history", room)).posts), ["reply"])
  assert.deepEqual(ids((await call("read_channel_history", { ...room, cursor: "reply" })).posts), ["root"])
  assert.deepEqual(ids((await call("search_messages", { ...room, phrase: "ANSWER" })).posts), ["reply"])
  assert.deepEqual(ids(await call("read_thread", { ...room, rootId: "root" })), ["root", "reply"])
  const local = registered(tools, thread)
  assert.ok(!local.names.includes("mattermost_list_channels"))
  await assert.rejects(local.call("read_thread", { channelId: "another" }), /unavailable/)
  assert.deepEqual(ids(await local.call("search_messages", { phrase: "question" })), ["root"])
  linked = false
  await assert.rejects(call("list_channels"), /unavailable/)
  await assert.rejects(local.call("read_channel_history"), /unavailable/)
})

test("connector sign-in goes once to the owner's DM thread, never to the model or a channel", async () => {
  const messages = { linkedSender: async () => ({ linkId: "link", allowTools: true }), ownsConversation: async () => true } as never
  const sent: string[][] = []
  let kind = "G"
  const client = {
    channelType: async () => kind, isMember: async () => true,
    send: async (channel: string, root: string, text: string) => { sent.push([channel, root, text]); return { id: "receipt" } },
  } as unknown as MattermostClient
  const store = { recordWebhookDelivery: async () => !sent.length } as never
  const url = "https://app.example/connect/private"
  const pending: unknown[] = []
  const connectors = {
    prepareCard: async (_user: string, id: string) => id === "hidden" ? undefined : {
      server: { id, name: id, authType: "oauth2", authStatus: id === "docs" ? "connected" : "needs_auth" } as never,
      completion: "before",
    },
    notePending: async (...args: unknown[]) => { pending.push(args) },
    connectUrl: () => url,
  }
  const tools = new MattermostTools(store, messages, client, async () => "installation", signal, undefined, connectors)
  for (const context of [thread, source]) assert.ok(!registered(tools, context).names.includes("mattermost_request_connector_auth"))
  const { call } = registered(tools, { ...dm, replyRoot: "privateRoot" })
  const request = (connector: string) => call("request_connector_auth", { connector })
  await assert.rejects(request("hidden"), /unavailable/)
  assert.deepEqual(await request("docs"), { status: "connected" })
  await assert.rejects(request("repo"), /unavailable/)
  assert.equal(sent.length, 0)
  kind = "D"
  const result = await request("repo")
  assert.equal(result.status, "requested")
  assert.ok(!JSON.stringify(result).includes(url))
  await assert.rejects(request("repo"), /already been submitted/)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].slice(0, 2), ["origin", "privateRoot"])
  assert.ok(sent[0][2].includes(url))
  assert.equal(pending.length, 1)
  assert.partialDeepStrictEqual(pending[0], [session.userId, "repo", {
    surface: "mattermost", channel: "origin", ts: "receipt", threadTs: "privateRoot", linkId: "link", senderId: "sender",
    originRunId: "run", sessionId: session.id, installation: "installation",
  }, "before", "repo"])
})
