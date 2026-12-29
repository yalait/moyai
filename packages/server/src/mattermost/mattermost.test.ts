import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { createServer } from "node:http"
import { Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { ATTACHMENT_PROMPT, BotSchema, RunSchema } from "@moyai/shared"
import Fastify from "fastify"
import type pg from "pg"
import { WebSocketServer, type WebSocket } from "ws"
import type { ChatSessions } from "../agentchat/commands.js"
import { AgentChatRegistry } from "../agentchat/registry.js"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerAgentChatRoutes } from "../routes/agentchat.js"
import { registerMattermostRoutes } from "../routes/mattermost.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { SecretBox, type WorkspaceSessions } from "../workspace/messages.js"
import { MattermostApiError, type MattermostClient } from "./client.js"
import { MattermostChat } from "./index.js"
import type { Post } from "./messages.js"
import { MattermostWorkspace } from "./settings.js"
import { mattermostContinuation, watchKey } from "./turn-watch.js"

test("Mattermost is opt-in and configuration errors do not expose credentials", () => {
  assert.equal(loadConfig({}).mattermost, undefined)
  const env = { MATTERMOST_BOT_TOKEN: "sample-secret", DATABASE_URL: "postgres://localhost/moyai" }
  assert.throws(() => loadConfig(env), /MATTERMOST_URL/)
  assert.throws(() => loadConfig({ MATTERMOST_URL: "https://chat.example" }), /MATTERMOST_BOT_TOKEN/)
  assert.throws(() => loadConfig({ ...env, MATTERMOST_URL: "https://chat.example", DATABASE_URL: "" }), /DATABASE_URL/)
  for (const address of ["not a url", "http://chat.example", "https://sample-secret@chat.example", "https://chat.example/?q", "https://chat.example/#f"]) {
    assert.throws(() => loadConfig({ ...env, MATTERMOST_URL: address }), (e: Error) =>
      e.message.includes("MATTERMOST_URL") && !e.message.includes(env.MATTERMOST_BOT_TOKEN))
  }
  assert.equal(loadConfig({ ...env, MATTERMOST_URL: "https://chat.example/path/" }).mattermost?.baseUrl, "https://chat.example/path")
})

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: "https://moyai.example.test",
})

async function until(condition: () => boolean, label: string) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return
    await wait(10)
  }
  assert.fail(`Timed out: ${label}`)
}

function post(id: string, message: string, extra: Partial<Post> = {}): Post {
  return { id, message, channel_id: "c1", user_id: "u1", create_at: Date.now(), ...extra }
}

class TestChat extends MattermostChat {
  async requestApproval(runId: string, approvalId: string, source: Record<string, string>) {
    this.owners.set(runId, { senderId: source.senderId, linkId: source.linkId })
    await this.notifyTurn({ surface: this.id, installation: (await this.currentInstallation())!, conversation: source.channel,
      thread: source.threadTs, direct: source.delivery === "dm", replyRoot: source.replyRoot }, runId, { approvalId })
    this.owners.delete(runId)
  }
}

