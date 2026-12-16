export interface QueueTask {
  state: string
  error?: string
  start(): Promise<void>
  resume(): Promise<void>
  pause(): void
  cancel(): Promise<void>
}

/** FIFO queue for whole files. A paused/failed task runs again only on explicit resume. */
export class UploadQueue<T extends QueueTask> {
  private pending: {task:T; resume:boolean}[] = []
  private running = new Set<T>()
  private suspended = false
  version = 0
  private readonly limit:number
  private readonly onSettled?: (task:T)=>void
  constructor(limit:number, onSettled?:(task:T)=>void) {
    this.limit=limit; this.onSettled=onSettled
    if (!Number.isInteger(limit) || limit < 1) throw new Error('上传并发数无效')
  }
  isWaiting(task:T):boolean { void this.version; return this.pending.some(entry=>entry.task===task) }
  enqueue(task:T):void { this.schedule(task,false) }
  resume(task:T):void {
    if (!['paused','failed','queued'].includes(task.state)) return
    this.schedule(task,true)
  }
  pause(task:T):void {
    if (this.isWaiting(task)) {
      this.pending=this.pending.filter(entry=>entry.task!==task)
      task.state='paused'; this.version++; this.pump(); return
    }
    task.pause()
  }
  async cancel(task:T):Promise<void> {
    this.pending=this.pending.filter(entry=>entry.task!==task); this.version++
    await task.cancel()
    this.pump()
  }
  async cancelAll(tasks:T[]):Promise<void> {
    this.suspended=true; this.pending=[]; this.version++
    try { await Promise.all(tasks.map(task=>task.cancel())) }
    finally { this.suspended=false; this.pump() }
  }
  private schedule(task:T, resume:boolean):void {
    if (this.isWaiting(task) || (this.running.has(task) && !resume)) return
    this.pending.push({task,resume}); this.version++; this.pump()
  }
  private pump():void {
    while (!this.suspended && this.running.size < this.limit && this.pending.length) {
      const index=this.pending.findIndex(entry=>!this.running.has(entry.task))
      if (index < 0) break
      const [entry]=this.pending.splice(index,1)
      this.version++
      this.running.add(entry.task)
      let operation:Promise<void>
      try { operation=entry.resume ? entry.task.resume() : entry.task.start() }
      catch (error) { operation=Promise.reject(error) }
      void Promise.resolve(operation).catch(error=>{
        entry.task.state='failed'
        entry.task.error=error instanceof Error ? error.message : '上传失败'
      }).finally(()=>{
        this.running.delete(entry.task); this.version++
        this.onSettled?.(entry.task); this.pump()
      })
    }
  }
}
