import type { TextStreamPart, ToolSet } from 'ai'
import type { TurnOptions } from './types.js'

export async function consumeStream(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  abortSignal: AbortSignal,
  onEvent: TurnOptions['onEvent'],
) {
  abortSignal.throwIfAborted()
  const iterator = stream[Symbol.asyncIterator]()
  const pending = new Map<string, string>()
  let rejectRead: ((reason: unknown) => void) | undefined
  const abort = () => rejectRead?.(abortSignal.reason)
  abortSignal.addEventListener('abort', abort, { once: true })
  let done = false
  try {
    for (;;) {
      abortSignal.throwIfAborted()
      const next = await new Promise<IteratorResult<TextStreamPart<ToolSet>>>((resolve, reject) => {
        rejectRead = reject
        iterator.next().then(resolve, reject)
      })
      rejectRead = undefined
      abortSignal.throwIfAborted()
      if (next.done) {
        done = true
        break
      }
      const part = next.value
      switch (part.type) {
        case 'text-delta':
          onEvent?.({ type: 'text', text: part.text })
          break
        case 'tool-call':
          onEvent?.({ type: 'tool_use', id: part.toolCallId, name: part.toolName, input: part.input })
          pending.set(part.toolCallId, part.toolName)
          break
        case 'tool-result':
          if (part.preliminary) break
          pending.delete(part.toolCallId)
          onEvent?.({
            type: 'tool_result',
            id: part.toolCallId,
            name: part.toolName,
            content: String(part.output),
            is_error: false,
          })
          break
        case 'tool-error':
          pending.delete(part.toolCallId)
          onEvent?.({
            type: 'tool_result',
            id: part.toolCallId,
            name: part.toolName,
            content: part.error instanceof Error ? part.error.message : String(part.error),
            is_error: true,
          })
          break
        case 'error':
          throw part.error
        case 'abort':
          throw new Error('Interrupted')
      }
    }
  } finally {
    abortSignal.removeEventListener('abort', abort)
    // A pending next() can prevent an async generator's return() from settling.
    if (!done) void iterator.return?.().catch(() => undefined)
    for (const [id, name] of pending) {
      onEvent?.({
        type: 'tool_result',
        id,
        name,
        content: 'The turn ended before the tool reported a result.',
        is_error: true,
      })
    }
  }
}
