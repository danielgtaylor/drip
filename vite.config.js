import { defineConfig } from 'vite'
import { readFileSync } from 'node:fs'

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
  }],
  preview: { https },
  server: { https },
  build: { target: 'safari16', assetsInlineLimit: 4096 },
})
