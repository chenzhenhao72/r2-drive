import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, owner } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const auth = { 'x-test-user': 'owner' }
const busy = '当前账号正在处理文件，请稍后重试'
const rowBusy = '当前文件正在操作，请稍后重试'

async function promptly<T>(promise: PromiseLike<T>, ms = 2500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('请求等待锁超时')), ms) }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

dbTest('busy owner lock returns retryable conflicts across drive/uploads without exhausting a five-connection pool', async () => {
  const f = await fixture()
  f.pool.options.max = 5
  const lock = await f.pool.connect()
  let open = false
  let requests: Promise<unknown> | undefined
  try {
    const folder = await f.addFolder()
    await f.addFile(undefined, folder)
    const active = await f.addFile()
    const trashed = await f.addFile()
    const moveToTrash = await f.app.inject({ method: 'POST', url: '/api/files/trash', headers: auth, payload: { ids: [folder, trashed.id] } })
    assert.ok(moveToTrash.json().results.every((row: { ok: boolean }) => row.ok))
    await lock.query('BEGIN'); open = true
    await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner.id])

    const creates = Array.from({ length: 20 }, (_, i) => f.app.inject({ method: 'POST', url: '/api/folders', headers: auth, payload: { name: `queued-${i}`, parentId: null } }))
    const rename = f.app.inject({ method: 'PATCH', url: `/api/files/${active.id}`, headers: auth, payload: { name: 'rename.jpg' } })
    const upload = f.app.inject({ method: 'POST', url: '/api/uploads', headers: auth, payload: { filename: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 100, parentId: null } })
    const other = f.app.inject({ method: 'POST', url: '/api/folders', headers: { 'x-test-user': 'other' }, payload: { name: 'different-owner', parentId: null } })
    const all = Promise.all([...creates,rename,upload,other])
    requests = all
    const responses = await promptly(all)
    for (const response of responses.slice(0,22)) {
      assert.equal(response.statusCode, 409)
      assert.equal(response.json().error, response === responses[21] ? '上传尚未创建，当前账号正在处理文件，请稍后重试' : busy)
    }
    assert.equal(responses[22].statusCode, 200)
    // Exclusive policy operations run separately here so each reaches the
    // deliberately held owner lock, rather than racing for the policy lock.
    for (const [url,id] of [['/api/files/trash',active.id],['/api/trash/restore',trashed.id]]) {
      const response = await promptly(f.app.inject({ method: 'POST', url, headers: auth, payload: { ids: [id] } }))
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json().results.map((row: { ok: boolean; error?: string }) => [row.ok,row.error]), [[false,busy]])
    }
    assert.equal(f.pool.waitingCount, 0)

    await lock.query('COMMIT'); open = false
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers: auth })).statusCode, 200)
    assert.equal(f.storage.deleteCalls, 0)
    const retried = await f.app.inject({ method: 'POST', url: '/api/folders', headers: auth, payload: { name: 'after-purge', parentId: null } })
    assert.equal(retried.statusCode, 200)
    const state = await f.pool.query('SELECT id,name,deleted_at FROM nodes WHERE id=ANY($1::uuid[])', [[active.id,trashed.id]])
    assert.equal(state.rows.find(row => row.id === active.id).name, `file-${active.id}.jpg`)
    assert.equal(state.rows.find(row => row.id === active.id).deleted_at, null)
    assert.ok(state.rows.find(row => row.id === trashed.id).deleted_at)
  } finally {
    if (open) await lock.query('ROLLBACK').catch(() => {})
    lock.release()
    if (requests) await requests.catch(() => {})
    await f.close()
  }
})

dbTest('drive row locks are nonblocking and return the same retryable message as uploads', async () => {
  const f = await fixture()
  const lock = await f.pool.connect()
  let open = false
  let pending: PromiseLike<unknown> | undefined
  try {
    const file = await f.addFile()
    await lock.query('BEGIN'); open = true
    await lock.query('UPDATE nodes SET name=name WHERE id=$1', [file.id])
    pending = f.app.inject({ method: 'PATCH', url: `/api/files/${file.id}`, headers: auth, payload: { name: 'after.jpg' } })
    const response = await promptly(pending as PromiseLike<{ statusCode: number; json(): {error?: string} }>)
    assert.equal(response.statusCode, 409)
    assert.equal(response.json().error, rowBusy)
    await lock.query('COMMIT'); open = false
    const retried = await f.app.inject({ method: 'PATCH', url: `/api/files/${file.id}`, headers: auth, payload: { name: 'after.jpg' } })
    assert.equal(retried.statusCode, 200)
  } finally {
    if (open) await lock.query('ROLLBACK')
    if (pending) await Promise.resolve(pending).catch(() => {})
    lock.release()
    await f.close()
  }
})
