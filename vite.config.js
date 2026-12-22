import { defineConfig } from 'vite'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

// An iPad on the LAN needs a trusted secure origin for WebGPU.
const { DRIP_CERT, DRIP_KEY } = process.env
const https =
  DRIP_CERT && DRIP_KEY ? { cert: readFileSync(DRIP_CERT), key: readFileSync(DRIP_KEY) } : undefined

export default defineConfig({
  base: './',
  plugins: [{
    name: 'drip-license',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'LICENSE.txt', source: readFileSync('LICENSE') })
    },
  }, {
    name: 'drip-offline',
    apply: 'build',
    writeBundle({ dir }, bundle) {
      // Include Vite's hashed assets and the public images actually used by
      // Drip. Integrity prevents a deploy in progress mixing two releases.
      const files = [
        'index.html', 'manifest.webmanifest', 'alpine.png', 'mark.png', 'favicon.png',
        'install.png', 'studio.png', 'touch.png',
        ...Object.keys(bundle).filter(path => path.startsWith('assets/')).sort(),
      ]
      const digest = data => createHash('sha256').update(data).digest('base64')
      const manifest = files.map(file => [file, 'sha256-' + digest(readFileSync(join(dir, file)))])
      const worker = readFileSync('src/offline-worker.js', 'utf8')
      const version = digest(worker + JSON.stringify(manifest))
      writeFileSync(join(dir, 'sw.js'),
        'const version = ' + JSON.stringify(version) + '\nconst files = ' + JSON.stringify(manifest) + '\n' + worker)
    },
  }],
  preview: { https },
  server: { https },
  build: { target: 'safari16', assetsInlineLimit: 4096 },
})
