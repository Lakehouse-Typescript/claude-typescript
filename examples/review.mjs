import { query } from 'claude-typescript'

const result = await query(process.argv[2] || 'Explain the entry point and list the files you read.', {
  permissionMode: 'plan',
  persist: false,
  maxTurns: 8,
  onEvent(event) {
    if (event.type === 'tool_use') console.error(event.name, event.input)
  },
})
console.log(result.result)
if (result.is_error) process.exitCode = 1
