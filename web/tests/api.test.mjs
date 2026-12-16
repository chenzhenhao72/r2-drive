import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApi, buildFilesQuery } from '../src/api.ts'

test('unsafe requests carry CSRF and same-origin credentials; login is exempt', async () => {
  const calls = []
  const api = createApi(async (url, options) => {
    calls.push({url, options})
    return new Response(JSON.stringify({ok: true}), {status: 200, headers: {'content-type':'application/json'}})
  })
  await api.request('/api/auth/login', {method: 'POST', body: {username: 'a', password: 'b'}})
  api.setCsrfToken('csrf-example')
  await api.request('/api/files/trash', {method:'POST', body:{ids:['one']}})
  assert.equal(calls[0].options.headers['X-CSRF-Token'], undefined)
  assert.equal(calls[1].options.headers['X-CSRF-Token'], 'csrf-example')
  assert.equal(calls[1].options.credentials, 'same-origin')
  assert.deepEqual(JSON.parse(calls[1].options.body), {ids:['one']})
})

test('server Chinese errors are surfaced without swallowing status', async () => {
  const api = createApi(async () => new Response(JSON.stringify({error:'名称已存在'}), {status:409, headers:{'content-type':'application/json'}}))
  await assert.rejects(api.request('/api/folders', {method:'POST', body:{}}), /名称已存在/)
})

test('files query sends contract filters and leaves page size to server', () => {
  const q = new URLSearchParams(buildFilesQuery({page:2,parentId:'folder',q:'旅行 2026',type:'image',scope:'all',ownerId:'owner'}))
  assert.deepEqual(Object.fromEntries(q), {page:'2',parentId:'folder',q:'旅行 2026',type:'image',scope:'all',ownerId:'owner'})
  assert.equal(q.has('pageSize'), false)
})

test('API errors preserve HTTP status for revoked-share handling', async () => {
  const api = createApi(async () => new Response(JSON.stringify({error:'分享不存在'}), {status:404, headers:{'content-type':'application/json'}}))
  await assert.rejects(api.request('/api/public/shares/token'), error => error.status === 404 && error.message === '分享不存在')
})
