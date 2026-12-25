import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { embeddedWasm, pinned, sourceHash, toolchainProblem, wasmHash } from '../engine/build.mjs'

const root = new URL('..', import.meta.url).pathname
const embedded = embeddedWasm(readFileSync(root + 'src/kernel.generated.ts', 'utf8'))
const apple = 'Apple clang version 21.0.0 (clang-2100.3.34.2)'
const rustLld = 'LLD 23.1.5 (https://github.com/rust-lang/llvm-project.git 0a5579eb649d3634a9c30ac873300cc2944fa070)'

// Replay of every saved painting depends on these exact bytes. After an
// intentional rebuild (npm run kernel), check the replay tests, then put the
// new hash in pinned.wasm in engine/build.mjs.
test('the embedded kernel is the pinned build', () => {
  assert.equal(wasmHash(embedded), pinned.wasm)
})

test('the C source is the source of the pinned build', () => {
  assert.equal(sourceHash(), pinned.source,
    'engine/*.c or *.h changed. Run npm run kernel, then update pinned.source in engine/build.mjs.')
})

test('any edited, renamed or added C file changes the source hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drip-source-'))
  try {
    const url = pathToFileURL(dir + '/')
    const seen = new Set<string>()
    const changed = (name: string, text: string) => {
      writeFileSync(join(dir, name), text)
      const hash = sourceHash(url)
      assert.ok(!seen.has(hash), name)
      seen.add(hash)
    }
    changed('paint.c', 'int a;')
    changed('paint.c', 'int a; ')
    changed('brush.h', '')
    changed('brush.h', '// Edge')
    writeFileSync(join(dir, 'build.mjs'), 'not C')
    assert.ok(seen.has(sourceHash(url)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the kernel build accepts only the toolchain that reproduces the shipped binary', () => {
  assert.equal(toolchainProblem(apple, rustLld), undefined)
  assert.match(toolchainProblem('Homebrew clang version 22.1.8', rustLld), /Homebrew clang version 22\.1\.8/)
  assert.match(toolchainProblem('Apple clang version 17.0.0 (clang-1700.0.13.5)', rustLld), /not Apple clang 21/)
  assert.match(toolchainProblem(apple, 'LLD 19.1.7 (compatible with GNU linkers)'), /not rust-lld/)
})

// Run the real script against stand-in tools in a scratch folder. They
// answer --version, and record any compile or link they are asked to do.
test('npm run kernel refuses another toolchain before compiling, and reports the output hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drip-kernel-'))
  try {
    mkdirSync(join(dir, 'src'))
    const log = join(dir, 'calls.txt'), wasm = join(dir, 'stand-in.wasm')
    const tool = (name: string, run: string) => {
      const file = join(dir, name)
      writeFileSync(file, `#!/bin/sh
for a in "$@"; do [ "$a" = --version ] && { echo "$${name.toUpperCase()}_VERSION"; exit 0; }; done
while [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done
${run}
echo ${name} >> "${log}"
`)
      chmodSync(file, 0o755)
      return file
    }
    const env = { ...process.env, CLANG: tool('cc', 'echo object > "$out"'), WASM_LD: tool('ld', `cp "${wasm}" "$out"`) }
    delete env.DRIP_ANY_TOOLCHAIN
    const build = (extra: Record<string, string>) =>
      spawnSync(process.execPath, [root + 'engine/build.mjs'], { cwd: dir, encoding: 'utf8', env: { ...env, ...extra } })
    const calls = () => { try { return readFileSync(log, 'utf8').split('\n').filter(Boolean) } catch { return [] } }

    const refused = build({ CC_VERSION: 'Homebrew clang version 22.1.8', LD_VERSION: rustLld })
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /Not building the kernel: the compiler is "Homebrew clang version 22\.1\.8"/)
    assert.deepEqual(calls(), [])

    writeFileSync(wasm, embedded)
    const same = build({ CC_VERSION: apple, LD_VERSION: rustLld })
    assert.equal(same.status, 0, same.stderr)
    assert.match(same.stdout, /matches the pinned build/)
    assert.deepEqual(calls(), ['cc', 'ld'])
    assert.equal(wasmHash(embeddedWasm(readFileSync(join(dir, 'src/kernel.generated.ts'), 'utf8'))), pinned.wasm)

    writeFileSync(wasm, Buffer.concat([embedded, Buffer.from([0])]))
    const forced = build({ CC_VERSION: 'Homebrew clang version 22.1.8', LD_VERSION: rustLld, DRIP_ANY_TOOLCHAIN: '1' })
    assert.equal(forced.status, 0, forced.stderr)
    assert.match(forced.stderr, /unpinned toolchain/)
    assert.match(forced.stdout, /differs from the pinned build/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
