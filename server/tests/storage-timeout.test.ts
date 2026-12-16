import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { Storage } from '../src/storage'

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture server failed')
  return address.port
}
function createStorage(port: number): Storage {
  return new Storage({
    endpoint: `http://127.0.0.1:${port}`, region: 'auto', bucket: 'fixture',
    accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex'),
    requestTimeoutMs: 120, connectionTimeoutMs: 60,
  })
}
const bounded = async (work: Promise<unknown>) => Promise.race([
  work.then(() => 'resolved', () => 'rejected'),
  new Promise<string>(resolve => setTimeout(() => resolve('stuck'), 1200)),
])

test('R2 control requests abort hanging sockets within a finite deadline', { timeout: 5000 }, async () => {
  let closed = 0
  const server = createServer((req, _res) => {
    req.resume()
    req.socket.once('close', () => { closed++ })
  })
  const port = await listen(server)
  try {
    const storage = createStorage(port)
    for (const operation of [
      () => storage.createMultipart('fixture-create', 'image/jpeg'),
      () => storage.head('fixture-head'),
      () => storage.listParts('fixture-list', 'fixture-upload'),
      () => storage.completeMultipart('fixture-complete', 'fixture-upload', [{ partNumber: 1, eTag: '"fixture"' }]),
      () => storage.abortMultipart('fixture-abort', 'fixture-upload'),
      () => storage.abortMultipartForKey('fixture-abort-key'),
    ]) {
      const outcome = await bounded(operation())
      assert.equal(outcome, 'rejected')
    }
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(closed >= 6)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('R2 deadline also stops a response body that continuously trickles bytes', { timeout: 3500 }, async () => {
  let bodyClosed = false
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    res.write('<?xml version="1.0"?><ListPartsResult>')
    const timer = setInterval(() => { if (!res.destroyed) res.write(' ') }, 20)
    res.once('close', () => { clearInterval(timer); bodyClosed = true })
  })
  const port = await listen(server)
  try {
    const outcome = await bounded(createStorage(port).listParts('fixture-trickle', 'fixture-upload'))
    assert.equal(outcome, 'rejected')
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(bodyClosed, true)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('one operation deadline covers all pages, not a fresh timeout per page', { timeout: 3500 }, async () => {
  let pages = 0
  const server = createServer((req, res) => {
    req.resume()
    pages++
    const page = pages
    setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end(`<?xml version="1.0"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>true</IsTruncated><NextPartNumberMarker>${page}</NextPartNumberMarker></ListPartsResult>`)
      }
    }, 75)
  })
  const port = await listen(server)
  try {
    assert.equal(await bounded(createStorage(port).listParts('fixture-pages', 'fixture-upload')), 'rejected')
    assert.ok(pages >= 2)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('a stalled DNS lookup is bounded by the configured connection timeout', { timeout: 3500 }, async () => {
  const dns = await import('node:dns')
  const module = dns.default
  const original = module.lookup
  let lookups = 0
  module.lookup = (() => { lookups++ }) as typeof module.lookup
  try {
    const storage = new Storage({ endpoint: 'http://never-resolve.invalid', region: 'auto', bucket: 'fixture', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex'), requestTimeoutMs: 1000, connectionTimeoutMs: 80 })
    const start = Date.now()
    assert.equal(await bounded(storage.head('fixture')), 'rejected')
    assert.ok(lookups >= 1)
    assert.ok(Date.now() - start < 900)
  } finally { module.lookup = original }
})
