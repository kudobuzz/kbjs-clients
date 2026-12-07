import type { SourceMapConsumer as Consumer } from 'source-map-js'

interface Frame {
  fn?: string
  file: string
  line: number
  column: number
}

// Chrome and Node: "    at fn (file:1:2)" or "    at file:1:2"
const V8_FRAME = /^\s*at (?:(.+?) \()?(?:async )?(.+?):(\d+):(\d+)\)?\s*$/
// Firefox and Safari: "fn@file:1:2"
const GECKO_FRAME = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/

function parseFrame(line: string): Frame | undefined {
  const match = line.match(V8_FRAME) || line.match(GECKO_FRAME)
  if (!match) return undefined
  return { fn: match[1] || undefined, file: match[2], line: Number(match[3]), column: Number(match[4]) }
}

const formatFrame = ({ fn, file, line, column }: Frame) =>
  fn ? `    at ${fn} (${file}:${line}:${column})` : `    at ${file}:${line}:${column}`

// webpack://_N_E/./src/app/page.tsx → src/app/page.tsx
const tidySource = (source: string) => source.replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '')

export interface StackRewriter {
  /**
   * The stack in Chrome's format, which Error Reporting reads, with each
   * frame in a Next.js bundle pointed at the source it came from
   */
  rewrite(header: string, stack: string): string
}

/**
 * Rewrites browser stack traces using the source maps in a Next.js build
 * directory: a frame in /_next/static/chunks/a.js is looked up in
 * <distDir>/static/chunks/a.js.map. Frames without a map are kept as they are.
 * @param distDir the build directory, e.g. /app/.next
 */
export function createStackRewriter(distDir: string | undefined, maxMaps = 50): StackRewriter {
  const consumers = new Map<string, Consumer | null>()

  const consumerFor = (file: string): Consumer | null => {
    if (!distDir) return null
    let pathname: string
    try {
      pathname = new URL(file, 'http://localhost').pathname
    } catch {
      return null
    }
    const marker = pathname.indexOf('/_next/')
    if (marker < 0 || !pathname.endsWith('.js')) return null
    const relative = decodeURIComponent(pathname.slice(marker + '/_next/'.length))

    // Loaded on first use, so importing this module needs neither, e.g. in the edge runtime
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path') as typeof import('path')
    const root = path.resolve(distDir)
    const mapFile = path.resolve(root, `${relative}.map`)
    if (!mapFile.startsWith(root + path.sep)) return null

    if (consumers.has(mapFile)) {
      const cached = consumers.get(mapFile) as Consumer | null
      // Most recently used last, so the oldest is evicted first
      consumers.delete(mapFile)
      consumers.set(mapFile, cached)
      return cached
    }

    let consumer: Consumer | null = null
    try {
      const fs = require('fs') as typeof import('fs')
      const { SourceMapConsumer } = require('source-map-js') as typeof import('source-map-js')
      consumer = new SourceMapConsumer(JSON.parse(fs.readFileSync(mapFile, 'utf8')))
    } catch {
      consumer = null
    }
    if (consumers.size >= maxMaps) consumers.delete(consumers.keys().next().value as string)
    consumers.set(mapFile, consumer)
    return consumer
  }

  // The original position of a frame, with the identifier at it
  const mapFrame = (frame: Frame): { frame: Frame; name?: string } => {
    const consumer = consumerFor(frame.file)
    if (!consumer) return { frame }
    const original = consumer.originalPositionFor({ line: frame.line, column: frame.column - 1 })
    if (!original.source || original.line == null) return { frame }
    return {
      frame: { fn: frame.fn, file: tidySource(original.source), line: original.line, column: (original.column ?? 0) + 1 },
      name: original.name || undefined
    }
  }

  return {
    rewrite(header, stack) {
      const lines = stack.split('\n')
      const frames = lines.map(parseFrame).filter((frame): frame is Frame => frame !== undefined)
      if (frames.length === 0) return stack
      const mapped = frames.map(mapFrame)
      // A map names the identifier at a position, not the function it is in.
      // Each frame but the last is called from the next one, whose position
      // is the call, so the name there is this frame's function
      const named = mapped.map(({ frame }, index) => {
        const callSite = mapped[index + 1]
        return callSite && callSite.name ? { ...frame, fn: callSite.name } : frame
      })
      return [header, ...named.map(formatFrame)].join('\n')
    }
  }
}
