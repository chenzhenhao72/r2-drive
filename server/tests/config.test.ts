import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config'

const valid = {
  NODE_ENV: 'production', HOST: '0.0.0.0', PORT: '3000',
  DATABASE_URL: 'postgresql://local_user:private-db-password@database:5432/self_storage',
  PUBLIC_ORIGIN: 'https://drive.example.test',
  R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com', R2_REGION: 'auto', R2_BUCKET: 'self-storage',
  R2_ACCESS_KEY_ID: 'fixture-access', R2_SECRET_ACCESS_KEY: 'fixture-private-secret',
}

test('config requires isolated PostgreSQL, private R2, and https in production', () => {
  const result = loadConfig(valid)
  assert.equal(result.port, 3000)
  assert.equal(result.secureCookies, true)
  assert.equal(result.storage.bucket, 'self-storage')
  assert.equal(result.publicOrigin, 'https://drive.example.test')
})

test('missing secrets fail without echoing credential contents', () => {
  assert.throws(() => loadConfig({ ...valid, R2_ACCESS_KEY_ID: '' }), (error: unknown) => {
    const text = String(error)
    assert.match(text, /R2_ACCESS_KEY_ID/)
    assert.doesNotMatch(text, /fixture-private-secret|private-db-password/)
    return true
  })
})

test('production rejects an insecure public origin and insecure cookies', () => {
  assert.throws(() => loadConfig({ ...valid, PUBLIC_ORIGIN: 'http://drive.example.test' }))
  assert.throws(() => loadConfig({ ...valid, COOKIE_SECURE: 'false' }))
})

test('local development may use localhost without secure cookies', () => {
  const result = loadConfig({ ...valid, NODE_ENV: 'development', PUBLIC_ORIGIN: 'http://localhost:5173', COOKIE_SECURE: 'false' })
  assert.equal(result.secureCookies, false)
})

test('upload limit defaults to 20 GiB, accepts safe custom values, and rejects invalid limits', () => {
  assert.equal(loadConfig(valid).maxUploadBytes, 20 * 1024 ** 3)
  assert.equal(loadConfig({ ...valid, MAX_UPLOAD_BYTES: '1048576' }).maxUploadBytes, 1048576)
  assert.throws(() => loadConfig({ ...valid, MAX_UPLOAD_BYTES: '0' }), /MAX_UPLOAD_BYTES/)
  assert.throws(() => loadConfig({ ...valid, MAX_UPLOAD_BYTES: String(10000 * 16 * 1024 * 1024 + 1) }), /MAX_UPLOAD_BYTES/)
})

test('chat can use DB and existing drive media without attachment-write credentials', () => {
  assert.equal(loadConfig(valid).chatEnabled,false)
  assert.throws(()=>loadConfig({...valid,CHAT_ENABLED:'yes'}),/CHAT_ENABLED/)
  const keys={CHAT_R2_BUCKET:'isolated-chat',CHAT_R2_ACCESS_KEY_ID:'chat_id',CHAT_R2_SECRET_ACCESS_KEY:'chat_secret'}
  assert.throws(()=>loadConfig({...valid,...keys,CHAT_R2_BUCKET:valid.R2_BUCKET}),/CHAT_R2/)
  assert.throws(()=>loadConfig({...valid,CHAT_R2_BUCKET:'isolated-chat'}),/CHAT_R2/)
  const referenceOnly = loadConfig({...valid, CHAT_ENABLED:'true'})
  assert.equal(referenceOnly.chatEnabled,true)
  assert.equal(referenceOnly.chatStorage,null)
  assert.throws(()=>loadConfig({...valid, CHAT_ENABLED:'true', CHAT_R2_BUCKET:''}),/CHAT_R2/)
  assert.deepEqual(referenceOnly.storage,loadConfig(valid).storage)
  assert.equal(loadConfig({...valid,...keys,CHAT_ENABLED:'true'}).chatStorage?.bucket,'isolated-chat')
  assert.equal(loadConfig({...valid,...keys}).chatStorage?.bucket,'isolated-chat')
})
