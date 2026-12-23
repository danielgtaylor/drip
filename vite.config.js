import { defineConfig } from 'vite'
import { readFileSync } from 'node:fs'
import { writeWorker } from './vmkit/tools/offline.mjs'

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
      writeWorker(dir, { name: 'sw.js', prefix: 'drip-offline:', files })
    },
  }],
  preview: { https },
  server: { https },
  build: { target: 'safari16', assetsInlineLimit: 4096 },
})
