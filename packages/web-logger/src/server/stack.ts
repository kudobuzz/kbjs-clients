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

interface Mapped {
  frame: Frame
  name?: string
}

interface Raw {
  raw: string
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
  rewrite(header: string, stack: string): Promise<string>
}

export interface StackRewriterOptions {
  /** Most source maps kept parsed in memory; Next.js chunk maps can be several MB each. Default: 20 */
  maxMaps?: number
  /** Most frames of one stack looked up; the rest are kept as they are. Default: 30 */
  maxFrames?: number
  /**
   * Most maps read from disk a minute. Past it, frames whose map isn't
   * already loaded are kept as they are, so stacks naming many different
   * files can't keep the server parsing maps. Default: 30
   */
  loadsPerMinute?: number
  now?: () => number
}

/**
 * Rewrites browser stack traces using the source maps in a Next.js build
 * directory: a frame in /_next/static/chunks/a.js is looked up in
 * <distDir>/static/chunks/a.js.map. Frames without a map are kept as they are.
 * @param distDir the build directory, e.g. /app/.next
 */
export function createStackRewriter(distDir: string | undefined, options: StackRewriterOptions = {}): StackRewriter {
  const maxMaps = options.maxMaps ?? 20
  const maxFrames = options.maxFrames ?? 30
  const loadsPerMinute = options.loadsPerMinute ?? 30
  const now = options.now || Date.now

  // Loaded maps, least recently used first. Loads in progress and misses
  // are kept apart, so they can't push loaded maps out
  const consumers = new Map<string, Consumer>()
  const loading = new Map<string, Promise<Consumer | null>>()
  const missing = new Set<string>()
  let windowStart = now()
  let loads = 0

  const mapFileFor = (file: string): string | null => {
    if (!distDir) return null
    let pathname: string
    try {
      pathname = decodeURIComponent(new URL(file, 'http://localhost').pathname)
    } catch {
      return null
    }
    const marker = pathname.indexOf('/_next/')
    if (marker < 0 || !pathname.endsWith('.js')) return null

    // Loaded on first use, so importing this module needs neither, e.g. in the edge runtime
    const path = require('path') as typeof import('path')
    const root = path.resolve(distDir)
    const mapFile = path.resolve(root, `${pathname.slice(marker + '/_next/'.length)}.map`)
    return mapFile.startsWith(root + path.sep) ? mapFile : null
  }

  const load = async (mapFile: string): Promise<Consumer | null> => {
    try {
      const fs = require('fs') as typeof import('fs')
      const { SourceMapConsumer } = require('source-map-js') as typeof import('source-map-js')
      return new SourceMapConsumer(JSON.parse(await fs.promises.readFile(mapFile, 'utf8')))
    } catch {
      return null
    }
  }

  const consumerFor = (file: string): Promise<Consumer | null> | null => {
    const mapFile = mapFileFor(file)
    if (!mapFile || missing.has(mapFile)) return null

    const cached = consumers.get(mapFile)
    if (cached) {
      consumers.delete(mapFile)
      consumers.set(mapFile, cached)
      return Promise.resolve(cached)
    }
    const inProgress = loading.get(mapFile)
    if (inProgress) return inProgress

    const time = now()
    if (time - windowStart >= 60000) {
      windowStart = time
      loads = 0
    }
    if (loads >= loadsPerMinute) return null
    loads++

    const loaded = load(mapFile).then((consumer) => {
      loading.delete(mapFile)
      if (consumer) {
        if (consumers.size >= maxMaps) consumers.delete(consumers.keys().next().value as string)
        consumers.set(mapFile, consumer)
      } else {
        if (missing.size >= 1000) missing.clear()
        missing.add(mapFile)
      }
      return consumer
    })
    loading.set(mapFile, loaded)
    return loaded
  }

  // The original position of a frame, with the identifier at it
  const mapFrame = async (frame: Frame): Promise<Mapped> => {
    const consumer = await consumerFor(frame.file)
    if (!consumer) return { frame }
    const original = consumer.originalPositionFor({ line: frame.line, column: frame.column - 1 })
    if (!original.source || original.line == null) return { frame }
    return {
      frame: { fn: frame.fn, file: tidySource(original.source), line: original.line, column: (original.column ?? 0) + 1 },
      name: original.name || undefined
    }
  }

  return {
    async rewrite(header, stack) {
      const lines = stack.split('\n')
      // The message comes before the first frame (Firefox and Safari have none)
      const firstFrame = lines.findIndex((line) => parseFrame(line) !== undefined || /^\s*at /.test(line))
      if (firstFrame < 0) return stack

      // Frames without a position, e.g. "at Array.forEach (<anonymous>)", are kept as they are
      let parsedCount = 0
      // Together, since lookups of the same map share one load
      const mapped: Array<Raw | Mapped> = await Promise.all(
        lines
          .slice(firstFrame)
          .filter((line) => line.trim() !== '')
          .map((line): Raw | Promise<Mapped> => {
            const frame = parseFrame(line)
            if (!frame) return { raw: line }
            return parsedCount++ < maxFrames ? mapFrame(frame) : Promise.resolve({ frame })
          })
      )
      // A map names the identifier at a position, not the function it is in.
      // Each frame but the last is called from the next one, whose position
      // is the call, so the name there is this frame's function
      const output = mapped.map((item, index) => {
        if ('raw' in item) return /^\s*at /.test(item.raw) ? `    ${item.raw.trim()}` : item.raw
        const callSite = mapped[index + 1]
        const name = callSite && !('raw' in callSite) ? callSite.name : undefined
        return formatFrame(name ? { ...item.frame, fn: name } : item.frame)
      })
      return [header, ...output].join('\n')
    }
  }
}
