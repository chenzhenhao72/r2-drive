import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UploadQueue } from '../src/upload-queue.ts'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
function task(name) {
  let resolveRun
  return {
    name, state:'queued', starts:0,
    start() { this.starts++; this.state='uploading'; return new Promise(resolve => {resolveRun=resolve}) },
    resume() { return this.start() },
    pause() { if (this.state==='uploading') {this.state='paused'; resolveRun()} },
    async cancel() { this.state='cancelled'; resolveRun?.() },
    finish(state='completed') {this.state=state; resolveRun()}
  }
}

test('desktop queue runs at most two files and fills slots on completion or failure', async () => {
  const q=new UploadQueue(2), tasks=['a','b','c','d'].map(task)
  tasks.forEach(t=>q.enqueue(t))
  assert.deepEqual(tasks.map(t=>t.state),['uploading','uploading','queued','queued'])
  tasks[0].finish(); await tick()
  assert.deepEqual(tasks.map(t=>t.state),['completed','uploading','uploading','queued'])
  tasks[1].finish('failed'); await tick()
  assert.deepEqual(tasks.map(t=>t.state),['completed','failed','uploading','uploading'])
})

test('mobile pause starts waiting item; manual resume waits for its turn', async () => {
  const q=new UploadQueue(1), a=task('a'), b=task('b')
  q.enqueue(a); q.enqueue(b)
  q.pause(a); await tick()
  assert.equal(a.state,'paused'); assert.equal(b.state,'uploading')
  q.resume(a)
  assert.equal(q.isWaiting(a),true); assert.equal(a.starts,1)
  b.finish(); await tick()
  assert.equal(a.state,'uploading'); assert.equal(a.starts,2)
})

test('queued tasks can be paused and cancelled without starting, then others advance', async () => {
  const q=new UploadQueue(1), a=task('a'), b=task('b'), c=task('c')
  q.enqueue(a); q.enqueue(b); q.enqueue(c)
  q.pause(b); assert.equal(b.state,'paused'); assert.equal(q.isWaiting(b),false)
  await q.cancel(c); assert.equal(c.state,'cancelled'); assert.equal(c.starts,0)
  q.resume(b); assert.equal(q.isWaiting(b),true)
  await q.cancel(a); await tick()
  assert.equal(b.state,'uploading'); assert.equal(c.starts,0)
})

test('immediate resume waits for the aborted run to settle even with a free slot', async () => {
  const q=new UploadQueue(2), a=task('a')
  q.enqueue(a); q.pause(a); q.resume(a)
  assert.equal(a.starts,1); assert.equal(q.isWaiting(a),true)
  await tick()
  assert.equal(a.starts,2); assert.equal(a.state,'uploading')
})

test('cancelAll clears queued work without starting it', async () => {
  const q=new UploadQueue(1), a=task('a'), b=task('b'), c=task('c')
  q.enqueue(a); q.enqueue(b); q.enqueue(c)
  await q.cancelAll([a,b,c]); await tick()
  assert.deepEqual([a.state,b.state,c.state],['cancelled','cancelled','cancelled'])
  assert.equal(b.starts+c.starts,0)
})
