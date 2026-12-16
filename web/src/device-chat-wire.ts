import { CHUNK, count, hash, hex, space, type DeviceStore, type RecordRow } from './device-chat-store.ts'

export const FRAME = 16 * 1024
export async function localSdp(pc:RTCPeerConnection, description:RTCSessionDescriptionInit, signal:AbortSignal) {
  await pc.setLocalDescription(description)
  if (pc.iceGatheringState !== 'complete') await new Promise<void>((resolve,reject)=>{
    function finish() {
      pc.removeEventListener('icegatheringstatechange',change); signal.removeEventListener('abort',cancel)
    }
    function cancel() {finish();reject(signal.reason)}
    function change() {if (pc.iceGatheringState==='complete') {finish();resolve()}}
    pc.addEventListener('icegatheringstatechange',change); signal.addEventListener('abort',cancel)
    if (signal.aborted) cancel(); else change()
  })
  signal.throwIfAborted()
  return pc.localDescription!.sdp
}

interface Transfer {
  row:RecordRow; db:DeviceStore; signal:AbortSignal; sending:boolean
  touch:()=>void; progress:(n:number)=>void; finish:()=>void; fail:(error:unknown)=>void
}
// Reliable, ordered channel. Receiver grants exactly one manifest frame or one chunk of credit.
// A c:N request acknowledges a durable verified prefix, not bytes merely buffered in memory.
export function bindWire(dc:RTCDataChannel,{row,db,signal,sending,touch,progress,finish,fail}:Transfer) {
  dc.binaryType='arraybuffer'
  const total=count(row.sizeBytes), hashBytes=32*total
  let hashes=new Uint8Array(0), pos=0, n=row.next, offset=0
  let buffer=new Uint8Array(0), busy=false, opened=false, manifestReady=false
  const send=(message:string|ArrayBuffer)=>{
    signal.throwIfAborted()
    if (dc.readyState!=='open' || dc.bufferedAmount>2*CHUNK) throw Error('传输缓冲区已满')
    if (typeof message==='string') dc.send(message); else dc.send(message)
  }
  function needChunk() {
    buffer=new Uint8Array(Math.min(CHUNK,row.sizeBytes-n*CHUNK));offset=0;send('c:'+n)
  }
  async function receiveManifest() {
    if (pos<hashBytes) {send('m:'+pos);return}
    if (hex(await hash(hashes))!==row.digest) throw Error('文件清单校验失败')
    // Never advertise progress beyond the first missing or corrupt local chunk.
    // The normal path is contiguous because append atomically commits the Blob and cursor.
    for (let i=0;i<n;i++) {
      signal.throwIfAborted();touch()
      const part=await db.chunk(row.key,i)
      if (!part || part.size!==Math.min(CHUNK,row.sizeBytes-i*CHUNK) ||
          !(new Uint8Array(await hash(await part.arrayBuffer()))).every((b,j)=>hashes[32*i+j]===b)) {
        n=i;break
      }
    }
    await space(Math.max(0,row.sizeBytes-n*CHUNK)+hashBytes)
    await db.prefix(row.key,row.next,n,hashes.buffer,signal)
    manifestReady=true
    needChunk()
  }
  async function open() {
    if (opened) return
    opened=true;touch()
    if (!sending) {hashes=new Uint8Array(hashBytes);await receiveManifest()}
  }
  async function receive(frame:unknown) {
    if (!(frame instanceof ArrayBuffer) || !frame.byteLength || frame.byteLength>FRAME) throw Error('传输帧无效')
    if (!manifestReady) {
      if (frame.byteLength!==Math.min(FRAME,hashBytes-pos)) throw Error('清单帧大小无效')
      hashes.set(new Uint8Array(frame),pos);pos+=frame.byteLength
      await receiveManifest();return
    }
    if (frame.byteLength>buffer.length-offset) throw Error('分片长度无效')
    buffer.set(new Uint8Array(frame),offset);offset+=frame.byteLength
    if (offset!==buffer.length) return
    const digest=new Uint8Array(await hash(buffer))
    if (!digest.every((b,i)=>hashes[32*n+i]===b)) throw Error('分片校验失败')
    await db.append(row.key,n,new Blob([buffer]),signal)
    progress(++n)
    if (n===total) finish();else needChunk()
  }
  let lastChunk:number|undefined
  async function respond(frame:unknown) {
    if (typeof frame!=='string' || frame.length>16 || !/^[mc]:(0|[1-9]\d*)$/.test(frame)) throw Error('传输请求无效')
    const i=Number(frame.slice(2))
    if (frame[0]==='m') {
      if (i!==pos || pos>=hashBytes) throw Error('清单偏移无效')
      if (!hashes.length) {
        const saved=await db.hashes(row.key)
        if (!saved || saved.byteLength!==hashBytes) throw Error('请重新选择文件')
        hashes=new Uint8Array(saved)
      }
      const part=hashes.slice(pos,pos+FRAME);pos+=part.length;send(part.buffer);return
    }
    if (pos!==hashBytes || i>=total || (lastChunk!==undefined && i!==lastChunk+1)) throw Error('分片索引无效')
    lastChunk=i
    const part=await db.chunk(row.key,i)
    if (!part || part.size!==Math.min(CHUNK,row.sizeBytes-i*CHUNK)) throw Error('请重新选择文件')
    const bytes=await part.arrayBuffer()
    for (let j=0;j<bytes.byteLength;j+=FRAME) send(bytes.slice(j,j+FRAME))
    progress(i+1)
  }
  dc.onopen=()=>{void open().catch(fail)}
  dc.onmessage=e=>{
    if (signal.aborted) return
    if (busy) {fail(Error('收到非预期的传输帧'));return}
    busy=true;touch()
    void (sending ? respond(e.data) : receive(e.data)).catch(fail).finally(()=>{busy=false})
  }
  dc.onerror=()=>fail(Error('传输连接出错'))
  dc.onclose=()=>fail(Error('等待设备重新连接'))
  if (dc.readyState==='open') void open().catch(fail)
}
