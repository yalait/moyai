import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { MattermostApiError, MattermostClient } from "./client.js"
import { postProgress } from "./progress.js"

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  const client = new MattermostClient({ baseUrl: "https://chat.example", botToken: "test" })
  t.mock.method(client, "react", async () => {})
  t.mock.method(client, "unreact", async () => {})
  const send = t.mock.method(client, "send", async () => ({ id: "status" }))
  const edit = t.mock.method(client, "edit", async () => {})
  const remove = t.mock.method(client, "removePost", async (_id: string, _signal: AbortSignal) => {})
  const controller = new AbortController()
  const progress = postProgress(client, "prompt", "bot", controller.signal, {
    surface: "mattermost", installation: "workspace", conversation: "dm", direct: true, replyRoot: "root",
  })
  progress.start()
  t.mock.timers.tick(7000)
  assert.equal(send.mock.calls[0].arguments[1], "root")
  return { progress, remove, edit, controller }
}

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
