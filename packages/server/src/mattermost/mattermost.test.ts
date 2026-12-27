import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { createServer } from "node:http"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { RunSchema } from "@moyai/shared"
import Fastify from "fastify"
import type pg from "pg"
import { WebSocketServer, type WebSocket } from "ws"
import { AgentChatRegistry } from "../agentchat/registry.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerAgentChatRoutes } from "../routes/agentchat.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import type { WorkspaceSessions } from "../workspace/messages.js"
import { MattermostApiError } from "./client.js"
import { MattermostChat } from "./index.js"
import type { Post } from "./messages.js"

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

async function harness(t: TestContext, pool?: pg.Pool) {
  const store = new MemoryStore()
  const orchestrator = new SessionOrchestrator(config, store, createSandboxProvider(config),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const starts: Parameters<WorkspaceSessions["startTurn"]>[0][] = []
  const sessions: WorkspaceSessions = {
    createSession: orchestrator.createSession.bind(orchestrator),
    watchEvents: orchestrator.watchEvents.bind(orchestrator),
    async startTurn(params) {
      starts.push(params)
      const run = RunSchema.parse({
        ...params, id: randomUUID(), status: "completed", modelId: config.defaultModel, harnessId: "codex", writerEpoch: 1,
        startedAt: new Date().toISOString(),
      })
      await store.createRun(run)
      await params.onQueued?.(store, run.id, 0)
      await store.appendEvent(params.sessionId, run.id, "assistant_message", { text: `answer ${starts.length}` })
      return { run, deduplicated: false }
    },
  }
  const sent: { channel_id: string; root_id?: string; message: string }[] = []
  const edits: string[] = []
  const history: Record<string, Post> = {}
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost")
    const path = url.pathname.replace(/^\/chat\/api\/v4/, "")
    requests.push(path)
    res.setHeader("Content-Type", "application/json")
    if (req.headers.authorization !== "Bearer test-bot") return res.writeHead(401).end()
    const answer = (body: unknown) => res.end(JSON.stringify(body))
    if (path === "/users/me") return answer({ id: "bot", username: "moyai" })
    if (path === "/users/bot/channels") return answer([{ id: "c1", type: "O" }, { id: "dm", type: "D" }])
    if (path === "/channels/c1" || path === "/channels/dm") return answer({ id: path.split("/")[2], type: path.endsWith("dm") ? "D" : "O" })
    if (path.startsWith("/channels/") && path.endsWith("/posts") && url.searchParams.has("since")) return answer({ posts: history })
    if (path === "/channels/c1/members/u1") return answer({ channel_id: "c1", user_id: "u1" })
    if (path.startsWith("/posts/") && req.method === "GET") return answer(history[path.split("/")[2]])
    let body = ""
    for await (const chunk of req) body += chunk
    if (path === "/posts" && req.method === "POST") {
      sent.push(JSON.parse(body))
      if (sent.at(-1)?.message === "uncertain") return res.destroy()
      return answer({ id: `out${sent.length}` })
    }
    if (path.endsWith("/patch") && req.method === "PUT") {
      edits.push(JSON.parse(body).message)
      return answer({ id: path.split("/")[2] })
    }
    res.writeHead(404).end()
  })
  const sockets: WebSocket[] = []
  const wss = new WebSocketServer({ server, path: "/chat/api/v4/websocket" })
  wss.on("connection", (socket, req) => {
    if (req.headers.authorization !== "Bearer test-bot") return socket.close()
    sockets.push(socket)
    socket.send(JSON.stringify({ event: "posted", data: { post: post("early", "link", { channel_id: "dm" }) } }))
    socket.send(JSON.stringify({ event: "hello" }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const settings = { baseUrl: `http://127.0.0.1:${address.port}/chat`, botToken: "test-bot" }
  const chat = new MattermostChat(settings, store, config, sessions, {}, pool)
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
  surfaces.start()
  await until(() => requests.includes("/channels/dm/posts"), "initial history sync")
  const send = (value: unknown) => sockets.at(-1)!.send(JSON.stringify({ event: "posted", data: { post: value } }))
  const link = async () => {
    send(post("link1", "link", { channel_id: "dm" }))
    await until(() => sent.length === 1, "link instructions")
    assert.equal(sent[0].channel_id, "dm")
    assert.equal(sent[0].root_id, undefined)
    const code = /`(u1\.[0-9a-f]{32})`/.exec(sent[0].message)?.[1]
    assert.ok(code)
    const result = await app.inject({ method: "POST", url: "/api/integrations/mattermost/link", payload: { code, allowTools: false } })
    assert.equal(result.statusCode, 200, result.body)
  }
  return { chat, app, starts, sent, edits, history, sockets, send, link, requests, store, sessions, settings }
}

test("link and unlink via socket DMs without an inbound HTTP hook", async t => {
  const disabled = Fastify()
  registerAgentChatRoutes(disabled, config, new AgentChatRegistry())
  assert.equal((await disabled.inject("/api/integrations/mattermost")).statusCode, 404)
  await disabled.close()
  const { app, link, send, sent } = await harness(t)
  assert.equal((await app.inject({ method: "POST", url: "/hooks/mattermost/messages" })).statusCode, 404)
  await link()
  assert.deepEqual((await app.inject("/api/integrations/mattermost")).json(), { available: true, linked: true })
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
  assert.equal(sent.at(-1)?.root_id, undefined)
  assert.equal(sent.at(-1)?.channel_id, "dm")
})

test("a channel-only event catches up in order; attachments and bare mentions only get hints", async t => {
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
  const follower = new MattermostChat(settings, store, config, sessions, {}, pool)
  t.after(() => follower.close())
  follower.start()
  await until(() => releases.length > 0, "follower released connection")
  assert.deepEqual(releases, [false])
  assert.equal(sockets.length, 1)
  assert.equal(await follower.currentInstallation(), await chat.currentInstallation())
  connections[0].emit("error", new Error("lost"))
  await until(() => sockets[0].readyState === sockets[0].CLOSED && releases.length === 2, "lease loss")
  assert.deepEqual(releases, [false, true])
})
