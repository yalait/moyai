import assert from "node:assert/strict"
import test from "node:test"
import { parsePosted, toAgentChatMessage } from "./messages.js"

const bot = { id: "bot", username: "moyai", installation: "site" }
const post = { id: "p1", user_id: "u", channel_id: "c", create_at: 123, message: "@Moyai привет" }

test("posted accepts JSON or objects and selects the narrowest REST fallback", () => {
  for (const value of [post, JSON.stringify(post)]) {
    const event = parsePosted({ event: "posted", data: { post: value } })
    assert.ok(event.kind === "post")
    assert.deepEqual(event.post, post)
  }
  for (const data of [{ post: { id: "p1" } }, { post_id: "p1" }]) {
    const event = parsePosted({ event: "posted", data })
    assert.ok(event.kind === "lookup" && event.postId === "p1")
  }
  assert.deepEqual(parsePosted({ event: "posted", broadcast: { channel_id: "c" } }), { kind: "sync", channelId: "c" })
  for (const raw of [null, { event: "post_edited", data: { post } }, { event: "posted", data: { post: "{" } },
    { event: "posted", data: { post }, broadcast: { channel_id: "other" } },
    { event: "posted", data: { post, post_id: "other" } }]) assert.equal(parsePosted(raw).kind, "ignore")
})

test("only D is private, only a whole mention starts a channel thread", () => {
  const message = toAgentChatMessage(post, "G", bot)!
  assert.equal(message.text, "привет")
  assert.equal(message.intent, "mention")
  assert.equal(message.ref.thread, "p1")
  assert.equal(message.ref.direct, false)
  const follow = { ...post, id: "p2", root_id: post.id, message: "дальше" }
  assert.equal(toAgentChatMessage(follow, "P", bot)?.intent, "reply")
  assert.equal(toAgentChatMessage(follow, "D", bot)?.ref.thread, undefined)
  assert.equal(toAgentChatMessage(follow, "D", bot)?.intent, "dm")
  for (const message of ["", "x@moyai.io", "@moyai-team", "@moyai2", "@moyai.dev", "hello"]) {
    assert.equal(toAgentChatMessage({ ...post, message }, "O", bot), undefined)
  }
  for (const extra of [{ user_id: bot.id }, { delete_at: 1 }, { type: "system_join_channel" }]) {
    assert.equal(toAgentChatMessage({ ...post, ...extra }, "D", bot), undefined)
  }
})
