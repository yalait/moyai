import assert from "node:assert/strict"
import { test } from "node:test"
import { splitMarkdown } from "./markdown.js"

test("keeps short Markdown unchanged", () => {
  const source = "# Title\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n"
  assert.deepEqual(splitMarkdown(source), [source])
})

test("splits prose at line boundaries and respects the UTF-16 limit", () => {
  const source = "First paragraph.\n\nSecond paragraph.\nThird line."
  const parts = splitMarkdown(source, 22)
  assert.ok(parts.length > 1)
  assert.ok(parts.every((part) => part.length <= 22))
  assert.equal(parts.join(""), source)
})

test("repeats a Markdown table header when rows span chunks", () => {
  const source = "| Name | Value |\n| --- | --- |\n| alpha | 123456 |\n| bravo | 123456 |\n"
  const parts = splitMarkdown(source, 58)
  assert.equal(parts.length, 2)
  assert.ok(parts[1].startsWith("| Name | Value |\n| --- | --- |\n"))
  assert.ok(parts.every((part) => part.length <= 58))
})

test("closes and reopens fenced code blocks across chunks", () => {
  const source = "```typescript\nconst first = 123456789;\nconst second = 123456789;\n```"
  const parts = splitMarkdown(source, 32)
  assert.ok(parts.length > 1)
  assert.ok(parts.every((part) => part.length <= 32))
  assert.ok(parts[0].endsWith("\n```"))
  assert.ok(parts.slice(1).every(part => part.startsWith("```typescript\n")))
})

test("does not split surrogate pairs and safely splits giant lines", () => {
  const source = "x".repeat(8) + "\uD83D\uDE00" + "y".repeat(24)
  const parts = splitMarkdown(source, 9)
  assert.ok(parts.every((part) => part.length <= 9))
  assert.equal(parts.join(""), source)
  assert.ok(parts.every((part) => !/[\uD800-\uDBFF]$/.test(part)))
})

test("handles tiny limits and unclosed fences without hanging", () => {
  const parts = splitMarkdown("```js\n" + "x".repeat(40), 2)
  assert.ok(parts.length > 1)
  assert.ok(parts.every((part) => part.length <= 2))
})

test("a fenced example of a table never gains repeated Markdown rows", () => {
  const source = "```md\n| Name | Value |\n| --- | --- |\n" + "| key | value |\n".repeat(20) + "```"
  const parts = splitMarkdown(source, 70)
  assert.equal(parts.join("").match(/Name/g)?.length, 1)
  assert.ok(parts.every(part => part.startsWith("```md\n") && part.endsWith("```") && part.length <= 70))
})

test("a table beginning close to the post limit moves its divider with its header", () => {
  const header = "Name | Price\n--- | ---:\n"
  const parts = splitMarkdown("a".repeat(35) + "\n" + header + "one | 12\n", 50)
  assert.ok(parts[1].startsWith(header))
})
