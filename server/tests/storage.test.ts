import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Storage } from '../src/storage'

// All URLs are parsed locally and never logged; these credentials are random fixtures.
test('part and GET URLs use R2-compatible path-style signing and expire', async () => {
  const storage = new Storage({ endpoint: 'https://storage.invalid', region: 'auto', bucket: 'private-test', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
  const part = new URL(await storage.presignPart('objects/example', 'upload-id', 2))
  assert.equal(part.host, 'storage.invalid')
  assert.equal(part.pathname, '/private-test/objects/example')
  assert.equal(part.searchParams.get('partNumber'), '2')
  assert.equal(part.searchParams.get('X-Amz-Expires'), '600')
  const get = new URL(await storage.presignGet('objects/example', '测试.jpg', 'download', 'image/jpeg'))
  assert.equal(get.searchParams.get('X-Amz-Expires'), '600')
  assert.match(get.searchParams.get('response-content-disposition') ?? '', /^attachment;/)
})

test('thumbnail PUT signs the requested type and exact byte length', async () => {
  const storage = new Storage({ endpoint: 'https://storage.invalid', region: 'auto', bucket: 'private-test', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
  const signed = await storage.presignThumbnail('thumbs/example', 123)
  const url = new URL(signed.url)
  assert.equal(url.searchParams.get('X-Amz-Expires'), '600')
  assert.equal(signed.headers['Content-Type'], 'image/jpeg')
  const signedHeaders = url.searchParams.get('X-Amz-SignedHeaders') ?? ''
  assert.ok(signedHeaders.includes('content-type'))
  assert.ok(signedHeaders.includes('content-length'))
})

import { createHash, createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { chromium } from '@playwright/test'

const chrome = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync)
const browserTest = chrome ? test : test.skip
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest()
const uriEncode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('local test listener failed')
  return address.port
}

// Independent SigV4 check against the exact headers Chromium actually sends.
function validSignature(req: IncomingMessage, secret: string): boolean {
  const url = new URL(req.url!, `http://${req.headers.host}`)
  const headers = url.searchParams.get('X-Amz-SignedHeaders') ?? ''
  const timestamp = url.searchParams.get('X-Amz-Date') ?? ''
  const credential = url.searchParams.get('X-Amz-Credential') ?? ''
  const expected = url.searchParams.get('X-Amz-Signature') ?? ''
  const canonicalQuery = [...url.searchParams.entries()].filter(([key]) => key !== 'X-Amz-Signature')
    .map(([key, value]) => [uriEncode(key), uriEncode(value)] as const)
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('&')
  const canonicalHeaders = headers.split(';').map(key => `${key}:${String(req.headers[key] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('')
  const canonicalRequest = [req.method, url.pathname, canonicalQuery, canonicalHeaders, headers, url.searchParams.get('X-Amz-Content-Sha256') ?? 'UNSIGNED-PAYLOAD'].join('\n')
  const scope = credential.split('/').slice(1).join('/')
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, hash(canonicalRequest)].join('\n')
  const dateKey = hmac(`AWS4${secret}`, timestamp.slice(0, 8))
  const regionKey = hmac(dateKey, 'auto')
  const serviceKey = hmac(regionKey, 's3')
  const signingKey = hmac(serviceKey, 'aws4_request')
  return createHmac('sha256', signingKey).update(toSign).digest('hex') === expected
}

browserTest('Chromium sends signed Blob length and reads ETag only when CORS exposes it', async () => {
  const secret = randomBytes(24).toString('hex')
  const access = randomBytes(12).toString('hex')
  let expose = true
  const received: { length: string | undefined; verified: boolean; type: string | undefined }[] = []
  const origin = createServer((_req, reply) => { reply.writeHead(200, { 'Content-Type': 'text/html' }); reply.end('<!doctype html><title>Fixture</title>') })
  const originPort = await listen(origin)
  const endpoint = createServer((req, reply) => {
    reply.setHeader('Access-Control-Allow-Origin', `http://127.0.0.1:${originPort}`)
    reply.setHeader('Access-Control-Allow-Methods', 'PUT, OPTIONS')
    reply.setHeader('Access-Control-Allow-Headers', 'content-type')
    if (expose) reply.setHeader('Access-Control-Expose-Headers', 'ETag')
    if (req.method === 'OPTIONS') { reply.writeHead(204); reply.end(); return }
    received.push({ length: req.headers['content-length'], type: req.headers['content-type'], verified: validSignature(req, secret) })
    req.resume()
    req.on('end', () => { reply.writeHead(200, { ETag: '"fixture-etag"' }); reply.end() })
  })
  const endpointPort = await listen(endpoint)
  const browser = await chromium.launch({ executablePath: chrome, headless: true })
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${originPort}/`)
    const storage = new Storage({ endpoint: `http://127.0.0.1:${endpointPort}`, region: 'auto', bucket: 'fixture', accessKeyId: access, secretAccessKey: secret })
    const part = await storage.presignPart('part', 'fixture-upload', 1, 123)
    const first = await page.evaluate(async (url) => {
      const response = await fetch(url, { method: 'PUT', body: new Blob([new Uint8Array(123)]) })
      return { status: response.status, etag: response.headers.get('ETag') }
    }, part).catch(() => { throw new Error('browser part PUT failed') })
    assert.equal(first.status, 200)
    assert.equal(first.etag, '"fixture-etag"')
    assert.equal(received[0].length, '123')
    assert.ok(received[0].verified)
    // The actual frontend uses XMLHttpRequest for upload progress, not fetch.
    const xhr = await page.evaluate(async (url) => new Promise<{ status: number; etag: string | null }>((resolve, reject) => {
      const request = new XMLHttpRequest()
      request.open('PUT', url)
      request.onload = () => resolve({ status: request.status, etag: request.getResponseHeader('ETag') })
      request.onerror = () => reject(new Error('XHR failed'))
      request.send(new Blob([new Uint8Array(123)]))
    }), part).catch(() => { throw new Error('browser XHR part PUT failed') })
    assert.equal(xhr.status, 200)
    assert.equal(xhr.etag, '"fixture-etag"')
    assert.equal(received[1].length, '123')
    assert.ok(received[1].verified)
    const thumb = await storage.presignThumbnail('thumb', 123)
    const second = await page.evaluate(async ({ url, headers }) => {
      const response = await fetch(url, { method: 'PUT', headers, body: new Blob([new Uint8Array(123)]) })
      return response.status
    }, thumb).catch(() => { throw new Error('browser thumbnail PUT failed') })
    assert.equal(second, 200)
    assert.equal(received[2].length, '123')
    assert.equal(received[2].type, 'image/jpeg')
    assert.ok(received[2].verified)
    expose = false
    const withoutExpose = await page.evaluate(async (url) => {
      const response = await fetch(url, { method: 'PUT', body: new Blob([new Uint8Array(123)]) })
      return response.headers.get('ETag')
    }, part).catch(() => { throw new Error('browser CORS check failed') })
    assert.equal(withoutExpose, null)
    // The same signature must not authorize a body of a different size.
    await page.evaluate(async (url) => { await fetch(url, { method: 'PUT', body: new Blob([new Uint8Array(122)]) }) }, part)
      .catch(() => { throw new Error('browser signature mismatch check failed') })
    assert.equal(received[4].length, '122')
    assert.equal(received[4].verified, false)
  } finally {
    await browser.close()
    await Promise.all([new Promise<void>(resolve => origin.close(() => resolve())), new Promise<void>(resolve => endpoint.close(() => resolve()))])
  }
})