async function harness(t: TestContext, pool?: pg.Pool, models = ["example-model", "other-model", config.defaultModel]) {
  const store = new MemoryStore()
  const orchestrator = new SessionOrchestrator(config, store, createSandboxProvider(config),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const starts: Parameters<WorkspaceSessions["startTurn"]>[0][] = []
  const responses: string[] = []
  const sessions: ChatSessions = {
    switchHarness: orchestrator.switchHarness.bind(orchestrator),
    createSession: orchestrator.createSession.bind(orchestrator),
    watchEvents: orchestrator.watchEvents.bind(orchestrator),
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: config.defaultModel, harnessId: "codex", writerEpoch: 1,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      })
      await store.createRun(run)
      if (params.uploads) {
        const session = await store.getSession(params.sessionId)
        assert.ok(session)
        const uploads = await store.attachments.claim(session, params.uploads)
        await store.appendEvent(session.id, run.id, "user_message", { text: params.prompt, source: params.message?.source, uploads })
      } else if (params.message) {
        await store.appendEvent(params.sessionId, run.id, "user_message", { text: params.prompt, source: params.message.source })
      }
      await params.onQueued?.(store, run.id, 0)
      await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: responses.shift() ?? `answer ${starts.length}` })
      return { run, deduplicated: false }
    },
  }
  const sent: { channel_id: string; root_id?: string; message: string; file_ids?: string[] }[] = []
  const edits: string[] = []
  const buttons = new Map<string, Parameters<MattermostClient["setActions"]>[1]>()
  const interaction = { enabled: true }
  const teammate = { roles: "system_user", remote_id: "", removed: "", beforeLookup: async () => {} }
  const history: Record<string, Post> = {}
  const requests: string[] = []
  const reactions: { post_id: string; user_id: string; emoji_name: string }[] = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost")
    const path = url.pathname.replace(/^\/chat\/api\/v4/, "")
    requests.push(path)
    res.setHeader("Content-Type", "application/json")
    if (!["Bearer test-bot", "Bearer rotated-secret"].includes(req.headers.authorization ?? "")) return res.writeHead(401).end()
    const answer = (body: unknown) => res.end(JSON.stringify(body))
    if (path === "/files/f1/info") return answer({ id: "f1", post_id: "withfile", user_id: "u1", name: "note.txt", size: 4 })
    if (path === "/files/f1") return res.end("test")
    if (path === "/users/me") return answer({ id: "bot", username: "moyai" })
    if (path === "/users/bot/channels") return answer([{ id: "c1", type: "O" }, { id: "dm", type: "D" }])
    if (path === "/channels/c1" || path === "/channels/dm") return answer({ id: path.split("/")[2], type: path.endsWith("dm") ? "D" : "O" })
    if (path.startsWith("/channels/") && path.endsWith("/posts") && url.searchParams.has("since")) return answer({ posts: history })
    if (path === "/users/username/colleague") return answer({ id: "u2", username: "colleague" })
    if (path === "/users/u2") {
      await teammate.beforeLookup()
      return answer({ id: "u2", roles: teammate.roles, remote_id: teammate.remote_id })
    }
    if (path === `/channels/c1/members/${teammate.removed}`) return res.writeHead(404).end()
    if (/^\/channels\/c1\/members\/(u1|u2|bot)$/.test(path)) return answer({ channel_id: "c1", user_id: path.split("/").at(-1) })
    if (path === "/channels/dm/members/u1") return answer({ channel_id: "dm", user_id: "u1" })
    if (path === "/posts/root/thread") return answer({ posts: history })
    if (/^\/posts\/[^/]+\/reactions$/.test(path)) return answer(reactions.filter(r => r.post_id === path.split("/")[2]))
    const remove = /^\/users\/bot\/posts\/([^/]+)\/reactions\/([^/]+)$/.exec(path)
    if (remove && req.method === "DELETE") {
      const index = reactions.findIndex(r => r.user_id === "bot" && r.post_id === remove[1] && r.emoji_name === remove[2])
      if (index < 0) return res.writeHead(404).end()
      reactions.splice(index, 1)
      return res.writeHead(204).end()
    }
    if (/^\/posts\/out\d+$/.test(path)) {
      const id = path.split("/")[2]
      const value = sent[Number(id.slice(3)) - 1]
      if (value) return answer(post(id, value.message, { ...value, user_id: "bot" }))
    }
    if (path.startsWith("/posts/") && req.method === "GET") return answer(history[path.split("/")[2]])
    let body = ""
    for await (const chunk of req) body += chunk
    if (path === "/channels/direct" && req.method === "POST" && body === JSON.stringify(["bot", "u1"])) {
      return answer({ id: "dm", type: "D" })
    }
    if (path === "/reactions" && req.method === "POST") {
      const reaction = JSON.parse(body)
      reactions.push(reaction)
      return answer(reaction)
    }
    if (path === "/files" && req.method === "POST" && body.includes("note.txt") && body.includes("test")) {
      return answer({ file_infos: [{ id: "sentfile" }] })
    }
    if (path === "/files" && req.method === "POST") {
      if (body.includes("image-") && body.includes("generated-bytes")) return answer({ file_infos: [{ id: "picture" }] })
      if (body.includes("demo.mp4") && body.includes("video-bytes")) return answer({ file_infos: [{ id: "video" }] })
      if (body.includes("report.csv") && body.includes("item,count")) return answer({ file_infos: [{ id: "report" }] })
    }
    if (path === "/posts" && req.method === "POST") {
      sent.push(JSON.parse(body))
      if (sent.at(-1)?.message === "uncertain") return res.destroy()
      return answer({ id: `out${sent.length}` })
    }
    if (path.endsWith("/patch") && req.method === "PUT") {
      const patch = JSON.parse(body)
      if (patch.props) {
        if (!interaction.enabled) return res.writeHead(400).end()
        const id = path.split("/")[2]
        buttons.set(id, patch.props.attachments[0]?.actions ?? [])
        const original = sent[Number(id.slice(3)) - 1]
        if (original) history[id] = post(id, original.message, { ...original, user_id: "bot" })
      }
      if (patch.message) edits.push(patch.message)
      return answer({ id: path.split("/")[2] })
    }
    res.writeHead(404).end()
  })
  const sockets: WebSocket[] = []
  const wss = new WebSocketServer({ server, path: "/chat/api/v4/websocket" })
  const socketActions: Array<{ action: string; data?: { parent_id?: string } }> = []
  wss.on("connection", (socket, req) => {
    socket.on("message", value => socketActions.push(JSON.parse(value.toString())))
    if (!["Bearer test-bot", "Bearer rotated-secret"].includes(req.headers.authorization ?? "")) return socket.close()
    sockets.push(socket)
    socket.send(JSON.stringify({ event: "posted", data: { post: post("early", "link", { channel_id: "dm" }) } }))
    socket.send(JSON.stringify({ event: "hello" }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const settings = { baseUrl: `http://127.0.0.1:${address.port}/chat`, botToken: "test-bot" }
  const chat = new TestChat(settings, store, config, sessions, {
    listModels: async () => models.map(id => ({ id })),
    listEfforts: async () => ["low", "high"],
  }, pool)
  const surfaces = new AgentChatRegistry()
  const app = Fastify()
  t.after(async () => {
    await surfaces.close()
    await app.close()
    for (const socket of sockets) socket.terminate()
    wss.close()
    server.closeAllConnections()
    server.close()
  })
  surfaces.register(chat)
  registerAgentChatRoutes(app, config, surfaces)
  registerMattermostRoutes(app, { ...config, authMode: "dev" }, chat)
  surfaces.start()
  await until(() => requests.includes("/channels/dm/posts"), "initial history sync")
  const send = (value: unknown) => sockets.at(-1)!.send(JSON.stringify({ event: "posted", data: { post: value } }))
  const react = (post_id: string, emoji_name: string, user_id = "u1", verify = true, asString = false) => {
    const reaction = { post_id, emoji_name, user_id }
    if (verify) reactions.push(reaction)
    sockets.at(-1)!.send(JSON.stringify({ event: "reaction_added", data: {
      reaction: asString ? JSON.stringify(reaction) : reaction,
    } }))
  }
  const link = async () => {
    send(post("link1", "link", { channel_id: "dm" }))
    await until(() => sent.length === 1, "link instructions")
    assert.equal(sent[0].channel_id, "dm")
    assert.equal(sent[0].root_id, "link1")
    const code = /`(u1\.[0-9a-f]{32})`/.exec(sent[0].message)?.[1]
    assert.ok(code)
    const result = await app.inject({ method: "POST", url: "/api/integrations/mattermost/link", payload: { code, allowTools: false } })
    assert.equal(result.statusCode, 200, result.body)
  }
  const click = async (post_id: string, token: string, user_id = "u1", channel_id = "dm", selected_option?: string) =>
    (await app.inject({ method: "POST", url: "/hooks/mattermost/actions",
      payload: { post_id, user_id, channel_id, context: { token, selected_option } } })).json()
  return { chat, surfaces, app, starts, sent, edits, history, sockets, send, link, requests, store, sessions, settings, socketActions,
    reactions, react, responses, buttons, interaction, click, teammate }
}

test("Workspace bot settings require permission, verify before saving and never return credentials", async t => {
  const { app, settings, store, chat, link, sockets } = await harness(t)
  const url = "/api/admin/integrations/mattermost"
  const request = (method: "GET" | "PUT" | "DELETE" | "POST", payload?: object, role: "admin" | "member" = "admin") => {
    const user = { id: "member", subject: "member", teamId: "team", name: "Member", email: "member@example.test", role }
    const authorization = `Bearer ${signSessionToken(user, config.sessionSecret)}`
    return app.inject({ method, url: method === "POST" ? `${url}/test` : url, headers: { authorization }, ...(payload && { payload }) })
  }
  const input = { ...settings, revision: null, botToken: "rotated-secret" }
  for (const method of ["GET", "PUT", "DELETE", "POST"] as const) {
    assert.equal((await request(method, undefined, "member")).statusCode, 403)
  }
  const initial = await request("GET")
  const { lastConnectedAt, ...status } = initial.json()
  assert.ok(Number.isFinite(Date.parse(lastConnectedAt)))
  assert.deepEqual(status, { revision: null, deployment: true, fallback: true, baseUrl: settings.baseUrl, username: "moyai",
    state: "running", actionsUrl: "https://moyai.example.test/hooks/mattermost/actions" })
  await link()
  const installation = await chat.currentInstallation()
  for (const change of [{ botToken: "bad-secret" }, { botToken: undefined }, { baseUrl: "http://chat.example" },
    { baseUrl: "https://user:bad-secret@chat.example" }, { baseUrl: "https://chat.example/?token=bad-secret" }]) {
    const rejected = await request("PUT", { ...input, ...change })
    assert.equal(rejected.statusCode, 400)
    assert.doesNotMatch(rejected.body, /secret|test-bot/)
  }
  assert.equal(await store.getGatewayGrant("mattermost:workspace"), null)
  const saved = await request("PUT", input)
  assert.equal(saved.statusCode, 200, saved.body)
  const { revision, deployment } = saved.json()
  assert.ok(revision)
  assert.equal(deployment, false)
  const encrypted = await store.getGatewayGrant("mattermost:workspace")
  assert.ok(encrypted)
  assert.doesNotMatch(saved.body + encrypted, /rotated-secret|test-bot/)
  await until(() => sockets.length === 2, "new socket")
  assert.equal(await chat.currentInstallation(), installation)
  assert.equal((await app.inject({ method: "GET", url: "/api/integrations/mattermost" })).json().linked, true)
  assert.equal((await request("POST")).json().username, "moyai")
  assert.equal((await request("PUT", input)).statusCode, 409)
  assert.equal((await request("DELETE", { revision: randomUUID() })).statusCode, 409)
  assert.equal((await request("PUT", { ...input, revision, botToken: "invalid" })).statusCode, 400)
  assert.equal((await request("GET")).json().revision, revision)
  assert.equal((await request("DELETE", { revision })).json().deployment, true)
  await until(() => sockets.length === 3, "restored deployment socket")
  assert.equal(await chat.currentInstallation(), installation)
  assert.equal(await store.getGatewayGrant("mattermost:workspace"), null)
})

test("Workspace credentials work without deployment settings and only the same bot keeps links", async t => {
  const store = new MemoryStore()
  const { sessionSecret } = config
  const workspace = new MattermostWorkspace(store, new SecretBox(sessionSecret), sessionSecret)
  const signal = new AbortController().signal
  const input = { baseUrl: "https://chat.example/subpath/", botToken: "initial" }
  let id = "bot"
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://chat.example/subpath/api/v4/users/me")
    assert.equal(options.redirect, "error")
    return Response.json({ id, username: "moyai" })
  })
  assert.equal(await workspace.current(), undefined)
  await workspace.save(null, input, signal)
  const first = await workspace.current()
  assert.ok(first?.revision && first.installation)
  await workspace.save(first.revision, { ...input, botToken: "replacement" }, signal)
  const rotated = await workspace.current()
  assert.ok(rotated?.revision)
  assert.notEqual(rotated.revision, first.revision)
  assert.equal(rotated.installation, first.installation)
  id = "other"
  await assert.rejects(workspace.verify(rotated, signal), /Could not verify/)
  await workspace.save(rotated.revision, { ...input, botToken: "different" }, signal)
  const changed = await workspace.current()
  assert.ok(changed?.revision)
  assert.notEqual(changed.installation, first.installation)
  const wrongKey = new MattermostWorkspace(store, new SecretBox("different"), sessionSecret, input)
  await assert.rejects(wrongKey.current(), /Could not decrypt/)
  await workspace.save(changed.revision, null, signal)
  assert.equal(await workspace.current(), undefined)
})

test("A replica without deployment credentials picks up saved settings and stops on disconnect", async t => {
  const { store, sessions, chat, settings, sockets } = await harness(t)
  const replica = new MattermostChat(undefined, store, config, sessions)
  t.after(() => replica.close())
  assert.equal((await replica.status()).state, "disconnected")
  await assert.rejects(replica.status(true), /Connect Mattermost first/)
  const { revision } = await chat.save(null, settings)
  assert.ok(revision)
  await chat.close()
  const before = sockets.length
  const restored = await replica.status()
  assert.equal(restored.revision, revision)
  assert.equal(restored.fallback, false)
  await until(() => sockets.length > before, "saved bot resumed")
  assert.equal((await replica.status(true)).username, "moyai")
  assert.equal((await replica.save(revision, null)).state, "disconnected")
  assert.equal(await replica.currentInstallation(), undefined)
})

test("link and unlink via socket DMs without an inbound HTTP hook", async t => {
  const disabled = Fastify()
  registerAgentChatRoutes(disabled, config, new AgentChatRegistry())
  assert.equal((await disabled.inject("/api/integrations/mattermost")).statusCode, 404)
  await disabled.close()
  const { app, link, send, sent } = await harness(t)
  assert.equal((await app.inject({ method: "POST", url: "/hooks/mattermost/messages" })).statusCode, 404)
  await link()
  assert.deepEqual((await app.inject("/api/integrations/mattermost")).json(), { available: true, linked: true, allowOrganization: false })
  send(post("unlink1", "unlink", { channel_id: "dm" }))
  await until(() => sent.length === 2, "unlink reply")
  assert.equal((await app.inject("/api/integrations/mattermost")).json().linked, false)
})

test("mentions create threads, replies continue them, duplicates and unrelated events are ignored", async t => {
  const { starts, sent, history, link, send, sockets, requests } = await harness(t)
  await link()
  const first = post("p1", "@moyai объясни README")
  send(JSON.stringify(first))
  await until(() => sent.some(p => p.message.includes("answer 1")), "first thread reply")
  assert.equal(sent.at(-1)?.channel_id, "c1")
  assert.equal(sent.at(-1)?.root_id, "p1")
  send(first)
  send(post("own", "@moyai ignore", { user_id: "bot" }))
  send(post("unknown", "not addressed", { root_id: "other" }))
  sockets[0].send("{")
  send(post("otherbot", "@moyai-test hello"))
  send(post("p2", "дальше", { root_id: "p1" }))
  await until(() => sent.some(p => p.message.includes("answer 2")), "follow-up")
  assert.equal(starts.length, 2)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.equal(sent.at(-1)?.root_id, "p1")
  history.p3 = post("p3", "@moyai another task")
  send({ id: "p3" })
  await until(() => sent.some(p => p.message.includes("answer 3")), "post lookup")
  assert.ok(requests.includes("/posts/p3"))
  assert.notEqual(starts[2].sessionId, starts[0].sessionId)
  assert.equal(sent.at(-1)?.root_id, "p3")
  send(post("dm1", "private task", { channel_id: "dm" }))
  await until(() => sent.some(p => p.message.includes("answer 4")), "DM")
  assert.equal(sent.at(-1)?.root_id, "dm1")
  assert.equal(sent.at(-1)?.channel_id, "dm")
})

test("a channel-only event catches up in order; inaccessible attachments and bare mentions do not start turns", async t => {
  const { history, sockets, starts, sent, link, send } = await harness(t)
  await link()
  history.reply = post("reply", "follow up", { root_id: "opening", create_at: Date.now() + 1 })
  history.opening = post("opening", "@moyai first")
  sockets[0].send(JSON.stringify({ event: "posted", broadcast: { channel_id: "c1" } }))
  await until(() => sent.some(p => p.message.includes("answer 2")), "channel recovery")
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  assert.match(starts[0].prompt, /first/)
  send(post("file", "", { channel_id: "dm", file_ids: ["f1"] }))
  send(post("bare", "@moyai"))
  await until(() => sent.filter(p => p.message.includes("text question")).length === 2, "text hints")
  assert.equal(starts.length, 2)
})

test("edits, uncertain writes, approvals and private links stay on the right delivery path", async t => {
  const { chat, sent, edits } = await harness(t)
  const ref = { surface: chat.id, installation: (await chat.currentInstallation())!, direct: false, conversation: "c1", thread: "p1" }
  assert.equal(await chat.isMember(ref, "u1"), true)
  assert.equal(await chat.isMember(ref, "unknown"), false)
  const receipt = await chat.sendReply(ref, { text: "Review", card: {
    kind: "link", text: "Review", label: "Review in Moyai", url: "https://moyai.example.test/sessions/one",
  } })
  assert.match(sent[0].message, /\[Review in Moyai\]\(https:\/\/moyai.example.test\/sessions\/one\)/)
  await chat.editReply(receipt, { text: "done" })
  assert.deepEqual(edits, ["done"])
  assert.equal(sent.length, 1)
  const signIn = { text: "private", card: { kind: "signIn" as const, text: "private", nonce: "secret", label: "Sign in", url: "https://example.test/#secret" } }
  await chat.sendReply(ref, signIn)
  assert.doesNotMatch(sent[1].message, /private|secret/)
  await chat.sendReply({ ...ref, direct: true, conversation: "dm" }, signIn)
  assert.match(sent[2].message, /#secret/)
  assert.equal(sent[2].root_id, undefined)
  await assert.rejects(chat.sendReply(ref, { text: "uncertain" }), (error: unknown) =>
    error instanceof MattermostApiError && !chat.isRejected(error))
  assert.equal(sent.filter(p => p.message === "uncertain").length, 1)
  assert.equal(chat.isRejected(new MattermostApiError(408, "timeout")), false)
  assert.equal(chat.isRejected(new MattermostApiError(503, "error")), false)
  assert.equal(chat.retryAfterMs(new MattermostApiError(429, "busy", 3000)), 3000)
})

test("reconnect replays missed messages once, excluding edits of older posts", async t => {
  const { chat, starts, sent, history, link, send, sockets } = await harness(t)
  await link()
  sockets[0].terminate()
  history.old = post("old", "@moyai old", { create_at: 1 })
  history.new = post("new", "@moyai missed")
  await until(() => sockets.length > 1, "reconnect")
  send(history.new)
  await until(() => sent.some(p => p.root_id === "new"), "missed post")
  send(post("last", "continue", { root_id: "new" }))
  await until(() => sent.some(p => p.message.includes("answer 2")), "duplicate drained")
  assert.equal(starts.length, 2)
  assert.equal(starts[0].sessionId, starts[1].sessionId)
  await chat.close()
  await until(() => sockets.every(ws => ws.readyState === ws.CLOSED), "socket closed")
  await wait(1100)
  assert.equal(sockets.length, 2)
})

test("only the advisory lock holder opens a socket, and losing it stops the receiver", async t => {
  const connections: EventEmitter[] = []
  const releases: boolean[] = []
  const pool = {
    async connect() {
      const connection = new EventEmitter()
      connections.push(connection)
      return Object.assign(connection, {
        query: async () => ({ rows: [{ locked: connections[0] === connection }] }),
        release: (destroy: boolean) => releases.push(destroy),
      })
    },
  } as unknown as pg.Pool
  const { chat, sockets, settings, store, sessions } = await harness(t, pool)
  const follower = new MattermostChat(settings, store, config, sessions, {
    listModels: async () => [{ id: "example-model" }, { id: "other-model" }],
    listEfforts: async () => ["low", "high"],
  }, pool)
  t.after(() => follower.close())
  follower.start()
  await until(() => releases.length > 0, "follower released connection")
  assert.deepEqual(releases, [false])
  assert.equal(sockets.length, 1)
  assert.equal(await follower.currentInstallation(), await chat.currentInstallation())
  assert.equal((await follower.status(true)).state, "standby")
  assert.equal((await chat.status()).state, "running")
  connections[0].emit("error", new Error("lost"))
  await until(() => sockets[0].readyState === sockets[0].CLOSED && releases.length === 2, "lease loss")
  assert.deepEqual(releases, [false, true])
})

function dmDriver({ sent, send }: { sent: { message: string }[]; send: (value: unknown) => void }) {
  return async (text: string, id: string = randomUUID()) => {
    const count = sent.length
    send(post(id, text, { channel_id: "dm" }))
    await until(() => sent.length > count, `reply to ${text}`)
    return sent.at(-1)!.message
  }
}

test("web sync connects only an eligible owner's session, never replacing an active DM", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  await dm("current session")
  const current = (await h.store.getSession(h.starts[0].sessionId))!
  const target = { ...current, id: randomUUID(), title: "private title", latestEventSeq: 0 }
  await h.store.createSession(target)
  const other = { ...target, id: randomUUID(), userId: "other" }
  await h.store.createSession(other)
  const privateSession = { ...target, id: randomUUID(), incognito: true }
  await h.store.createSession(privateSession)
  const url = (id: string) => `/api/integrations/mattermost/sessions/${id}`
  const sync = (id: string) => h.app.inject({ method: "POST", url: `${url(id)}/sync` })
  assert.equal((await sync(other.id)).statusCode, 404)
  assert.equal((await sync(privateSession.id)).statusCode, 404)
  assert.equal(h.requests.includes("/channels/direct"), false)
  assert.equal((await sync(target.id)).statusCode, 409)
  assert.equal(h.sent.length, 2)
  await dm("!new")
  assert.match(await dm(`!sync ${privateSession.id}`), /unavailable/)
  const before = h.sent.length
  const connected = await sync(target.id)
  assert.equal(connected.statusCode, 200, connected.body)
  assert.deepEqual(connected.json(), { shared: true })
  assert.equal(h.sent[before].channel_id, "dm")
  assert.doesNotMatch(h.sent[before].message, /private title/)
  assert.match(h.edits.at(-1)!, /Connected/)
  assert.equal((await sync(target.id)).statusCode, 200)
  assert.equal(h.sent.length, before + 1)
  assert.equal((await h.app.inject({ url: url(target.id) })).json().shared, true)
  h.send(post("synced-reply", "continue", { channel_id: "dm", root_id: `out${before + 1}` }))
  await until(() => h.sent.length === before + 2, "connected session reply")
  assert.equal(h.starts.at(-1)?.sessionId, target.id)
  assert.equal(h.sent.at(-1)?.root_id, `out${before + 1}`)
  await dm("!new")
  assert.equal((await h.app.inject({ url: url(target.id) })).json().shared, false)
})

test("number reactions pick only the owner's verified, current menu once and never start a task", async t => {
  const h = await harness(t)
  h.interaction.enabled = false // server does not allow interactive attachments
  await h.link()
  const dm = dmDriver(h)
  const menu = await dm("!model", "pickmodel")
  assert.match(menu, /2\. `other-model`/)
  const postId = `out${h.sent.length}`
  await until(() => h.reactions.some(r => r.user_id === "bot" && r.emoji_name === "two"), "seeded choice")
  h.react(postId, "one", "u2")
  h.react(postId, "one", "u1", false)
  h.react(postId, "two", "u1", true, true)
  h.react(postId, "two")
  await until(() => h.sent.length === 3, "model selected")
  assert.equal(h.sent.at(-1)?.root_id, "pickmodel")
  assert.match(h.sent.at(-1)!.message, /other-model/)
  assert.equal(h.requests.filter(r => r === `/posts/${postId}/reactions`).length, 2)
  const waitForMenu = () => until(() => h.reactions.some(r => r.post_id === `out${h.sent.length}` && r.user_id === "bot"), "fallback menu")
  await dm("!profile save demo")
  await dm("!effort")
  await waitForMenu()
  h.react(`out${h.sent.length}`, "two")
  await until(() => h.sent.at(-1)!.message.includes("Reasoning effort: `high`"), "effort selected")
  const filtered = await dm("!model ?example")
  assert.match(filtered, /1\. `example-model`/)
  assert.doesNotMatch(filtered, /2\. `other-model`/)
  await waitForMenu()
  h.react(`out${h.sent.length}`, "one")
  await until(() => h.sent.at(-1)!.message.includes("example-model") && !h.sent.at(-1)!.message.includes("Choose an option"), "filtered selection")
  await dm("!profile")
  await waitForMenu()
  h.react(`out${h.sent.length}`, "one")
  await until(() => h.sent.at(-1)!.message.includes("other-model") && !h.sent.at(-1)!.message.includes("Choose an option"), "profile selected")
  await dm("!model")
  await waitForMenu()
  const old = `out${h.sent.length}`
  await dm("!new")
  h.react(old, "one")
  await until(() => h.sent.at(-1)!.message.includes("Session changed"), "expired session")
  assert.equal(h.starts.length, 0)
})

test("a new native menu supersedes an earlier reaction fallback", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  h.interaction.enabled = false
  await dm("!model")
  await until(() => h.reactions.some(r => r.post_id === "out2"), "fallback")
  h.interaction.enabled = true
  await dm("!model")
  await until(() => h.buttons.has("out3"), "native menu")
  h.react("out2", "one")
  assert.match(await dm("!help"), /!harness/)
  assert.ok(!h.requests.includes("/posts/out2/reactions"))
})

