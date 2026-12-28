import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { MattermostApiError, MattermostClient } from "./client.js"
import { postProgress } from "./progress.js"

function setup(t: TestContext, started = true) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] })
  const client = new MattermostClient({ baseUrl: "https://chat.example", botToken: "test" })
  const react = t.mock.method(client, "react", async () => {})
  const unreact = t.mock.method(client, "unreact", async () => {})
  const send = t.mock.method(client, "send", async () => ({ id: "status" }))
  const edit = t.mock.method(client, "edit", async () => {})
  const remove = t.mock.method(client, "removePost", async (_id: string, _signal: AbortSignal) => {})
  const controller = new AbortController()
  const progress = postProgress(client, "prompt", "bot", controller.signal, {
    surface: "mattermost", installation: "workspace", conversation: "dm", direct: true, replyRoot: "root",
  })
  if (started) {
    progress.start()
    t.mock.timers.tick(7000)
    assert.equal(send.mock.calls[0].arguments[1], "root")
  }
  return { client, progress, remove, edit, controller, send, react, unreact }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

test("preparation and execution share one delayed reply and only publish fixed workspace labels", async t => {
  const { progress, send, edit, remove } = setup(t, false)
  const advance = async (ms = 1500) => { t.mock.timers.tick(ms); await flush() }
  progress.start("queued")
  await advance(6999)
  assert.equal(send.mock.callCount(), 0)
  await advance(1)
  assert.equal(send.mock.calls[0].arguments[2], "Waiting in the queue…")
  progress.update("starting")
  await advance()
  progress.start()
  await advance()
  progress.update("running", "Workspace ready…")
  await advance()
  progress.update("tool", "Reading files…")
  progress.update("tool", "Reading files…")
  await advance()
  progress.update("tool", "Searching codebase…")
  await advance()
  progress.update("tool", "Editing files…")
  await advance()
  progress.update("tool", "Running command…")
  await advance()
  progress.update("tool", "secret arguments")
  await advance()
  progress.update("running", "is waiting for you to open Moyai…")
  await advance()
  progress.update("running", "is continuing the task…")
  await advance()
  progress.update("running", "Private project name")
  await advance()
  progress.update("running", "Writing response…")
  await advance()
  assert.equal(await progress.replace("answer"), "status")
  await progress.finish()
  assert.deepEqual(edit.mock.calls.map(call => call.arguments[1]), [
    "Opening the workspace…", "Working…", "Workspace ready…", "Reading files…", "Searching codebase…",
    "Editing files…", "Running command…", "Using tools…", "Waiting for sign-in in Moyai…",
    "Continuing the task…", "Working…", "Writing response…", "answer",
  ])
  assert.equal(send.mock.callCount(), 1)
  assert.equal(remove.mock.callCount(), 0)
})

test("fast or cancelled preparation leaves no reactions, posts or trailing timers", async t => {
  const { progress, send, react, edit } = setup(t, false)
  progress.start("queued")
  progress.update("starting")
  progress.start()
  await progress.finish()
  t.mock.timers.tick(70_000)
  assert.equal(send.mock.callCount() + react.mock.callCount() + edit.mock.callCount(), 0)
})

test("concurrent prompts in a channel thread never overwrite or clear each other's replies", async t => {
  const { client, send, edit, remove, unreact } = setup(t, false)
  const ref = { surface: "mattermost", installation: "workspace", conversation: "channel", direct: false, thread: "root" } as const
  const controller = new AbortController()
  const first = postProgress(client, "p1", "bot", controller.signal, ref)
  const second = postProgress(client, "p2", "bot", new AbortController().signal, ref)
  send.mock.mockImplementation(async (_channel, _root, message) => ({
    id: message === "Waiting in the queue…" ? "first" : "second",
  }))
  first.start("queued")
  second.start()
  t.mock.timers.tick(7000)
  await flush()
  controller.abort()
  await flush()
  assert.deepEqual(remove.mock.calls.map(call => call.arguments[0]), ["first"])
  assert.equal(await second.replace("That request was stopped."), "second")
  await Promise.all([first.finish(), second.finish()])
  assert.deepEqual(send.mock.calls.map(call => call.arguments.slice(0, 2)), [["channel", "root"], ["channel", "root"]])
  assert.deepEqual(edit.mock.calls.map(call => call.arguments.slice(0, 2)), [["second", "That request was stopped."]])
  assert.deepEqual(unreact.mock.calls.map(call => call.arguments[0]), ["p1", "p2"])
  assert.equal(remove.mock.callCount(), 1)
})

test("a failed progress edit does not block the failure notice or leave a stale placeholder", async t => {
  const { progress, edit, send, remove } = setup(t)
  await flush()
  edit.mock.mockImplementationOnce(async () => { throw new MattermostApiError(503, "edit") })
  progress.update("tool", "Reading files…")
  t.mock.timers.tick(1500)
  await flush()
  assert.equal(await progress.replace("Moyai hit an error on that request."), "status")
  await progress.finish()
  assert.equal(send.mock.callCount(), 1)
  assert.deepEqual(edit.mock.calls.map(call => call.arguments[1]), ["Reading files…", "Moyai hit an error on that request."])
  assert.equal(remove.mock.callCount(), 0)
})

test("shutdown clears an unfinished status even if its create was in flight", async t => {
  const { progress, controller, remove } = setup(t)
  controller.abort()
  await progress.finish()
  assert.equal(remove.mock.calls[0].arguments[0], "status")
  assert.equal(remove.mock.calls[0].arguments[1].aborted, false)
})

test("an uncertain final edit never deletes the possible answer or falls back to another message", async t => {
  const { progress, edit, remove } = setup(t)
  edit.mock.mockImplementationOnce(async () => { throw new MattermostApiError(0, "edit") })
  await assert.rejects(progress.replace("answer"), MattermostApiError)
  await progress.finish()
  assert.equal(remove.mock.callCount(), 0)
})

test("a rate-limited edit reuses the status; a missing status allows normal reply delivery", async t => {
  const { progress, edit, remove } = setup(t)
  edit.mock.mockImplementationOnce(async () => { throw new MattermostApiError(429, "edit") })
  await assert.rejects(progress.replace("answer"), MattermostApiError)
  edit.mock.mockImplementationOnce(async () => { throw new MattermostApiError(404, "edit") })
  assert.equal(await progress.replace("answer"), undefined)
  await progress.finish()
  assert.deepEqual(edit.mock.calls.map(call => call.arguments[0]), ["status", "status"])
  assert.equal(remove.mock.callCount(), 0)
})