test('object deletion is blocked without sending requests to R2', async () => {
  const received: string[] = []
  const endpoint = createServer((req, reply) => {
    received.push(req.method ?? '')
    req.resume(); reply.writeHead(204); reply.end()
  })
  const port = await listen(endpoint)
  try {
    const storage = new Storage({ endpoint: `http://127.0.0.1:${port}`, region: 'auto', bucket: 'fixture', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
    await assert.rejects(storage.deleteObjects(['a', 'b', 'a']))
    assert.deepEqual(received, [])
  } finally { await new Promise<void>(resolve => endpoint.close(() => resolve())) }
})

test('R2 part listing follows pagination and preserves authoritative ETags and sizes', async () => {
  const markers: (string | null)[] = []
  const endpoint = createServer((req, reply) => {
    const url = new URL(req.url!, 'http://fixture.invalid')
    const marker = url.searchParams.get('part-number-marker')
    markers.push(marker)
    const second = marker === '1'
    const xml = `<?xml version="1.0"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${!second}</IsTruncated>${second ? '' : '<NextPartNumberMarker>1</NextPartNumberMarker>'}<Part><PartNumber>${second ? 2 : 1}</PartNumber><ETag>\"${second ? 'second' : 'first'}\"</ETag><Size>${second ? 9 : 16777216}</Size></Part></ListPartsResult>`
    reply.writeHead(200, { 'Content-Type': 'application/xml' }); reply.end(xml)
  })
  const port = await listen(endpoint)
  try {
    const storage = new Storage({ endpoint: `http://127.0.0.1:${port}`, region: 'auto', bucket: 'fixture', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
    const parts = await storage.listParts('a', 'fixture-upload')
    assert.deepEqual(markers, [null, '1'])
    assert.deepEqual(parts, [{ partNumber: 1, eTag: '"first"', sizeBytes: 16777216 }, { partNumber: 2, eTag: '"second"', sizeBytes: 9 }])
  } finally { await new Promise<void>(resolve => endpoint.close(() => resolve())) }
})

test('orphan multipart cleanup paginates but aborts only the exact tracked object key', async () => {
  const aborted: string[] = []
  const endpoint = createServer((req, reply) => {
    const url = new URL(req.url!, 'http://fixture.invalid')
    if (req.method === 'DELETE') {
      aborted.push(url.searchParams.get('uploadId') ?? '')
      reply.writeHead(204); reply.end(); return
    }
    const second = url.searchParams.has('key-marker')
    const uploads = second
      ? '<Upload><Key>owned</Key><UploadId>fixture-2</UploadId></Upload>'
      : '<Upload><Key>owned</Key><UploadId>fixture-1</UploadId></Upload><Upload><Key>owned-unrelated</Key><UploadId>do-not-touch</UploadId></Upload>'
    const marker = second ? '' : '<NextKeyMarker>owned</NextKeyMarker><NextUploadIdMarker>fixture-1</NextUploadIdMarker>'
    reply.writeHead(200, { 'Content-Type': 'application/xml' })
    reply.end(`<?xml version="1.0"?><ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${!second}</IsTruncated>${marker}${uploads}</ListMultipartUploadsResult>`)
  })
  const port = await listen(endpoint)
  try {
    const storage = new Storage({ endpoint: `http://127.0.0.1:${port}`, region: 'auto', bucket: 'fixture', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
    await storage.abortMultipartForKey('owned')
    assert.deepEqual(aborted.sort(), ['fixture-1', 'fixture-2'])
  } finally { await new Promise<void>(resolve => endpoint.close(() => resolve())) }
})