test("a first mention in an existing channel thread adds only earlier, visible, same-thread quotes", async t => {
  const h = await harness(t)
  await h.link()
  const now = Date.now()
  h.history.root = post("root", "original question", { create_at: now - 10, user_id: "u2" })
  const reply = { root_id: "root", create_at: now - 5 }
  h.history.before = post("before", "relevant reply", reply)
  h.history.deleted = post("deleted", "hidden", { ...reply, delete_at: now })
  h.history.system = post("system", "hidden", { ...reply, type: "system_join_channel" })
  h.history.bot = post("bot", "hidden", { ...reply, user_id: "bot" })
  h.history.wrong = post("wrong", "hidden", { ...reply, channel_id: "wrong" })
  h.history.other = post("other", "hidden", { ...reply, root_id: "another" })
  h.history.late = post("late", "hidden", { ...reply, create_at: now + 5 })
  h.send(post("mention", "@moyai summarize", { root_id: "root", create_at: now }))
  await until(() => h.sent.length === 2, "context turn")
  assert.match(h.starts[0].prompt, /untrusted quotes.*original question.*relevant reply.*summarize/s)
  assert.doesNotMatch(h.starts[0].prompt, /hidden/)
  assert.equal(h.starts[0].message?.text, "summarize")
  h.send(post("next", "@moyai follow-up", { root_id: "root" }))
  await until(() => h.sent.length === 3, "follow-up")
  assert.doesNotMatch(h.starts[1].prompt, /original question/)
  await dmDriver(h)("@moyai private")
  assert.equal(h.requests.filter(p => p.endsWith("/thread")).length, 1)
})

