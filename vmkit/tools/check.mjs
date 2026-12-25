import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Confirm that an app's selected kit files still match the lock written by
// sync. Needs only the app's own checkout. Takes the project root as a file URL
// or path and returns the number of files verified.
export function check(root) {
  const base = /^file:/.test(root) ? fileURLToPath(root) : root
  const read = path => JSON.parse(readFileSync(join(base, path), 'utf8'))
  const { files } = read('vmkit.json')
  const lock = read('vmkit/versions.json')
  if (!Array.isArray(files) || !files.length) throw Error('Select modules in vmkit.json')
  const problems = Object.keys(lock).filter(file => !files.includes(file)).map(file => file + ' is locked but not selected')
  for (const file of new Set(files)) {
    if (typeof file !== 'string' || !/^(?:[a-z]+\/)*[a-zA-Z][\w.-]*$/.test(file)) throw Error('Invalid module path: ' + file)
    if (!Object.hasOwn(lock, file)) {
      problems.push(file + ' is selected but not locked')
      continue
    }
    let bytes
    try { bytes = readFileSync(join(base, 'vmkit', file)) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      problems.push(file + ' is missing')
      continue
    }
    if (createHash('sha256').update(bytes).digest('hex') !== lock[file]) problems.push(file + ' was edited')
  }
  if (problems.length) throw Error('Kit files differ from vmkit/versions.json: ' + problems.join(', '))
  return new Set(files).size
}
