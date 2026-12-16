import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../server/src')
const chatStore = 'chat-media/store.ts'
const chatLedger = 'chat-media/ledger.ts'

test('drive/normal runtime retains every R2 object; only the isolated chat adapter can delete', async () => {
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
  assert.ok(files.some(entry => entry.name === 'storage.ts'), 'normal storage source must be included')
  const violations = []
  let isolatedDeletes = 0
  for (const file of files) {
    const path = resolve(file.parentPath, file.name)
    const name = relative(root, path).replaceAll('\\', '/')
    const source = await readFile(path, 'utf8')
    if (/\bDeleteObjectsCommand\b|\.\s*deleteObjects\s*\(/.test(source)) violations.push(name)
    if (/\bDeleteObjectCommand\b/.test(source) && name !== chatStore) violations.push(name)
    if (/\.\s*deleteObject\s*\(/.test(source) && name !== chatLedger) violations.push(name)
    if (name === chatStore) {
      isolatedDeletes = [...source.matchAll(/new\s+DeleteObjectCommand\s*\(/g)].length
      assert.match(source, /new DeleteObjectCommand\(\{ Bucket: bucket, Key: checked\(key\) \}\)/)
    }
  }
  assert.deepEqual(violations, [], 'drive objects must remain retained throughout the application')
  assert.equal(isolatedDeletes, 1, 'the isolated chat adapter must be the sole object-delete implementation')
})