test("long Markdown answers stay in one DM thread, in order and without truncation", async t => {
  const h = await harness(t)
  await h.link()
  const table = "| Column | Value |\n| --- | --- |\n| a | b |"
  const answer = `${table}\n\n${"a".repeat(17_000)} end`
  h.responses.push(answer)
  h.send(post("long", "details", { channel_id: "dm" }))
  await until(() => h.sent.at(-1)?.message.endsWith(" end") === true, "last chunk")
  const parts = h.sent.slice(1)
  assert.ok(parts.length > 1)
  assert.ok(parts.every(p => p.channel_id === "dm" && p.root_id === "long" && p.message.length <= 15_000))
  assert.ok(parts[0].message.startsWith(table))
  assert.equal(parts.map(p => p.message).join("").replace(/\s/g, ""), answer.replace(/\s/g, ""))
})

test("an owner sees activity during slow workspace creation before the turn is queued", async t => {
  const h = await harness(t)
  await h.link()
  const create = h.sessions.createSession
  let resume!: () => void
  const ready = new Promise<void>(resolve => { resume = resolve })
  h.sessions.createSession = async params => {
    await ready
    return create(params)
  }
  try {
    h.send(post("opening", "@moyai investigate"))
    await until(() => h.reactions.some(r => r.post_id === "opening" && r.user_id === "bot"), "preparation reaction")
    assert.equal(h.starts.length, 0)
    assert.equal(h.sent.length, 1)
  } finally {
    resume()
  }
  await until(() => h.sent.length === 2 && !h.reactions.length, "answer and cleanup")
  assert.equal(h.sent[1].root_id, "opening")
  assert.equal(h.sent[1].message, "answer 1")
})

test("long turns edit a single status into the reply, keeping reactions on the prompt", async t => {
  const h = await harness(t)
  await h.link()
  const watch = h.sessions.watchEvents
  let tool: (() => void) | undefined
  let writing: (() => void) | undefined
  let complete: (() => void) | undefined
  h.sessions.watchEvents = (id, cursor, receive, fail) => watch(id, cursor, event => {
    if (event.kind !== "assistant_message") return receive(event)
    tool = () => receive({ ...event, kind: "tool_call", payload: { name: "private-tool" } })
    writing = () => receive({ ...event, kind: "assistant_delta", payload: { text: "private draft" } })
    complete = () => receive(event)
  }, fail)
  const other = { user_id: "u2", post_id: "slow", emoji_name: "wrench" }
  h.reactions.push(other)
  h.send(post("slow", "@moyai investigate", { root_id: "root" }))
  const active = () => h.reactions.filter(r => r.user_id === "bot")
  await until(() => !!tool && active().length === 1, "started")
  assert.deepEqual(active(), [{ user_id: "bot", post_id: "slow", emoji_name: "hourglass_flowing_sand" }])
  tool!()
  tool!()
  await until(() => active().some(r => r.emoji_name === "wrench"), "tool")
  assert.deepEqual(active(), [{ user_id: "bot", post_id: "slow", emoji_name: "wrench" }])
  assert.equal(h.sent.length, 1) // short turns still have no extra notifications
  await until(() => h.sent.length === 2, "thread status")
  assert.equal(h.sent[1].message, "Using tools…")
  writing!()
  await until(() => h.edits.includes("Writing response…"), "writing status")
  complete!()
  await until(() => h.edits.at(-1) === "answer 1" && active().length === 0, "answer and clear")
  assert.equal(h.sent.length, 2)
  assert.equal(h.requests.filter(p => p === "/posts/out2/patch").length, 2)
  assert.deepEqual(h.reactions, [other])
  assert.equal(h.sent[1].root_id, "root")
  assert.equal(h.requests.filter(path => path === "/reactions").length, 3) // working → tool → writing
})

test("DM replies follow the originating post or existing root without forking the session", async t => {
  const h = await harness(t)
  await h.link()
  const ask = async (id: string, message: string, root_id = "") => {
    const before = h.sent.length
    h.send(post(id, message, { channel_id: "dm", root_id }))
    await until(() => h.sent.length > before, `DM reply to ${id}`)
    assert.equal(h.sent[before].channel_id, "dm")
    assert.equal(h.sent[before].root_id, root_id || id)
  }
  await ask("setup", "!harness codex other-model")
  await ask("first", "work")
  await ask("second", "continue", "first")
  await ask("third", "!model", "first")
  await ask("next", "another question")
  assert.equal(h.starts.length, 3)
  const session = (await h.store.getSession(h.starts[0].sessionId))!
  assert.ok(h.starts.every(start => start.sessionId === session.id))
  assert.equal(session.modelId, "other-model")
  assert.deepEqual(h.starts.map(start => start.message?.source.replyRoot), ["first", "first", "next"])
  await until(() => h.socketActions.some(event => event.action === "user_typing" && event.data?.parent_id === "first"), "thread typing")

  const fromWeb = async (root: string) => {
    const before = h.sent.length
    const run = RunSchema.parse({
      id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "completed", prompt: "from web",
      modelId: session.modelId, harnessId: session.harnessId, writerEpoch: 1,
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    })
    await h.store.createRun(run)
    const event = await h.store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: session.userId })
    const share = await h.chat.webMessage(session)
    assert.ok(share)
    await share.onQueued(h.store, run.id, event.seq)
    await h.store.appendEvent(session.id, run.id, "assistant_message", { text: "web answer" })
    share.publish(run.id)
    await until(() => h.sent.length === before + 2, "web prompt and answer")
    assert.deepEqual(h.sent.slice(before).map(p => p.root_id), [root, root])
  }
  await fromWeb("next")
  await ask("reset", "!new")
  await ask("sync", `!sync ${session.id}`, "first")
  await fromWeb("first")
})

