import type { TextStreamPart, ToolSet } from 'ai'
import type { TurnOptions } from './types.js'

export async function consumeStream(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  abortSignal: AbortSignal,
  onEvent: TurnOptions['onEvent'],
) {
  const pending = new Map<string, string>()
  try {
    abortSignal.throwIfAborted()
    for await (const part of stream) {
      abortSignal.throwIfAborted()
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
      abortSignal.throwIfAborted()
    }
    abortSignal.throwIfAborted()
  } finally {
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
