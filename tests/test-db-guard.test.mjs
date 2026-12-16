import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isIsolatedTestDatabase } from '../scripts/require-test-db.mjs'

test('test suite accepts only the dedicated loopback PostgreSQL test database', () => {
  assert.equal(isIsolatedTestDatabase(undefined), false)
  assert.equal(isIsolatedTestDatabase('postgresql://test:secret@127.0.0.1:5432/production'), false)
  assert.equal(isIsolatedTestDatabase('postgresql://test:secret@example.test:5432/self_storage_test'), false)
  assert.equal(isIsolatedTestDatabase('https://localhost/self_storage_test'), false)
  assert.equal(isIsolatedTestDatabase('postgresql://test:secret@localhost/self_storage_test?host=remote.test'), false)
  assert.equal(isIsolatedTestDatabase('postgresql://test:secret@localhost:5432/self_storage_test'), true)
  assert.equal(isIsolatedTestDatabase('postgres://test:secret@127.0.0.1:5432/self_storage_test'), true)
})