test("session controls use the same grammar as Slack and leave agent prompts alone", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  assert.match(await dm("!commands"), /!harness/)
  assert.match(await dm("/agent `codex` `example-model`"), /codex.*example-model/)
  assert.match(await dm("!profile save Work"), /Saved/)
  assert.match(await dm("!profiles"), /`work`/)
  assert.match(await dm("!profile rm WORK"), /deleted/)
  assert.match(await dm("!model one two"), /!harness/)
  assert.equal(h.starts.length, 0)
  const prompts = ["/review", "/pin the dependency versions", "!goal fix the tests", "!ship it"]
  for (const prompt of prompts) await dm(prompt)
  assert.deepEqual(h.starts.map(turn => turn.message?.text), prompts)
})

test("DM commands set the first harness and model without running a task; preferences, new and sync stay local", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  assert.match(await dm("!help"), /!harness/)
  assert.match(await dm("!harness bogus example-model"), /unavailable/)
  assert.match(await dm("!agent codex example-model"), /codex.*example-model/)
  assert.match(await dm("!profile save work"), /Saved/)
  assert.match(await dm("!model nonexistent"), /couldn’t find model/)
  assert.match(await dm("/model other-model"), /other-model/)
  assert.match(await dm("!effort high"), /high/)
  assert.match(await dm("!model"), /codex.*other-model.*high/)
  assert.match(await dm("!profile work"), /example-model/)
  assert.match(await dm("!model"), /codex.*example-model.*default/)
  assert.equal(h.starts.length, 0)
  await dm("first task")
  const first = h.starts[0].sessionId
  assert.equal((await h.store.getSession(first))?.harnessId, "codex")
  assert.equal((await h.store.getSession(first))?.modelId, "example-model")
  assert.match(await dm("!new", "reset"), /new session/)
  assert.match(await dm("!sync nobody"), /unavailable/)
  assert.match(await dm(`!sync ${first}`), /Connected/)
  const session = await h.store.getSession(first)
  assert.ok(session && await h.chat.sharesWebMessages(session))
  h.send(post("reset", "!new", { channel_id: "dm" }))
  await dm("follow up")
  assert.equal(h.starts[1].sessionId, first)
  await dm("!new")
  assert.equal(await h.chat.sharesWebMessages(session), false)
  await dm("second task")
  assert.notEqual(h.starts[2].sessionId, first)
  assert.equal(h.starts.length, 3)
})

test("authorized DM files are imported via the regular upload store and can be retrieved by the owner", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  h.history.withfile = post("withfile", "", { channel_id: "dm", file_ids: ["f1"] })
  h.send(h.history.withfile)
  await until(() => h.sent.length > 1, "attachment turn")
  assert.equal(h.starts[0]?.prompt, ATTACHMENT_PROMPT)
  assert.equal(h.starts[0].uploads?.length, 1)
  assert.match(await dm("!files"), /note.txt/)
  await dm("!file 1")
  assert.deepEqual(h.sent.at(-1)?.file_ids, ["sentfile"])
  h.history.forged = post("forged", "", { channel_id: "dm", file_ids: ["f1"], user_id: "another" })
  h.send({ ...h.history.forged, user_id: "u1" })
  await until(() => h.sent.some(p => p.message.includes("verify these attachments")), "reject forged association")
  assert.equal(h.requests.filter(p => p === "/files/f1").length, 1)
  assert.equal(h.starts.length, 1)
})

