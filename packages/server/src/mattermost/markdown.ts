function tableDivider(line: string) {
  return line.includes("|") && line.trim().replace(/^\||\|$/g, "").split("|")
    .every(cell => /^:?-{3,}:?$/.test(cell.trim()))
}

/** Mattermost renders Markdown natively. Leave short replies untouched and keep
 * a margin below the usual 16,383-character server limit for longer ones. */
export function splitMarkdown(text: string, limit = 15_000): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError("Invalid message limit")
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  const lines = text.split(/(?<=\n)/)
  let current = ""
  let fence: { open: string; close: string } | undefined
  let header = ""

  function flush() {
    if (current.trim()) chunks.push(current + (fence?.close ?? ""))
    current = fence?.open ?? ""
  }

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line)
    const ending = fence && marker && marker[1][0] === fence.close[1]
      && marker[1].length >= fence.close.length - 1 && !marker[2].trim()
    if (ending && current.length + line.length <= limit) {
      current += line
      fence = undefined
      continue
    }
    if (marker && !fence) {
      header = ""
      const close = `\n${marker[1]}`
      // Don't let a pathological fence consume the entire budget on every page.
      if (line.length + close.length <= limit * 0.75) {
        if (current.length + line.length + close.length > limit) flush()
        fence = { open: line, close }
        current += line
        continue
      }
    }

    let continuation = ""
    if (!fence) {
      if (!line.includes("|")) header = ""
      else if (!header && tableDivider(lines[i + 1] ?? "")) {
        // Keep the header and alignment row together, even near a page boundary.
        line += lines[++i]
        header = line
      } else if (header && header.length + line.length <= limit) continuation = header
    }

    const max = limit - (fence?.close.length ?? 0)
    if (current && current.length + line.length > max && line.length <= max - (fence?.open.length ?? 0)) {
      flush()
      current += continuation
    }
    while (line.length) {
      let end = Math.min(line.length, max - current.length)
      if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1]) && /[\uDC00-\uDFFF]/.test(line[end])) end--
      if (end < line.length && !fence) {
        const space = line.lastIndexOf(" ", end - 1)
        if (space > end * 0.6) end = space + 1
      }
      current += line.slice(0, end)
      line = line.slice(end)
      if (line) flush()
    }
    if (ending) fence = undefined
  }
  if (current.trim()) chunks.push(current)
  return chunks.length ? chunks : [text.slice(0, limit)]
}
