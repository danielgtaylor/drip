import test from 'node:test'
import { check } from '../vmkit/tools/check.mjs'

test('the shared kit files match their recorded hashes', () => check(new URL('../', import.meta.url)))
