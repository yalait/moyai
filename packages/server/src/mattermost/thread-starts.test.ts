import assert from "node:assert/strict"
import { test } from "node:test"
import type { Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { MattermostThreadStarts, type MattermostThreadStart } from "./thread-starts.js"

function setup(options: { valid?: boolean; postFails?: boolean; wrongAuthor?: boolean; now?: number } = {}) {
  let clock = options.now ?? 10_000
  const grants = new Map<string, string>()
  const store = {
    getGatewayGrant: async (key: string) => grants.get(key) ?? null,
    listGatewayGrants: async (prefix: string) => [...grants].filter(([key]) => key.startsWith(prefix)).map(([key, encrypted]) => ({ key, encrypted })),
    updateGatewayGrant: async (key: string, update: (value: string | null, tx: Store) => Promise<string | null>) => {
      const next = await update(grants.get(key) ?? null, store as unknown as Store)
      if (next === null) grants.delete(key)
      else grants.set(key, next)
    },
  } as unknown as Store
  const checks: MattermostThreadStart[] = []
  const started: MattermostThreadStart[] = []
  const threads = new MattermostThreadStarts(store, new SecretBox("test-secret-that-is-long-enough-for-encryption"), {
    post: async id => {
      if (options.postFails) throw new Error("temporary")
      return { id, channel_id: "channel-1", user_id: options.wrongAuthor ? "other-bot" : "bot-1", root_id: "", delete_at: 0, message: "Please review this." } as never
    },
  }, {
    revalidate: async record => { checks.push(record); return options.valid !== false },
    start: async record => { started.push(record); return true },
  }, new AbortController().signal, () => clock)
  return { threads, grants, checks, started, setNow: (value: number) => { clock = value } }
}

const request = {
  key: "attempt-1", installation: "team-1", botId: "bot-1", senderId: "sender-1", sessionId: "session-1", linkId: "link-1", text: "Please review this.",
  origin: { channelId: "origin-channel", rootId: "origin-root" }, channelId: "channel-1", messageId: "root-1",
}

test("stores only confirmed receipts and recovers the same root once", async () => {
  const { threads, grants, checks, started } = setup()
  assert.equal(await threads.remember(request), true)
  assert.equal(await threads.remember(request), false)
  const row = [...grants.values()][0]!
  assert.doesNotMatch(row, /Please review this/)
  assert.equal(await threads.recoverPending(request.installation), 1)
  assert.equal(checks[0]?.senderId, request.senderId)
  assert.equal(checks[0]?.linkId, request.linkId)
  assert.equal(checks[0]?.sessionId, request.sessionId)
  assert.deepEqual(checks[0]?.origin, request.origin)
  assert.equal(started[0]?.messageId, "root-1")
  assert.equal(grants.size, 0)
  assert.equal(await threads.recoverPending(request.installation), 0)
})

test("keeps a confirmed receipt pending after a transient post lookup failure", async () => {
  const { threads, grants } = setup({ postFails: true })
  await threads.remember(request)
  assert.equal(await threads.recoverPending(request.installation), 0)
  assert.equal(grants.size, 1)
})

test("skips stale owner/session requests and roots authored by another bot", async () => {
  const stale = setup({ valid: false })
  await stale.threads.remember(request)
  assert.equal(await stale.threads.recoverPending(request.installation), 0)
  assert.equal(stale.grants.size, 0)
  const changed = setup({ wrongAuthor: true })
  await changed.threads.remember(request)
  assert.equal(await changed.threads.recoverPending(request.installation), 0)
  assert.equal(changed.started.length, 0)
  assert.equal(changed.grants.size, 0)
})

test("expires pending receipts after 24 hours", async () => {
  const { threads, grants, setNow } = setup()
  await threads.remember(request)
  setNow(24 * 60 * 60 * 1000 + 10_001)
  assert.equal(await threads.recoverPending(request.installation), 0)
  assert.equal(grants.size, 0)
})
