import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const files = readdirSync(dist, { recursive: true, withFileTypes: true })
const assets = new Set()
for (const entry of files) {
  const path = relative(dist, entry.parentPath + '/' + entry.name).replaceAll('\\', '/')
  if (entry.isDirectory() && path === 'assets') continue
  assert(entry.isFile() && /^(index\.html|icon\.svg|assets\/[^/]+\.(js|css|svg))$/.test(path),
    'Unexpected application artifact: ' + path)
  const contents = readFileSync(dist + path, 'utf8')
  if (contents) assets.add(path)
  assert(!/\blanding[.-]|TripPreview|\/_site\/|invite\.error\.(emailFailed|resendCooldown)\b/.test(contents),
    'Website content in application artifact: ' + path)
}

const html = readFileSync(dist + 'index.html', 'utf8')
assert(html.includes('<div id="root">') && html.includes('/icon.svg'), 'Missing application shell or icon')
assert.match(html, /<script[^>]+src="\/assets\/[^"]+\.js"/)
for (const [, asset] of html.matchAll(/(?:src|href)="\/(icon\.svg|assets\/[^"?]+)/g)) {
  assert(assets.has(asset), 'Missing application asset: ' + asset)
}
console.log('Verified the application shell, assets and website exclusions.')
