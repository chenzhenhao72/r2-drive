// A server timestamp observed on receipt is a lower bound (network delay can
// only make cleanup late). performance.now() advances independently of handset
// wall-clock edits. Across navigations ONLY restore the last confirmed bound;
// no elapsed downtime is inferred. Reconnect supplies a fresh server sample.
export class BurnClock {
  private base=-Infinity
  private sample=0
  private readonly ticks:()=>number
  constructor(ticks:()=>number=()=>performance.now()) {this.ticks=ticks}
  now() {return this.base+Math.max(0,this.ticks()-this.sample)}
  observe(stamp:string|number) {
    const ms=typeof stamp==='string'?Date.parse(stamp):stamp
    if (!Number.isFinite(ms)) throw Error('无效的服务器时间')
    this.base=Math.max(this.now(),ms);this.sample=this.ticks()
    return ms
  }
  expired(stamp:string|null|undefined) {return !!stamp && Date.parse(stamp)<=this.now()}
}
