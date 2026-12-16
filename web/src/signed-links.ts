export interface SignedLink { expiresAt:string|null }
interface Options<T extends SignedLink> {
  load:(key:string)=>Promise<T>
  onUpdate:(value:T,key:string)=>void
  onError:(error:unknown,stillValid:boolean)=>void
  now?:()=>number
  setTimer?:(fn:()=>void,delay:number)=>ReturnType<typeof setTimeout>
  clearTimer?:(timer:ReturnType<typeof setTimeout>)=>void
}
const LEAD_TIME = 60_000
const RETRY_DELAY = 30_000

/** Keeps signed media links fresh and prevents results from a closed target leaking into the next. */
export class SignedLinkRefresher<T extends SignedLink> {
  private readonly options:Options<T>
  private readonly now:()=>number
  private readonly setTimer:(fn:()=>void,delay:number)=>ReturnType<typeof setTimeout>
  private readonly clearTimer:(timer:ReturnType<typeof setTimeout>)=>void
  private key:string|null=null
  private generation=0
  private current:T|null=null
  private timer:ReturnType<typeof setTimeout>|null=null
  private pending:Promise<T|null>|null=null
  constructor(options:Options<T>) {
    this.options=options; this.now=options.now || Date.now
    this.setTimer=options.setTimer || ((fn,delay)=>setTimeout(fn,delay))
    this.clearTimer=options.clearTimer || (timer=>clearTimeout(timer))
  }
  open(key:string):Promise<T|null> { this.close(); this.key=key; return this.refresh() }
  close():void {
    this.generation++; this.key=null; this.current=null; this.pending=null
    if (this.timer!==null) {this.clearTimer(this.timer); this.timer=null}
  }
  isFresh(margin=0):boolean {
    return !!this.current?.expiresAt && Date.parse(this.current.expiresAt)-this.now()>margin
  }
  onVisible():Promise<T|null> { return this.refresh() }
  refresh():Promise<T|null> {
    if (!this.key) return Promise.resolve(null)
    if (this.pending) return this.pending
    if (this.timer!==null) {this.clearTimer(this.timer); this.timer=null}
    const key=this.key, generation=this.generation
    const active=()=>this.generation===generation && this.key===key
    const operation=(async()=>{
      try {
        const value=await this.options.load(key)
        if (!active()) return null
        const expiresAt=value.expiresAt===null ? null : Date.parse(value.expiresAt)
        if (expiresAt!==null && (!Number.isFinite(expiresAt) || expiresAt<=this.now())) throw new Error('签名链接已过期，请重试')
        this.current=value; this.options.onUpdate(value,key)
        if (active() && expiresAt!==null) {
          const remaining=expiresAt-this.now()
          const delay=remaining>LEAD_TIME ? remaining-LEAD_TIME : Math.max(1,Math.floor(remaining/2))
          this.schedule(delay)
        }
        return value
      } catch(error) {
        if (!active()) return null
        const valid=this.isFresh()
        this.options.onError(error,valid)
        if (active()) {
          const remaining=this.current?.expiresAt ? Date.parse(this.current.expiresAt)-this.now() : 0
          this.schedule(remaining>0 ? Math.max(1,Math.min(RETRY_DELAY,remaining)) : RETRY_DELAY)
        }
        return null
      }
    })()
    this.pending=operation
    void operation.finally(()=>{if (this.pending===operation) this.pending=null})
    return operation
  }
  private schedule(delay:number):void {
    if (this.timer!==null) this.clearTimer(this.timer)
    this.timer=this.setTimer(()=>{this.timer=null; void this.refresh()},delay)
  }
}
