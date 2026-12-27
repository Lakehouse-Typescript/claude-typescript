import type { TextStreamPart, ToolSet } from 'ai'
import type { ToolName } from './permissions.js'

export interface Result {
  type: 'result'
  subtype: 'success' | 'error_max_turns' | 'error_incomplete'
  session_id: string
  is_error: boolean
  result: string
  structured_output?: unknown
  model: string
  num_turns: number
  duration_ms: number
  usage: { input_tokens: number; output_tokens: number }
  permission_denials: ToolName[]
}
export type QueryEvent =
  | { type: 'system'; subtype: 'init'; session_id: string; cwd: string; model: string; tools: string[] }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; name: string; content: string; is_error: boolean }
  | Result
export type TurnOptions = { signal?: AbortSignal; timeoutMs?: number; onEvent?: (event: QueryEvent) => void }

export async function consumeStream(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  abortSignal: AbortSignal,
  onEvent: TurnOptions['onEvent'],
) {
  const pending = new Map<string, string>()
  try {
    for await (const part of stream) {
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
          throw abortSignal.reason ?? new Error('Interrupted')
      }
    }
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
