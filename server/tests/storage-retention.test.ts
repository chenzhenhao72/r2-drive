import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { Storage } from '../src/storage'

function storage(endpoint: string) {
  return new Storage({ endpoint, region: 'auto', bucket: 'fixture', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
}

test('share GET signatures use the requested bounded lifetime and explicit signing time', async () => {
  const signed = new URL(await storage('https://storage.invalid').presignGet('key', 'file.jpg', 'view', 'image/jpeg', { expiresIn: 17, signingDate: new Date('2030-01-02T03:04:05.000Z') }))
  assert.equal(signed.searchParams.get('X-Amz-Expires'), '17')
  assert.equal(signed.searchParams.get('X-Amz-Date'), '20300102T030405Z')
  for (const expiresIn of [0, -1, 601, 1.5, Number.NaN]) {
    await assert.rejects(storage('https://storage.invalid').presignGet('key', 'file.jpg', 'view', 'image/jpeg', { expiresIn }))
  }
})

test('object deletion fails closed without sending requests, including when retries are attempted', async () => {
  let requests = 0
  const endpoint = createServer((req, res) => { requests++; req.resume(); res.writeHead(204); res.end() })
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  const address = endpoint.address()
  assert.ok(address && typeof address !== 'string')
  try {
    const r2 = storage(`http://127.0.0.1:${address.port}`)
    await assert.rejects(r2.deleteObjects(['key-a', 'key-b']))
    await assert.rejects(r2.deleteObjects(['key-a']))
    assert.equal(requests, 0)
  } finally { await new Promise<void>(resolve => endpoint.close(() => resolve())) }
})
