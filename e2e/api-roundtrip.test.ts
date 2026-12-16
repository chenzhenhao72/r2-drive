import { test } from 'node:test'
import assert from 'node:assert/strict'

const base = process.env.E2E_BASE_URL || 'http://127.0.0.1:4179'
const suffix = `${Date.now()}`
const headers = { Origin: base, 'Content-Type': 'application/json' }
type Session = { cookie: string; csrf: string }
async function login(username: string, password: string): Promise<Session> {
  const response = await fetch(`${base}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ username, password }) })
  assert.equal(response.status, 200, `fixture login for ${username}`)
  const data = await response.json() as { csrfToken: string }
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie && data.csrfToken)
  return {cookie, csrf:data.csrfToken}
}
async function request(session: Session | null, path: string, method = 'GET', body?: unknown, useCsrf = true) {
  const response = await fetch(`${base}${path}`, {
    method, headers: {...(body === undefined ? {Origin: base} : headers), ...(session ? {Cookie:session.cookie, ...(useCsrf ? {'X-CSRF-Token':session.csrf} : {})} : {})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  })
  let json: any; try { json = await response.json() } catch { json = null }
  return {response,json}
}

test('isolated PostgreSQL auth, ownership, multipart, sharing and 50-item pages work end to end', async () => {
  const admin = await login('admin', 'Admin-Fixture-2026!')
  const demo = await login('demo', 'Demo-Fixture-2026!')
  const deniedCsrf = await request(admin, '/api/folders', 'POST', {name:'must-not-create',parentId:null}, false)
  assert.equal(deniedCsrf.response.status, 403)
  const userList = await request(demo, '/api/users')
  assert.equal(userList.response.status, 200)
  assert.deepEqual(userList.json.items.map((u: any) => u.username), ['demo'])

  const folder = await request(admin, '/api/folders', 'POST', {name:`fixture-${suffix}`,parentId:null})
  assert.equal(folder.response.status, 200)
  const folderId: string = folder.json.item.id
  const deniedFolder = await request(demo, '/api/folders', 'POST', {name:'not-mine',parentId:folderId})
  assert.ok([400,403,404].includes(deniedFolder.response.status), `foreign parent status=${deniedFolder.response.status}, response=${JSON.stringify(deniedFolder.json)}`)
  const child = await request(admin, '/api/folders', 'POST', {name:`child-${suffix}`,parentId:folderId})
  assert.equal(child.response.status, 200)
  const invalidMove = await request(admin, `/api/files/${folderId}`, 'PATCH', {parentId:child.json.item.id})
  assert.ok([400,409].includes(invalidMove.response.status))

  const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082','hex')
  const init = await request(admin, '/api/uploads', 'POST', {filename:`fixture-${suffix}.png`,mimeType:'image/png',sizeBytes:bytes.length,parentId:folderId})
  assert.equal(init.response.status, 200)
  assert.equal(init.json.partCount, 1)
  const signed = await request(admin, `/api/uploads/${init.json.id}/parts`, 'POST', {partNumbers:[1]})
  assert.equal(signed.response.status, 200)
  const directUrl = signed.json.parts[0].url as string
  assert.notEqual(new URL(directUrl).origin, base, 'file PUT goes to storage fixture, not the application')
  const put = await fetch(directUrl, {method:'PUT',body:bytes})
  assert.equal(put.status, 200)
  const eTag = put.headers.get('etag'); assert.ok(eTag)
  const done = await request(admin, `/api/uploads/${init.json.id}/complete`, 'POST', {parts:[{partNumber:1,eTag}]})
  assert.equal(done.response.status, 200)
  const fileId: string = done.json.item.id
  const repeated = await request(admin, `/api/uploads/${init.json.id}/complete`, 'POST', {parts:[{partNumber:1,eTag}]})
  assert.equal(repeated.response.status, 200)
  assert.equal(repeated.json.item.id, fileId)
  const deniedAccess = await request(demo, `/api/files/${fileId}/access`)
  assert.ok([403,404].includes(deniedAccess.response.status))
  const access = await request(admin, `/api/files/${fileId}/access`)
  assert.equal(access.response.status, 200)
  const read = await fetch(access.json.viewUrl)
  assert.equal(read.status, 200)
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes)

  const share = await request(admin, `/api/files/${fileId}/share`, 'POST')
  assert.equal(share.response.status, 200)
  const token = new URL(share.json.url).pathname.split('/').pop()
  assert.ok(token)
  assert.equal((await request(null, `/api/public/shares/${token}`)).response.status, 200)
  const redirect = await fetch(`${base}/s/${token}/file`, {redirect:'manual'})
  assert.equal(redirect.status, 302)
  assert.notEqual(new URL(redirect.headers.get('location')!).origin, base)
  const trash = await request(admin, '/api/files/trash', 'POST', {ids:[folderId]})
  assert.equal(trash.response.status, 200)
  assert.equal(trash.json.results[0].ok, true)
  assert.equal((await request(null, `/api/public/shares/${token}`)).response.status, 404)
  const restore = await request(admin, '/api/trash/restore', 'POST', {ids:[folderId]})
  assert.equal(restore.response.status, 200)
  assert.equal(restore.json.results[0].ok, true)
  assert.equal((await request(null, `/api/public/shares/${token}`)).response.status, 404)

  for (let i=0; i<51; i++) {
    const created = await request(admin, '/api/folders', 'POST', {name:`page-${suffix}-${i}`,parentId:null})
    assert.equal(created.response.status, 200)
  }
  const page1 = await request(admin, '/api/files?page=1&scope=mine')
  const page2 = await request(admin, '/api/files?page=2&scope=mine')
  assert.equal(page1.response.status, 200)
  assert.equal(page1.json.pageSize, 50)
  assert.equal(page1.json.items.length, 50)
  assert.ok(page1.json.total >= 51 && page2.json.items.length > 0)
  const theirs = await request(demo, '/api/files?page=1&scope=all')
  assert.equal(theirs.response.status, 200)
  assert.equal(theirs.json.total, 0)
})
