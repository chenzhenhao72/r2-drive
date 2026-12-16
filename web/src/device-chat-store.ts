// The only file-sized objects kept in JS are disk-backed Blob references.
// Each hash list is bounded: 512 MiB of payload -> 64 KiB per list.
export const CHUNK = 256 * 1024, MAX_CHUNKS = 2048
export const count = (size:number) => {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_CHUNKS * CHUNK) throw Error('文件大小须大于零且不超过 512 MiB')
  return Math.ceil(size / CHUNK)
}
export const hash = (data:BufferSource) => crypto.subtle.digest('SHA-256',data)
export const hex = (bytes:ArrayBuffer) => Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,'0')).join('')
export async function space(bytes:number) {
  const estimate = await navigator.storage?.estimate?.()
  if (estimate?.quota !== undefined && estimate.usage !== undefined && estimate.quota-estimate.usage < bytes)
    throw Error('设备存储空间不足')
}
export class DamagedChunk extends Error {
  readonly index:number
  constructor(index:number) { super('本机文件分片校验失败');this.index=index }
}
async function scan(size:number,read:(n:number)=>Promise<Blob|undefined>,signal:AbortSignal,expected?:Uint8Array) {
  const hashes=new Uint8Array(32*count(size)), taggedHashes=new Uint8Array(hashes.length)
  for (let n=0;n<hashes.length/32;n++) {
    signal.throwIfAborted()
    const part=await read(n)
    if (!part || part.size!==Math.min(CHUNK,size-n*CHUNK)) throw new DamagedChunk(n)
    const bytes=await part.arrayBuffer()
    signal.throwIfAborted()
    const digest=new Uint8Array(await hash(bytes))
    if (expected && !digest.every((v,i)=>expected[32*n+i]===v)) throw new DamagedChunk(n)
    hashes.set(digest,32*n)
    const tagged=new Uint8Array(1+bytes.byteLength)
    tagged[0]=1;tagged.set(new Uint8Array(bytes),1)
    taggedHashes.set(new Uint8Array(await hash(tagged)),32*n)
  }
  signal.throwIfAborted()
  return {hashes:hashes.buffer,digest:hex(await hash(hashes)),binaryProof:await hash(taggedHashes)}
}
export async function manifest(file:Blob,signal:AbortSignal) {
  const {hashes,digest,binaryProof}=await scan(file.size,async n=>file.slice(n*CHUNK,(n+1)*CHUNK),signal)
  return {hashes,digest,receiptCommitment:hex(await hash(binaryProof))}
}
// Never derive the bearer proof from cached metadata. Validate the authenticated
// manifest AND every stored Blob, including on a retry after a lost response.
export async function proveStored(db:Pick<DeviceStore,'hashes'|'chunk'>,row:RecordRow,signal:AbortSignal) {
  const saved=await db.hashes(row.key)
  if (!saved || saved.byteLength!==32*count(row.sizeBytes) || hex(await hash(saved))!==row.digest)
    throw new DamagedChunk(0)
  const {binaryProof}=await scan(row.sizeBytes,n=>db.chunk(row.key,n),signal,new Uint8Array(saved))
  return {proof:hex(binaryProof),receiptCommitment:hex(await hash(binaryProof))}
}
export interface Deadline {id:string;expiresAt:string;serverTime:number}
export interface Item {
  id:string; conversationId:string; senderId:string; name:string; mimeType:string; sizeBytes:number
  digest:string; deliveredAt:string|null
}
export interface RecordRow extends Omit<Item,'id'> {
  key:string; messageId?:string; next:number; complete:boolean; burnAfterSeconds?:number|null
  expiresAt?:string|null; receiptCommitment?:string
}
const request = <T>(r:IDBRequest<T>) => new Promise<T>((ok,no)=>{
  r.onsuccess=()=>ok(r.result); r.onerror=()=>no(r.error)
})
const range = (key:string) => IDBKeyRange.bound([key,0],[key,MAX_CHUNKS])
export async function openStore(user:string) {
  const open = indexedDB.open('device-chat-v2:'+user,2)
  open.onupgradeneeded=()=>{
    const db=open.result
    db.createObjectStore('deadlines',{keyPath:'id'})
    if (db.objectStoreNames.contains('rows')) return
    db.createObjectStore('rows',{keyPath:'key'}).createIndex('message','messageId',{unique:true})
    db.createObjectStore('chunks'); db.createObjectStore('manifests')
  }
  const db=await request(open)
  db.onversionchange=()=>db.close()
  const rows=()=>db.transaction('rows').objectStore('rows')
  function write(names:string[],signal:AbortSignal,fn:(t:IDBTransaction)=>void,durability:IDBTransactionDurability='default') {
    signal.throwIfAborted()
    return new Promise<void>((resolve,reject)=>{
      const t=db.transaction(names,'readwrite',{durability})
      const abort=()=>{try { t.abort() } catch { /* already finished */ }}
      signal.addEventListener('abort',abort,{once:true})
      const end=()=>signal.removeEventListener('abort',abort)
      t.oncomplete=()=>{end();resolve()}; t.onabort=()=>{end();reject(signal.aborted ? signal.reason : t.error ?? Error('存储事务已取消'))}
      try { fn(t) } catch (e) { abort();reject(e) }
    })
  }
  const byId=(id:string):Promise<RecordRow|undefined>=>request(rows().index('message').get(id))
  const chunk=(key:string,n:number):Promise<Blob|undefined>=>request(db.transaction('chunks').objectStore('chunks').get([key,n]))
  const update=(key:string,signal:AbortSignal,fn:(row:RecordRow)=>void)=>write(['rows'],signal,t=>{
    const store=t.objectStore('rows'), get=store.get(key)
    get.onsuccess=()=>{if (get.result) {fn(get.result);store.put(get.result)}}
  })
  return {
    close:()=>db.close(), byId, chunk, update,
    deadlines:():Promise<Deadline[]>=>request(db.transaction('deadlines').objectStore('deadlines').getAll()),
    remember:(entry:Deadline,signal:AbortSignal)=>write(['deadlines','rows'],signal,t=>{
      const deadlines=t.objectStore('deadlines'), get=deadlines.get(entry.id)
      get.onsuccess=()=>{
        if (get.result && entry.serverTime<get.result.serverTime) return
        deadlines.put(entry)
        const rows=t.objectStore('rows'), r=rows.index('message').get(entry.id)
        r.onsuccess=()=>{if (r.result && r.result.expiresAt!==entry.expiresAt) rows.put({...r.result,expiresAt:entry.expiresAt})}
      }
    },'strict'),
    purge:(id:string,signal:AbortSignal)=>write(['rows','chunks','manifests','deadlines'],signal,t=>{
      const rows=t.objectStore('rows'),get=rows.index('message').get(id)
      t.objectStore('deadlines').delete(id)
      get.onsuccess=()=>{
        if (!get.result) return
        const key=get.result.key
        rows.delete(key);t.objectStore('chunks').delete(range(key));t.objectStore('manifests').delete(key)
      }
    }),
    list:():Promise<RecordRow[]>=>request(rows().getAll()),
    hashes:(key:string):Promise<ArrayBuffer|undefined>=>request(db.transaction('manifests').objectStore('manifests').get(key)),
    // Outbox identity, manifest and content appear atomically, including on quota failure or reload.
    saveFile:(row:RecordRow,file:Blob,hashes:ArrayBuffer,signal:AbortSignal,replace=false)=>
      write(['rows','chunks','manifests'],signal,t=>{
        const store=t.objectStore('rows'), chunks=t.objectStore('chunks')
        const save=()=>{
          t.objectStore('manifests').put(hashes,row.key)
          let n=0
          const putNext=()=>{
            if (n===count(file.size)) return
            const i=n++
            chunks.put(file.slice(i*CHUNK,(i+1)*CHUNK),[row.key,i]).onsuccess=putNext
          }
          putNext()
        }
        if (!replace) { store.add(row); save(); return }
        const get=store.get(row.key)
        get.onsuccess=()=>{
          if (!get.result) { t.abort();return }
          store.put({...get.result,next:count(file.size),complete:true});save()
        }
      },'strict'),
    create:(row:RecordRow,signal:AbortSignal)=>write(['rows'],signal,t=>{t.objectStore('rows').add(row)}),
    remove:(key:string,signal:AbortSignal,onlyUnposted=false)=>write(['rows','chunks','manifests'],signal,t=>{
      const rows=t.objectStore('rows')
      const erase=()=>{rows.delete(key);t.objectStore('chunks').delete(range(key));t.objectStore('manifests').delete(key)}
      if (!onlyUnposted) {erase();return}
      const get=rows.get(key)
      get.onsuccess=()=>{if (get.result && !get.result.messageId) erase()}

    }),
    // Store the authenticated manifest, repairing a missing/corrupt tail if needed.
    prefix:(key:string,oldNext:number,next:number,hashes:ArrayBuffer,signal:AbortSignal)=>
      write(['rows','chunks','manifests'],signal,t=>{
        const rows=t.objectStore('rows'), get=rows.get(key)
        get.onsuccess=()=>{
          const row:RecordRow|undefined=get.result
          if (!row || row.complete || row.next!==oldNext) {t.abort();return}
          if (oldNext!==next) {
            t.objectStore('chunks').delete(IDBKeyRange.bound([key,next],[key,MAX_CHUNKS]))
            row.next=next;rows.put(row)
          }
          t.objectStore('manifests').put(hashes,key)
        }
      }),
    rewind:(key:string,oldNext:number,next:number,signal:AbortSignal)=>write(['rows','chunks'],signal,t=>{
      const rows=t.objectStore('rows'),get=rows.get(key)
      get.onsuccess=()=>{
        if (!get.result || get.result.next!==oldNext) return
        t.objectStore('chunks').delete(IDBKeyRange.bound([key,next],[key,MAX_CHUNKS]))
        rows.put({...get.result,next,complete:false})
      }
    }),
    // The caller has authenticated the manifest root and verified this chunk. Never resurrect a deleted row.
    append:(key:string,n:number,blob:Blob,signal:AbortSignal)=>write(['rows','chunks'],signal,t=>{
      const store=t.objectStore('rows'), get=store.get(key)
      get.onsuccess=()=>{
        const row:RecordRow|undefined=get.result
        if (!row || row.next!==n || row.complete) {t.abort();return}
        t.objectStore('chunks').put(blob,[key,n]); row.next++
        store.put(row) // complete only after the persisted-byte scan and delivery confirmation
      }
    }),
    blob:async (row:RecordRow,signal:AbortSignal)=>{
      if (!row.complete) return null
      const parts:Blob[]=[]
      for (let n=0;n<count(row.sizeBytes);n++) {
        signal.throwIfAborted()
        const part=await chunk(row.key,n)
        if (!part || part.size!==Math.min(CHUNK,row.sizeBytes-n*CHUNK)) return null
        parts.push(part)
      }
      return new Blob(parts,{type:row.mimeType})
    },
  }
}
export type DeviceStore = Awaited<ReturnType<typeof openStore>>
