import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const digest = data => createHash('sha256').update(data).digest('base64')

// Emit a classic worker after every asset is final. Keep the existing cache
// namespace on upgrades so activation can retire just this installation.
export function writeWorker(dir, { name = 'offline.js', prefix, separator = ':', files, immediate = false }) {
  if (!prefix || !files.includes('index.html') || files.includes(name)) throw Error('Invalid offline manifest')
  const manifest = [...new Set(files)].sort().map(file => {
    if (/^[/.]|[:?#\\]|\/\.\.?\//.test(file)) throw Error('Invalid offline asset: ' + file)
    return [file, 'sha256-' + digest(readFileSync(join(dir, file)))]
  })
  const code = readFileSync(new URL('./worker.js', import.meta.url), 'utf8')
  const settings = JSON.stringify({ prefix, separator, manifest, immediate })
  writeFileSync(join(dir, name), 'const config = ' + settings + '\nconst version = ' +
    JSON.stringify(digest(code + settings)) + '\n' + code)
}
