export const maxOutput = 48_000

export function clip(text: string, suffix = '\n[output truncated]') {
  if (text.length <= maxOutput) return text
  return text.slice(0, maxOutput - suffix.length).replace(/[\ud800-\udbff]$/, '') + suffix
}
