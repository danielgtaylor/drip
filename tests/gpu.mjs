// Run the WebGPU regression pages in the Chrome already on this computer.
//   PLAYWRIGHT_CORE=/path/to/playwright-core npm run test:gpu
// CHROME_PATH picks another browser. Neither is a dependency of Drip.
import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'vite'

const path = process.env.PLAYWRIGHT_CORE
if (!path || !existsSync(path)) {
  console.error('Set PLAYWRIGHT_CORE to an existing playwright-core folder to run the GPU checks.')
  process.exit(1)
}
const entry = statSync(path).isDirectory()
  ? createRequire(join(resolve(path), 'package.json')).resolve('./index.js')
  : resolve(path)
const library = await import(pathToFileURL(entry).href)
const chromium = library.chromium ?? library.default.chromium

// Loopback is already a secure origin. Skip the LAN certificate.
delete process.env.DRIP_CERT
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, hmr: false },
})
let browser
try {
  await server.listen()
  const base = `http://127.0.0.1:${server.httpServer.address().port}/tests/`
  const { CHROME_PATH } = process.env
  browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-webgpu'],
    ...(CHROME_PATH ? { executablePath: CHROME_PATH } : { channel: 'chrome' }),
  })
  for (const name of ['flow-gpu', 'oil-gpu', 'zoom-gpu', 'replay-gpu', 'loss-gpu']) {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const start = performance.now()
    let result
    try {
      await page.goto(base + name + '.html')
      await page.waitForFunction(() => /^(Passed|Failed)/.test(document.querySelector('p')?.textContent ?? ''),
        undefined, { timeout: 120_000 })
      result = await page.textContent('p')
    } catch (error) {
      result = 'Failed — ' + error.message.split('\n')[0]
    }
    const passed = result === 'Passed' && !errors.length
    if (!passed) process.exitCode = 1
    console.log(`${passed ? 'ok' : 'not ok'} ${name} (${((performance.now() - start) / 1000).toFixed(1)} s)`)
    if (!passed) console.log([result, ...errors].join('\n'))
    await page.close()
  }
} finally {
  await browser?.close()
  await server.close()
}