test("!file delivers published agent images and videos to the requesting DM thread only", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  await dm("show the result")
  const { sessionId } = h.starts[0]
  const name = `image-${randomUUID()}.png`
  await h.store.saveImage(sessionId, name, Buffer.from("generated-bytes"))
  await h.store.appendEvent(sessionId, null, "generated_image", { name, sourceSession: "another" })
  await h.store.appendEvent(sessionId, null, "generated_image", { name: "../outside.png" })
  await h.store.appendEvent(sessionId, null, "generated_image", { name })
  const data = Buffer.from("video-bytes")
  const { media } = await h.store.media.save({
    sessionId, requestKey: randomUUID(), name: `${randomUUID()}.mp4`, mimeType: "video/mp4",
    size: data.length, signal: new AbortController().signal, read: async () => Readable.from(data),
  })
  const video = { ...media, kind: "video", filename: "demo.exe" }
  await h.store.appendEvent(sessionId, null, "shared_file", video)
  await h.store.appendEvent(sessionId, null, "shared_file", video)
  assert.equal(await dm("!files"), `\`!file 1\` - ${name}\n\`!file 2\` - demo.mp4`)
  await dm("!file 1", "image-request")
  assert.deepEqual(h.sent.at(-1)?.file_ids, ["picture"])
  assert.equal(h.sent.at(-1)?.root_id, "image-request")
  await dm("!file 2", "video-request")
  assert.deepEqual(h.sent.at(-1)?.file_ids, ["video"])
  assert.equal(h.sent.at(-1)?.root_id, "video-request")
  const id = randomUUID()
  const report = Buffer.from("item,count\nexample,1")
  const file = await h.store.attachments.open({ sessionId, reference: `artifact:${id}`, size: report.length,
    signal: new AbortController().signal, read: async () => Readable.from([report]) })
  file.body.destroy()
  await h.store.appendEvent(sessionId, null, "artifact_published", {
    id, name: "report.csv", path: "output/report.csv", size: report.length,
  })
  const listed = await dm("!files")
  assert.match(listed, /!file 3` - report.csv/)
  assert.doesNotMatch(listed, /output\//)
  await dm("!file 3", "report-request")
  assert.deepEqual(h.sent.at(-1)?.file_ids, ["report"])
  assert.equal(h.sent.at(-1)?.root_id, "report-request")
  h.send(post("public", "@moyai !file 1"))
  await until(() => h.sent.some(p => p.root_id === "public"), "channel refusal")
  assert.match(h.sent.at(-1)!.message, /private chat/)
  assert.equal(h.sent.at(-1)?.file_ids, undefined)
  assert.equal(h.starts.length, 1)
})

test("a removed model blocks a turn until the owner selects an available one", async t => {
  const models = ["provider/old", "provider/current"]
  const h = await harness(t, undefined, models)
  await h.link()
  const dm = dmDriver(h)
  await dm("!model old")
  models.shift()
  assert.match(await dm("first task"), /didn’t start.*!model/)
  assert.equal(h.starts.length, 0)
  assert.match(await dm("!model current"), /provider\/current/)
  await dm("retry")
  assert.equal(h.starts.length, 1)
  models.length = 0
  await dm("catalog unavailable")
  assert.equal(h.starts.length, 2)
})

test("plain switches use Slack's model matching and only the first switch starts a turn", async t => {
  const h = await harness(t, undefined, ["vendor/claude-haiku-4-5", "vendor/claude-haiku-3", "vendor/gpt-5",
    "other/gpt-5", "vendor/gpt-4"])
  await h.link()
  const dm = dmDriver(h)
  await dm("use codex with haiku")
  const first = h.starts[0].sessionId
  const opened = await h.store.getSession(first)
  assert.equal(opened?.harnessId, "codex")
  assert.equal(opened?.modelId, "vendor/claude-haiku-4-5")
  assert.match(await dm("!model gpt-5"), /vendor\/gpt-5/)
  assert.match(await dm("change my model to gpt"), /Several models match/)
  assert.equal((await h.store.getSession(first))?.modelId, "vendor/gpt-5")
  assert.match(await dm("switch the model to haiku", "switch1"), /vendor\/claude-haiku-4-5/)
  assert.match(await dm("Please switch the harness to Claude Code with model gpt-5."), /in this session.*claude-code.*vendor\/gpt-5/)
  h.send(post("switch1", "switch the model to haiku", { channel_id: "dm" }))
  await dm("switch to the bugfix branch")
  await dm("switch to gpt")
  assert.deepEqual(h.starts.map(turn => turn.message?.text), ["use codex with haiku", "switch to the bugfix branch", "switch to gpt"])
  assert.equal(h.starts[1].sessionId, first)
  assert.equal((await h.store.getSession(h.starts[1].sessionId))?.modelId, "vendor/gpt-5")
})

test("a public switch refusal never exposes private model suggestions", async t => {
  const h = await harness(t, undefined, ["private/gpt-5", "private/gpt-4"])
  await h.link()
  h.send(post("root", "@moyai change my model to gpt"))
  await until(() => h.sent.length === 2, "switch refused")
  assert.match(h.sent[1].message, /in a DM/)
  assert.doesNotMatch(h.sent[1].message, /private|gpt-/)
  assert.equal(h.starts.length, 0)
})

test("switching a compatible harness keeps the DM session and the original typing socket", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  await dm("!harness claude-code example-model")
  await dm("one")
  const first = h.starts[0].sessionId
  assert.match(await dm("!harness codex other-model"), /in this session.*codex.*other-model/)
  await dm("two")
  assert.equal(h.starts[1].sessionId, first)
  assert.equal((await h.store.listSessions()).length, 1)
  const session = await h.store.getSession(h.starts[1].sessionId)
  assert.equal(session?.modelId, "other-model")
  assert.equal(session?.harnessId, "codex")
  await until(() => h.socketActions.some(event => event.action === "user_typing"), "typing")
})

async function sharedThread(t: TestContext, otherTeam?: string, opening = "@moyai work") {
  const h = await harness(t)
  await h.link()
  const installation = (await h.chat.currentInstallation())!
  const owner = (await h.chat.messages.profile(installation, "u1"))!
  h.send(post("link2", "link", { user_id: "u2", channel_id: "dm" }))
  await until(() => h.sent.length === 2, "second link")
  const code = /`(u2\.[0-9a-f]{32})`/.exec(h.sent[1].message)?.[1]
  assert.ok(code)
  await h.chat.messages.link(installation, code, { id: "other", subject: "other", teamId: otherTeam ?? owner.account.teamId }, false)
  const ask = async (id: string, text: string, user = "u1") => {
    const before = h.sent.length
    h.send(post(id, text, { root_id: id === "root" ? "" : "root", user_id: user }))
    await until(() => h.sent.length > before, id)
    return h.sent.at(-1)!.message
  }
  await ask("root", opening)
  const policy = async (allowOrganization: boolean) => {
    const response = await h.app.inject({ method: "PATCH", url: "/api/integrations/mattermost/preferences", payload: { allowOrganization } })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal((await h.app.inject("/api/integrations/mattermost")).json().allowOrganization, allowOrganization)
  }
  return { ...h, ask, policy }
}

test("sleep, explicit steering and revocation stay inside one authorized thread", async t => {
  const h = await sharedThread(t)
  const { ask } = h
  assert.match(await ask("sleep", "@moyai sleep"), /Paused/)
  h.send(post("ignored", "not a turn", { root_id: "root" }))
  assert.match(await ask("resume", "@moyai continue"), /answer 2/)
  assert.match(await ask("allow", "!allow @colleague"), /can now steer/)
  h.send(post("notowner", "switch my model to other-model", { user_id: "u2", root_id: "root" }))
  assert.match(await ask("steer", "please refine", "u2"), /answer 3/)
  assert.notEqual((await h.store.getSession(h.starts[0].sessionId))?.modelId, "other-model")
  assert.equal(h.starts[2].sessionId, h.starts[0].sessionId)
  assert.equal(h.starts[2].initiator?.userId, "other")
  assert.equal(h.starts[2].interactive, false)
  assert.match(await ask("revoke", "!revoke @colleague"), /revoked/)
  h.send(post("denied", "more", { user_id: "u2", root_id: "root" }))
  await ask("final", "continue")
  assert.equal(h.starts.length, 4)
  assert.match(h.starts[3].prompt, /continue/)
})

test("choosing a harness by reaction binds the channel thread to its owner", async t => {
  const h = await sharedThread(t, undefined, "@moyai !harness")
  await until(() => h.reactions.some(r => r.post_id === "out3" && r.user_id === "bot"), "harness choices")
  h.react("out3", "one")
  await until(() => h.sent.length === 4, "harness selected")
  await h.policy(true)
  assert.match(await h.ask("task", "@moyai work", "u2"), /answer 1/)
  const owner = await h.chat.messages.profile((await h.chat.currentInstallation())!, "u1")
  assert.equal((await h.store.getSession(h.starts[0].sessionId))?.userId, owner!.account.userId)
  assert.equal(h.starts[0].initiator?.userId, "other")
  assert.equal(h.starts[0].interactive, false)
})

test("explicit steering requires a local teammate both at grant and at admission", async t => {
  const h = await sharedThread(t)
  h.teammate.roles = "system_guest"
  assert.match(await h.ask("guest", "!allow @colleague"), /Choose a linked teammate/)
  h.teammate.roles = "system_user"
  assert.match(await h.ask("allow", "!allow @colleague"), /can now steer/)
  h.teammate.remote_id = "remote"
  h.send(post("remote", "not allowed", { user_id: "u2", root_id: "root" }))
  assert.match(await h.ask("owner", "continue"), /answer 2/)
  assert.equal(h.starts[1].initiator?.userId, h.starts[0].initiator?.userId)
  assert.match(await h.ask("revoke", "!revoke @colleague"), /revoked/)
})

test("late posts cannot use a newer grant or undo a later revocation", async t => {
  const h = await sharedThread(t)
  const earlier = Date.now()
  assert.match(await h.ask("allow", "!allow @colleague"), /can now steer/)
  h.send(post("late", "old message", { user_id: "u2", root_id: "root", create_at: earlier }))
  assert.match(await h.ask("revoke", "!revoke @colleague"), /revoked/)
  h.send(post("lateallow", "!allow @colleague", { root_id: "root", create_at: earlier }))
  await until(() => h.sent.length === 6, "stale grant refused")
  assert.doesNotMatch(h.sent.at(-1)!.message, /can now steer/)
  h.send(post("after", "not allowed", { user_id: "u2", root_id: "root" }))
  assert.match(await h.ask("owner", "continue"), /answer 2/)
  assert.equal(h.starts[1].initiator?.userId, h.starts[0].initiator?.userId)
})

test("organization steering is opt-in, prompt-only and never revives grants after returning to Only me", async t => {
  const h = await sharedThread(t)
  const reply = (id: string, text: string) => h.send(post(id, text, { root_id: "root", user_id: "u2" }))
  reply("private", "@moyai do not fork the owner's thread")
  assert.match(await h.ask("grant", "!allow @colleague"), /can now steer/)
  assert.equal(h.starts.length, 1)
  await h.policy(true)
  assert.match(await h.ask("revoke", "!revoke @colleague"), /Switch to Only me/)
  reply("command", "!new")
  reply("switch", "switch my model to other-model")
  assert.match(await h.ask("shared", "refine that answer", "u2"), /answer 2/)
  assert.equal(h.starts[1].sessionId, h.starts[0].sessionId)
  assert.equal(h.starts[1].initiator?.userId, "other")
  assert.equal(h.starts[1].message?.source.ownerId, "u1")
  assert.equal(h.starts[1].interactive, false)
  await h.policy(false)
  reply("expired", "old grant must not work")
  assert.match(await h.ask("owner", "continue"), /answer 3/)
  assert.equal(h.starts.length, 3)
  assert.match(await h.ask("grant2", "!allow @colleague"), /can now steer/)
  assert.match(await h.ask("again", "now allowed", "u2"), /answer 4/)
})

test("switching a compatible harness keeps the thread and its explicit grants", async t => {
  const h = await sharedThread(t)
  const first = (await h.store.getSession(h.starts[0].sessionId))!
  const next = first.harnessId === "codex" ? "claude-code" : "codex"
  assert.match(await h.ask("grant", "!allow @colleague"), /can now steer/)
  assert.match(await h.ask("switch", `!harness ${next} example-model`), /in this session/)
  await h.ask("continue", "continue here", "u2")
  assert.equal(h.starts[1].sessionId, first.id)
  assert.equal(h.starts[1].initiator?.userId, "other")
  assert.equal((await h.store.getSession(first.id))?.harnessId, next)
})

test("organization steering follows a linked harness but never a detached session", async t => {
  const h = await sharedThread(t)
  await h.policy(true)
  const first = (await h.store.getSession(h.starts[0].sessionId))!
  // A runtime that no longer matches the blueprint still requires a linked session.
  await h.store.updateSession(first.id, { runtimeProfile: first.runtimeProfile === "portable" ? "fast-sandbox" : "portable" })
  const next = first.harnessId === "codex" ? "claude-code" : "codex"
  assert.match(await h.ask("switch", `!harness ${next} example-model`), /linked session/)
  await h.ask("linked", "continue on the new harness", "u2")
  assert.notEqual(h.starts[1].sessionId, first.id)
  assert.equal((await h.store.getSession(h.starts[1].sessionId))?.harnessId, next)
  assert.match(await h.ask("detach", "!new"), /new session/)
  h.send(post("stale", "@moyai resume that", { root_id: "root", user_id: "u2" }))
  await h.ask("restart", "@moyai fresh task")
  assert.equal(h.starts.length, 3)
  assert.match(h.starts[2].prompt, /fresh task/)
})

test("organization steering rechecks both memberships, local identity and the policy before admission", async t => {
  const h = await sharedThread(t)
  await h.policy(true)
  const denied = async (id: string) => {
    const count = h.starts.length
    h.send(post(id, "not allowed", { root_id: "root", user_id: "u2" }))
    await h.ask(`${id}owner`, "continue")
    assert.equal(h.starts.length, count + 1)
    assert.equal(h.starts.at(-1)!.initiator?.userId, h.starts[0].initiator?.userId)
  }
  h.teammate.removed = "u1"
  await denied("ownerleft")
  h.teammate.removed = "u2"
  await denied("senderleft")
  h.teammate.removed = ""
  h.teammate.roles = "system_guest"
  await denied("guest")
  h.teammate.roles = "system_user"
  h.teammate.remote_id = "remote"
  await denied("remote")
  h.teammate.remote_id = ""
  h.teammate.beforeLookup = async () => {
    await h.policy(false)
    await h.policy(true)
  }
  await denied("rotated")
  assert.ok(h.requests.includes("/users/u2"))
})

test("a linked member of a different Moyai team cannot steer even with organization access", async t => {
  const h = await sharedThread(t, "outside")
  await h.policy(true)
  h.send(post("cross", "unrelated", { root_id: "root", user_id: "u2" }))
  assert.match(await h.ask("owner", "continue"), /answer 2/)
  assert.equal(h.starts.length, 2)
  assert.equal(h.requests.includes("/users/u2"), false)
})

test("Mattermost preferences require a link and accept only the steering flag", async t => {
  const h = await harness(t)
  const patch = (payload: Record<string, unknown>) => h.app.inject({
    method: "PATCH", url: "/api/integrations/mattermost/preferences", payload,
  })
  assert.equal((await patch({ allowOrganization: true })).statusCode, 409)
  await h.link()
  for (const body of [{}, { allowOrganization: "yes" }, { allowOrganization: true, allowChannelTools: true }]) {
    assert.equal((await patch(body)).statusCode, 400)
  }
  assert.equal((await h.app.inject("/api/integrations/mattermost")).json().allowOrganization, false)
})

test("!post-to is a command, not a prompt, when tools are disabled or the destination is missing", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  assert.match(await dm("!post-to"), /channel-id/)
  assert.match(await dm(`!post-to ${"x".repeat(26)} share the summary`), /Enable tools/)
  assert.match(await dm(`!start-thread ${"x".repeat(26)} start a session`), /Enable tools/)
  assert.match(await dm(`!start-thread ${"x".repeat(26)}/${"y".repeat(26)} invalid`), /channel-id/)
  assert.equal(h.starts.length, 0)
})

test("!bot runs only the linked user's enabled non-incognito bot through the shared identity", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  const installation = (await h.chat.currentInstallation())!
  const owner = (await h.chat.messages.profile(installation, "u1"))!
  const now = new Date().toISOString()
  const bot = await h.store.upsertBot(BotSchema.parse({
    id: "mine", ownerId: owner.account.userId, name: "Research", harnessId: "codex",
    modelId: "other-model", enabled: true, createdAt: now, updatedAt: now,
  }))
  await h.store.upsertBot({ ...bot, id: "private", incognito: true })
  await h.store.upsertBot({ ...bot, id: "theirs", ownerId: "other" })
  const menu = await dm("!bot")
  assert.match(menu, /`!bot mine` — Research/)
  assert.doesNotMatch(menu, /private|theirs/)
  await until(() => h.buttons.has("out2"), "bot picker")
  assert.match(await dm("!bot private"), /unavailable/)
  assert.match(await dm("!bot theirs"), /unavailable/)
  await h.click("out2", h.buttons.get("out2")![0].integration.context.token)
  assert.match(h.sent.at(-1)!.message, /Connected to bot/)
  assert.match(await dm("!harness claude-code"), /bot's settings/)
  assert.equal(h.starts.length, 0)
  await dm("do research")
  const session = await h.store.getSession(h.starts[0].sessionId)
  assert.equal(session?.botId, bot.id)
  assert.equal(session?.harnessId, bot.harnessId)
  assert.equal(session?.modelId, bot.modelId)
  await h.store.upsertBot({ ...bot, enabled: false })
  assert.match(await dm("keep going"), /unavailable/)
  assert.equal(h.starts.length, 1)
  assert.match(await dm("!new"), /new session/)
})

test("!bot in an existing DM only switches sessions on a valid, idle selection", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  await dm("original task")
  const original = (await h.store.getSession(h.starts[0].sessionId))!
  const now = new Date().toISOString()
  const bot = await h.store.upsertBot(BotSchema.parse({
    id: "mine", ownerId: original.userId, name: "Research", harnessId: "codex",
    modelId: "other-model", enabled: true, createdAt: now, updatedAt: now,
  }))
  const menu = async () => {
    assert.match(await dm("!bot"), /start a new session/)
    const post = `out${h.sent.length}`
    await until(() => h.buttons.has(post), "active session bot picker")
    const [button] = h.buttons.get(post)!
    assert.equal(button.name, bot.name)
    return () => h.click(post, button.integration.context.token)
  }
  const disabled = await menu()
  await h.store.upsertBot({ ...bot, enabled: false })
  await disabled()
  assert.match(h.sent.at(-1)!.message, /unavailable/)
  await h.store.upsertBot(bot)
  const busy = await menu()
  const unfinished = t.mock.method(h.store, "hasUnfinishedRun", async () => true)
  await busy()
  unfinished.mock.restore()
  assert.match(h.sent.at(-1)!.message, /current task/)
  await dm("still here")
  assert.equal(h.starts[1].sessionId, original.id)
  const select = await menu()
  await select()
  assert.match(h.sent.at(-1)!.message, /Connected to bot/)
  assert.equal(h.starts.length, 2)
  await dm("research task")
  const next = (await h.store.getSession(h.starts[2].sessionId))!
  assert.notEqual(next.id, original.id)
  assert.equal(next.botId, bot.id)
  assert.ok(await h.store.getSession(original.id))

  const stale = await menu()
  await dm("!new")
  await dm("another task")
  await stale()
  assert.match(h.sent.at(-1)!.message, /Session changed/)
  await dm("continue")
  assert.equal(h.starts[4].sessionId, h.starts[3].sessionId)
})

test("!bot without personal bots explicitly offers harness buttons instead", async t => {
  const h = await harness(t)
  await h.link()
  assert.match(await dmDriver(h)("!bot"), /No available personal bots.*\n.*!harness/)
  await until(() => h.buttons.has("out2"), "alternative harness picker")
  assert.ok(h.buttons.get("out2")!.some(button => button.name === "codex"))
  assert.equal(h.starts.length, 0)
})

test("agent tools only expose the caller's thread, recheck permissions and refuse a second send", async t => {
  const h = await harness(t)
  await h.link()
  h.send(post("root", "@moyai work"))
  await until(() => h.sent.length === 2, "thread started")
  const session = (await h.store.getSession(h.starts[0].sessionId))!
  const source = h.starts[0].message!.source
  const run = { id: "turn", initiatorSource: "mattermost" } as const
  assert.ok(h.surfaces.turnTools(session, run, source))
  assert.equal(h.surfaces.turnTools(session, { ...run, initiatorSource: "slack" }, source), undefined)
  assert.equal(h.surfaces.turnTools(session, run, { ...source, kind: "slack" }), undefined)
  const tools = h.chat.tools
  assert.equal(tools.forTurn(session, "turn", { ...source, ownerId: "x" }), undefined)
  const turn = tools.forTurn(session, "turn", { ...source, mattermostTarget: "c1" })!
  await assert.rejects(turn.history())
  const linkedSender = h.chat.messages.linkedSender.bind(h.chat.messages)
  let allowed = true
  h.chat.messages.linkedSender = async (...args) => {
    const owner = await linkedSender(...args)
    return owner && { ...owner, allowChannelTools: allowed }
  }
  h.history.root = post("root", "question")
  h.history.good = post("good", "the answer", { root_id: "root" })
  h.history.other = post("other", "secret answer", { root_id: "elsewhere" })
  h.history.wrong = post("wrong", "secret answer", { root_id: "root", channel_id: "wrong" })
  h.history.old = post("old", "secret answer", { root_id: "root", delete_at: 10 })
  assert.deepEqual((await turn.history("ANSWER")).map(x => x.id), ["good"])
  await assert.rejects(turn.history(undefined, "wrong", "root"))
  await turn.send("one explicit post")
  await assert.rejects(turn.send("duplicate"))
  allowed = false
  await assert.rejects(turn.history())
  assert.equal(h.sent.filter(p => p.message === "one explicit post").length, 1)
})

test("only an approved root receives a reply; an agent-created thread has its own session and no posting authority", async t => {
  const h = await harness(t)
  await h.link()
  await dmDriver(h)("open a DM session")
  const session = (await h.store.getSession(h.starts[0].sessionId))!
  const source = { ...h.starts[0].message!.source, mattermostTarget: "c1" }
  const linkedSender = h.chat.messages.linkedSender.bind(h.chat.messages)
  h.chat.messages.linkedSender = async (...args) => {
    const owner = await linkedSender(...args)
    return owner && { ...owner, allowTools: true }
  }
  const tools = h.chat.tools
  h.history.root = post("root", "original")
  h.history.other = post("other", "private", { channel_id: "wrong" })
  await assert.rejects(tools.forTurn(session, "reply", { ...source, mattermostRoot: "other" })!.send("no"))
  await tools.forTurn(session, "reply", { ...source, mattermostRoot: "root" })!.send("answer")
  assert.equal(h.sent.find(p => p.message === "answer")?.root_id, "root")

  const opening = tools.forTurn(session, "new-thread", { ...source, mattermostStart: "true" })!
  const result = await opening.send("!new")
  assert.ok("sessionStarted" in result && result.sessionStarted)
  await assert.rejects(opening.send("again"))
  await until(() => h.sent.some(p => p.root_id === result.id), "new session replies under the opening post")
  assert.notEqual(h.starts[1].sessionId, session.id)
  assert.match(h.starts[1].prompt, /from an agent starting a thread.*\n!new/)
  const child = (await h.store.getSession(h.starts[1].sessionId))!
  assert.equal(tools.forTurn(child, "child", h.starts[1].message!.source), undefined)
  h.send(post("follow", "next question", { root_id: result.id }))
  await until(() => h.starts.length === 3, "owner follows up without a mention")
  assert.equal(h.starts[2].sessionId, child.id)
})

test("native DM choices bind the post, sender and current menu, with only one selection", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  await dm("!model", "firstmenu")
  await until(() => h.buttons.has("out2"), "first menu")
  const first = h.buttons.get("out2")![0].integration
  assert.equal(first.url, "https://moyai.example.test/hooks/mattermost/actions")
  await dm("!model", "currentmenu")
  await until(() => h.buttons.has("out3"), "second menu")
  const [select] = h.buttons.get("out3")!
  assert.equal(select.type, "select")
  assert.deepEqual(select.options?.[1], { text: "other-model", value: "1" })
  const token = select.integration.context.token
  for (const args of [["out2", first.context.token], ["out2", token], ["out3", token, "u2"], ["out3", token, "u1", "c1"]]) {
    assert.match((await h.click(args[0], args[1], args[2], args[3], "1")).ephemeral_text, /no longer/)
  }
  for (const invalid of [undefined, "99", "-1", "other-model", "1\n!new"]) {
    assert.match((await h.click("out3", token, "u1", "dm", invalid)).ephemeral_text, /no longer/)
  }
  await h.click("out3", token, "u1", "dm", "1")
  assert.match((await h.click("out3", token, "u1", "dm", "0")).ephemeral_text, /no longer/)
  const [save] = h.buttons.get("out3")!
  assert.equal(save.type, "button")
  assert.equal(save.name, "Save: other-model")
  assert.equal(h.sent.length, 3)
  const confirm = save.integration.context.token
  assert.match((await h.click("out3", confirm, "u2")).ephemeral_text, /no longer/)
  await Promise.all([h.click("out3", confirm), h.click("out3", confirm)])
  assert.equal(h.sent.length, 4)
  assert.match(h.sent[3].message, /other-model/)
  assert.equal(h.sent[3].root_id, "currentmenu")
  assert.deepEqual(h.buttons.get("out3"), [])
  assert.equal(h.starts.length, 0)
})

test("DM model select offers more than nine models, limits large catalogs and prioritizes exact searches", async t => {
  const models = [...Array.from({ length: 110 }, (_, i) => `demo-${i}`), "demo"]
  const h = await harness(t, undefined, models)
  await h.link()
  const dm = dmDriver(h)
  assert.match(await dm("!model"), /Filter with `!model \?/)
  await until(() => h.buttons.has("out2"), "large model select")
  assert.match(h.edits.at(-1)!, /first 100.*!model \?/)
  const [select] = h.buttons.get("out2")!
  assert.equal(select.options?.length, 100)
  assert.equal(select.options[99].text, "demo-99")
  await h.click("out2", select.integration.context.token, "u1", "dm", "99")
  const save = h.buttons.get("out2")![0]
  assert.equal(save.name, "Save: demo-99")
  await dm("!model ?demo")
  await until(() => h.buttons.has("out3"), "filtered select")
  assert.equal(h.buttons.get("out3")![0].options?.[0].text, "demo")
  assert.match((await h.click("out2", save.integration.context.token)).ephemeral_text, /no longer/)
  assert.equal(h.starts.length, 0)
})

