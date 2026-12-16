// Local only: no SDP, identifiers, filenames, error messages, or ICE/CSRF credentials.
import { shallowRef } from 'vue'
import { ApiError } from './api.ts'

type Entry = {at:number;stage:string;status:number|null}
export function createJournal() {
  const entries=shallowRef<readonly Entry[]>([])
  return {
    entries,
    async try<T>(stage:string,run:()=>Promise<T>) {
      try {return await run()}
      catch (e) {
        if (!(e instanceof Error && e.name==='AbortError'))
          entries.value=[...entries.value.slice(-31),{at:Date.now(),stage,status:e instanceof ApiError?e.status:null}]
        throw e
      }
    },
  }
}

// Do not leave a preview spinner, poll, or metadata POST waiting on a stalled
// response body. A timed-out POST can safely replay its persisted clientId.
export async function withDeadline<T>(signal:AbortSignal,run:(signal:AbortSignal)=>Promise<T>) {
  signal.throwIfAborted()
  const deadline=new AbortController()
  const cancel=()=>deadline.abort(signal.reason)
  signal.addEventListener('abort',cancel,{once:true})
  const timer=setTimeout(()=>deadline.abort(new DOMException('设备服务响应超时','TimeoutError')),15000)
  try {return await run(deadline.signal)}
  finally {clearTimeout(timer);signal.removeEventListener('abort',cancel)}
}
