// Moves the browser source maps out of .next/static, which Next.js and a CDN
// serve publicly, into sourcemaps/static, keeping their paths. The /api/log
// route reads them from there. The dashboards can run the same after `next build`.
const fs = require('fs')
const path = require('path')

const from = path.join(process.cwd(), '.next', 'static')
const to = path.join(process.cwd(), 'sourcemaps', 'static')

let moved = 0
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(file)
    else if (entry.name.endsWith('.map')) {
      const target = path.join(to, path.relative(from, file))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.renameSync(file, target)
      moved++
    }
  }
}

fs.rmSync(to, { recursive: true, force: true })
walk(from)
console.log(`Moved ${moved} source maps from .next/static to sourcemaps/static`)