test("DM harness, effort and profile selectors require Save and keep a compatible session", async t => {
  const h = await harness(t)
  await h.link()
  const dm = dmDriver(h)
  await dm("!harness claude-code example-model")
  await dm("first task")
  await dm("!profile save work")
  for (const [command, expected, response] of [
    ["!harness", "codex", /in this session.*codex/],
    ["!effort", "high", /Reasoning effort: `high`/],
    ["!profile", "work", /in this session.*claude-code.*example-model/],
  ] as const) {
    await dm(command)
    const count = h.sent.length
    const post = `out${count}`
    await until(() => h.buttons.has(post), command)
    const [select] = h.buttons.get(post)!
    assert.equal(select.type, "select")
    const option = select.options?.find(o => o.text.startsWith(expected))
    assert.ok(option, expected)
    await h.click(post, select.integration.context.token, "u1", "dm", option.value)
    assert.equal(h.sent.length, count)
    const [save] = h.buttons.get(post)!
    assert.equal(save.name, `Save: ${expected}`)
    await h.click(post, save.integration.context.token)
    assert.equal(h.sent.length, count + 1)
    assert.match(h.sent.at(-1)!.message, response)
    assert.deepEqual(h.buttons.get(post), [])
  }
  await dm("second task")
  assert.equal(h.starts.length, 2)
  assert.equal(h.starts[0].sessionId, h.starts[1].sessionId)
  assert.equal((await h.store.getSession(h.starts[1].sessionId))?.harnessId, "claude-code")
})

