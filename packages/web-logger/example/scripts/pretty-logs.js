// Prints the server's JSON log lines as short summaries, and anything else as it is.
// Use `npm run start:raw` to see the lines exactly as Cloud Logging would get them.
const readline = require('readline')

const color = (code, text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text)
const SEVERITY = { DEBUG: '90', INFO: '36', WARNING: '33', ERROR: '31' }

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let entry
  try {
    entry = JSON.parse(line)
  } catch {
    console.log(line)
    return
  }
  if (!entry || !entry.severity) {
    console.log(line)
    return
  }

  const out = [`${color(SEVERITY[entry.severity] || '0', entry.severity.padEnd(7))} ${color('90', entry.source)} ${entry.message}`]
  const field = (name, value) => value !== undefined && out.push(`    ${color('90', name.padEnd(13))} ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  field('url', entry.url || (entry.request && entry.request.url))
  field('data', entry.data)
  field('repeats', entry.repeats)
  field('trace', entry['logging.googleapis.com/trace'] || entry.trace)
  field('requestId', entry.requestId)
  field('digest', entry.error && entry.error.digest)
  if (entry.serviceContext) field('errorReport', entry['@type'] ? 'event without a stack (@type)' : 'with stack_trace')
  if (entry.stack_trace) {
    const frames = entry.stack_trace.split('\n')
    out.push(`    ${color('90', 'stack')}`)
    frames.slice(0, 6).forEach((frame) => out.push(`      ${frame.trim()}`))
    if (frames.length > 6) out.push(color('90', `      … ${frames.length - 6} more`))
  }
  if (entry.breadcrumbs) {
    out.push(`    ${color('90', 'breadcrumbs')}`)
    entry.breadcrumbs.slice(-8).forEach((crumb) => out.push(`      ${crumb.category}: ${crumb.message}`))
  }
  console.log(out.join('\n'))
})
