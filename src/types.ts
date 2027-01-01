import type { ToolName } from './permissions.js'

export interface Result {
  type: 'result'
  subtype: 'success' | 'error_max_turns' | 'error_incomplete'
  session_id: string
  is_error: boolean
  truncated?: boolean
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

export interface SessionInfo {
  sessionId: string
  title: string
  updatedAt: string
  model: string
}
