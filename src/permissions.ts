export const toolNames = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'] as const
export type ToolName = (typeof toolNames)[number]
export const modes = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk'] as const
export type PermissionMode = (typeof modes)[number]
export type Approval =
  { tool: 'Write' | 'Edit'; path: string; diff: string } | { tool: 'Bash'; command: string }
export type Permissions = {
  permissionMode?: PermissionMode
  tools?: readonly ToolName[]
  allowedTools?: readonly ToolName[]
  disallowedTools?: readonly ToolName[]
  approve?: (request: Approval, signal: AbortSignal) => Promise<boolean> | boolean
}
