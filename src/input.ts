const maxInput = 2_000_000

export async function readTextInput(source: AsyncIterable<string>) {
  let text = ''
  for await (const chunk of source) {
    text += chunk
    if (text.length > maxInput) throw new Error('Standard input exceeds 2 million characters')
  }
  return text.trimEnd()
}

function userPrompt(line: string, number: number): string {
  let record
  try {
    record = JSON.parse(line)
  } catch {
    throw new Error(`Invalid JSON on input line ${number}`)
  }
  const message = record?.message
  if (
    record?.type !== 'user' ||
    (message?.role !== undefined && message.role !== 'user') ||
    typeof message?.content !== 'string' ||
    !message.content.trim()
  )
    throw new Error(`Expected a user record with nonempty string message.content on input line ${number}`)
  return message.content
}

// Bound the pending record even when a producer never sends a newline.
export async function* readUserPrompts(source: AsyncIterable<string>) {
  let pending = ''
  let number = 1
  for await (const chunk of source) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start)
      pending += chunk.slice(start, end < 0 ? chunk.length : end)
      if (pending.length > maxInput)
        throw new Error(`User record on line ${number} exceeds 2 million characters`)
      if (end < 0) break
      if (pending.trim()) yield userPrompt(pending, number)
      number++
      pending = ''
      start = end + 1
    }
  }
  if (pending.trim()) yield userPrompt(pending, number)
}
