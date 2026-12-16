/** Tracks the currently visible share target and serializes mutations per file. */
export class ShareOperationGuard {
  private sequence=0
  private activeId:string|null=null
  private operations=new Map<string,Promise<void>>()
  get token():number { return this.sequence }
  begin(id:string):number { this.activeId=id; return ++this.sequence }
  invalidate():void { this.activeId=null; this.sequence++ }
  isCurrent(token:number,id:string):boolean { return this.sequence===token && this.activeId===id }
  run<T>(id:string,work:()=>Promise<T>):Promise<T> {
    const prior=this.operations.get(id) || Promise.resolve()
    const result=prior.then(work)
    const settled=result.then(()=>{},()=>{})
    this.operations.set(id,settled)
    void settled.then(()=>{if (this.operations.get(id)===settled) this.operations.delete(id)})
    return result
  }
}
