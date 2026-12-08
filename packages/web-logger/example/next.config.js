/** @type {import('next').NextConfig} */
module.exports = {
  // Built so the /api/log route can rewrite stacks; scripts/move-source-maps.js
  // then moves them out of the publicly served .next/static
  productionBrowserSourceMaps: true,
  // This app sits inside the kbjs-clients repo, which has lockfiles of its own
  outputFileTracingRoot: __dirname
}