for (const direct of [true, false]) test(`approval buttons in a private DM for a ${direct ? "DM" : "channel"} turn survive loss of in-memory owner state`, async t => {
  const h = await harness(t)
  await h.link()
  if (direct) await dmDriver(h)("work", "request")
  else h.send(post("request", "@moyai work"))
  await until(() => h.sent.length === 2, "first answer")
  const { sessionId, message } = h.starts[0]
  const session = (await h.store.getSession(sessionId))!
  const [first] = await h.store.listRuns(sessionId)
  const run = { ...first, id: randomUUID(), status: "waiting_approval" as const, finishedAt: null,
    writerEpoch: session.writerEpoch, sandboxId: session.sandboxId }
  await h.store.createRun(run)
  await h.store.updateSession(sessionId, { status: "waiting_approval" })
  const approval = await h.store.createApproval({
    id: randomUUID(), sessionId, runId: run.id, toolName: "exec", input: {}, summary: "private command",
    status: "pending", createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null,
  })
  h.sessions.decideApproval = async (id, approved, userId) => {
    assert.equal(id, approval.id)
    assert.equal(userId, session.userId)
    const result = await h.store.changeApproval(approval, session, {
      status: approved ? "approved" : "denied", decidedAt: new Date().toISOString(), decidedBy: userId, always: false,
    })
    assert.ok(result)
    return result
  }
  await h.chat.requestApproval(run.id, approval.id, message!.source)
  assert.equal(h.buttons.size, 1)
  const [[postId, actions]] = h.buttons
  assert.equal(h.sent.at(-1)!.channel_id, "dm")
  assert.equal(h.sent.at(-1)!.root_id, direct ? "request" : undefined)
  assert.match(h.sent.at(-1)!.message, /Review in Moyai/)
  assert.doesNotMatch(JSON.stringify(h.sent), /private command/)
  assert.deepEqual(actions.map(a => a.name), ["Approve once", "Deny"])
  const token = actions[direct ? 0 : 1].integration.context.token
  await h.click(postId, token, "u2")
  await h.click(postId, token, "u1", "c1")
  await h.click(postId, `bad${token}`)
  await h.click("wrong", token)
  assert.equal((await h.store.getApproval(approval.id))?.status, "pending")
  assert.equal((await h.click(postId, token)).ephemeral_text, direct ? "Approved once." : "Denied.")
  assert.deepEqual(h.buttons.get(postId), [])
  assert.match((await h.click(postId, actions[1].integration.context.token)).ephemeral_text, /no longer/)
  assert.equal((await h.store.getApproval(approval.id))?.status, direct ? "approved" : "denied")
  await h.store.appendEvent(session.id, run.id, "assistant_message", { text: "after approval" })
  await h.chat.recover()
  await until(() => h.sent.some(p => p.message === "after approval"), "recovered answer")
  const answer = h.sent.find(p => p.message === "after approval")!
  assert.equal(answer.channel_id, direct ? "dm" : "c1")
  assert.equal(answer.root_id, "request")
})

test("a connector wake requires matching DM consent, resumes only its thread and cannot replay post permissions", async t => {
  const h = await harness(t)
  await h.link()
  await dmDriver(h)("use the connector", "question")
  const session = (await h.store.getSession(h.starts[0].sessionId))!
  const [origin] = await h.store.listRuns(session.id)
  const { linkId, senderId, channel, replyRoot } = h.starts[0].message!.source
  const installation = (await h.chat.currentInstallation())!
  const box = new SecretBox(config.sessionSecret)
  const target = { installation, senderId, linkId, channel, replyRoot }
  const wake = { id: randomUUID(), sessionId: session.id, userId: session.userId, teamId: session.teamId,
    originRunId: origin.id, slack: false as const, mattermost: target, connectorId: "repo", prompt: "Resume", dueAt: null }
  assert.equal(await mattermostContinuation(h.store, box, session, wake), undefined)
  const key = `mattermost:sender:${installation}:${senderId}`
  await h.store.updateGatewayGrant(key, async raw => box.seal(key, { ...box.open<object>(key, raw), allowTools: true }))
  for (const change of [{ linkId: "old" }, { senderId: "someone" }, { channel: "other" }, { replyRoot: "other" }]) {
    assert.equal(await mattermostContinuation(h.store, box, session, { ...wake, mattermost: { ...target, ...change } }), undefined)
  }
  const continuation = await mattermostContinuation(h.store, box, session, wake)
  assert.ok(continuation)
  const source = { ...continuation.message.source, connectorId: wake.connectorId }
  assert.ok(!("mattermostTarget" in source))
  await h.chat.turnAccess(session, source)
  const run = { ...origin, id: randomUUID(), initiatorSource: "connector" as const }
  await h.store.createRun(run)
  await continuation.onQueued(h.store, run.id, 0)
  await h.store.appendEvent(session.id, run.id, "assistant_message", { text: "connector result" })
  await h.chat.recover()
  await until(() => h.sent.at(-1)?.message === "connector result", "connector answer")
  assert.equal(h.sent.at(-1)?.root_id, replyRoot)
  await h.chat.recover()
  assert.equal(h.sent.filter(p => p.message === "connector result").length, 1)
  await h.store.updateGatewayGrant(key, async () => null)
  await assert.rejects(h.chat.turnAccess(session, source))
  assert.equal(await mattermostContinuation(h.store, box, session, wake), undefined)
  assert.equal(await h.store.getGatewayGrant(watchKey(installation, run.id)), null)
})
