export function decideWake(result) {
  if (!result.ok) return { wake: false, reason: 'command failed' }
  const lines = result.stdout.split(/\r?\n/).filter(line => line.trim() !== '')
  if (lines.length === 0) return { wake: false, reason: 'empty output' }
  if (gateSaysNo(lines[lines.length - 1])) return { wake: false, reason: 'wakeAgent is false' }
  return { wake: true, reason: 'output present' }
}

function gateSaysNo(line) {
  let value
  try {
    value = JSON.parse(line.trim())
  } catch {
    return false
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) && value.wakeAgent === false
}
