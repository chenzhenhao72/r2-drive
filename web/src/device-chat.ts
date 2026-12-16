import { ref } from 'vue'
import { BurnClock } from './device-chat-clock.ts'
import { createJournal, withDeadline } from './device-chat-diagnostics.ts'
import { ApiError, createApi } from './api.ts'
import { inferMimeType } from './upload.ts'
import { chatMessagesPath } from './chat.ts'
import { count, manifest, openStore, space, proveStored, DamagedChunk, type DeviceStore, type Item, type RecordRow } from './device-chat-store.ts'
import { bindWire, localSdp } from './device-chat-wire.ts'

const BASE='/api/chat/device', POLL=2000, SWEEP=20_000, MAX_PEERS=4
type Signal = {messageId:string;fromDevice:string;type:'hello'|'offer'|'answer';sdp?:string}
type Visibility = {id:string;expiresAt:string|null;deliveredAt?:string|null}
type Peer = {pc:RTCPeerConnection; remote:string; close:()=>void}
type Life = ReturnType<typeof session>
function session(user:string) {
  const abort=new AbortController()
  return {
    abort, signal:abort.signal, api:createApi(), device:crypto.randomUUID(), db:openStore(user),
    pending:new Map<string,Item>(), peers:new Map<string,Peer>(), posting:new Map<string,Promise<void>>(),
    clock:new BurnClock(), expiry:new Map<string,{at:number;observed:number;timer?:ReturnType<typeof setTimeout>}>(),
    blocked:new Set<string>(), hello:new Map<string,number>(), statuses:new Map<string,string>(),
    timer:undefined as ReturnType<typeof setTimeout>|undefined, sweep:0, ready:false,
    polling:false, wakeRequested:false, wake:undefined as (()=>void)|undefined, retries:new Map<string,Promise<void>>(), csrfBound:false, deferred:[] as Signal[], started:Promise.resolve(),
  }
}
function metadata(row:Item|RecordRow) {
  return {name:row.name,mimeType:row.mimeType,sizeBytes:row.sizeBytes,digest:row.digest}
}

/**
 * App/session-owned (not chat-view-owned). Call start ONLY for an authenticated
 * v2-enabled session; stop on account change/disable. Construction has no side effects.
 * The caller owns and revokes every successful fileUrl.
 */
export function createDeviceChat(userId:string) {
  if (!userId) throw Error('缺少用户身份')
  const revision=ref(0), error=ref(''), journal=createJournal()
  let current:Life|undefined
  function statusOf(s:Life,id:string,value:string) {
    if (current===s && s.statuses.get(id)!==value) {s.statuses.set(id,value);revision.value++}
  }
  async function active() {
    const s=current
    if (s && !s.ready) await s.started
    if (!s?.ready || s!==current) throw Error('设备聊天未就绪')
    return s
  }
  function stop() {
    const s=current
    if (!s) return
    current=undefined;s.abort.abort()
    clearTimeout(s.timer)
    for (const {timer} of s.expiry.values()) clearTimeout(timer)
    for (const p of s.peers.values()) p.close()
    void s.db.then(db=>db.close()).catch(()=>{})
    revision.value++
  }
  // A separate, session-bound CSRF token protects this outbox if the login
  // cookie changes in another tab. Do not refresh the token for a different user.
  function requireActor(s:Life,actorId:unknown) {
    s.signal.throwIfAborted()
    if (actorId!==userId) {
      error.value='登录身份已变更';stop();throw Error(error.value)
    }
  }
  function get<T>(s:Life,path:string) {
    return withDeadline(s.signal,signal=>s.api.request<T>(path,{signal}))
  }
  async function bindCsrf(s:Life) {
    const me=await get<{user:{id:string}|null;csrfToken:string|null}>(s,'/api/auth/me')
    requireActor(s,me.user?.id)
    if (!me.csrfToken) {stop();throw Error('缺少会话校验令牌')}
    s.api.setCsrfToken(me.csrfToken);s.csrfBound=true
  }
  async function mailbox(s:Life) {
    const result=await get<{actorId:string;serverTime:string;signals:Signal[];iceServers:RTCIceServer[]}>(s,BASE+'/signals?device='+s.device)
    requireActor(s,result.actorId)
    await syncClock(s,await s.db,result.serverTime)
    return result
  }
  function post<T>(s:Life,path:string,body?:unknown,signal=s.signal) {
    return withDeadline(signal,deadline=>s.api.request<T>(path,{method:'POST',body,signal:deadline}))
  }
  async function forget(s:Life,db:DeviceStore,id:string) {
    s.peers.get(id)?.close();s.pending.delete(id);s.blocked.delete(id);s.hello.delete(id)
    clearTimeout(s.expiry.get(id)?.timer);s.expiry.delete(id)
    await db.purge(id,s.signal)
    if (s.statuses.delete(id)) revision.value++
  }
  async function reapDue(s:Life,db:DeviceStore) {
    for (const [id,deadline] of s.expiry) if (deadline.at<=s.clock.now()) await forget(s,db,id)
  }
  // A fresh sample may jump ahead after an offline reload or suspended tab.
  // Shorten outstanding monotonic timers even if no /available call follows.
  async function syncClock(s:Life,db:DeviceStore,stamp:string|number) {
    s.signal.throwIfAborted()
    const before=s.clock.now(),observed=s.clock.observe(stamp)
    await reapDue(s,db)
    if (s.clock.now()-before>100)
      for (const [id,d] of s.expiry) arm(s,db,id,d.at,d.observed)
    return observed
  }
  function arm(s:Life,db:DeviceStore,id:string,at:number,observed:number) {
    if (s.signal.aborted) return
    const previous=s.expiry.get(id)
    if (previous && previous.observed>observed) return
    clearTimeout(previous?.timer)
    const entry:{at:number;observed:number;timer?:ReturnType<typeof setTimeout>}={at,observed}
    s.expiry.set(id,entry)
    const check=()=>{
      if (s.signal.aborted || s.expiry.get(id)!==entry) return
      const left=at-s.clock.now()
      if (left<=0) {void journal.try('expiry',()=>forget(s,db,id)).catch(()=>{});return}
      entry.timer=setTimeout(check,Math.min(left,2**31-1))
    }
    // Even an already-due deadline is scheduled after the current stack.
    entry.timer=setTimeout(check,Math.max(0,Math.min(at-s.clock.now(),2**31-1)))
  }
  async function keepDeadline(s:Life,db:DeviceStore,id:string,expiresAt:string,observed:number) {
    const at=Date.parse(expiresAt)
    if (!Number.isFinite(at)) throw Error('无效的焚毁时间')
    const prior=s.expiry.get(id)
    if (prior && observed<prior.observed) return
    await db.remember({id,expiresAt,serverTime:observed},s.signal)
    s.signal.throwIfAborted()
    arm(s,db,id,at,observed)
    if (at<=s.clock.now()) await reapDue(s,db)
  }
  async function rememberExpiry(id:string,expiresAt:string|null,serverTime:string|number) {
    const s=current
    if (!s || !expiresAt) return
    const db=await s.db,observed=await syncClock(s,db,serverTime)
    await keepDeadline(s,db,id,expiresAt,observed)
  }
  async function available(s:Life,db:DeviceStore,ids:string[]) {
    const allowed=new Map<string,Visibility>()
    for (let i=0;i<ids.length;i+=100) {
      const batch=ids.slice(i,i+100)
      const {items,unavailable=[],serverTime}=await post<{items:Visibility[];unavailable?:string[];serverTime:string}>(s,BASE+'/available',{ids:batch})
      s.signal.throwIfAborted()
      // Validate before deleting anything. A malformed response or failed HTTP request
      // is not an authoritative empty visibility set.
      const timestamp=(v:unknown)=>v===null || (typeof v==='string' && Number.isFinite(Date.parse(v)))
      if (!Array.isArray(unavailable) || !unavailable.every(id=>batch.includes(id)) ||
          !Array.isArray(items) || !items.every(x=>x && batch.includes(x.id) && !unavailable.includes(x.id) &&
          timestamp(x.expiresAt) && timestamp(x.deliveredAt??null))) throw Error('可用文件响应无效')
      const observed=await syncClock(s,db,serverTime)
      const visible=new Map(items.map(x=>[x.id,x]))
      for (const id of batch) {
        if (unavailable.includes(id)) {
          s.peers.get(id)?.close();s.pending.delete(id);s.hello.delete(id);s.blocked.add(id)
          statusOf(s,id,'暂不可用')
          continue
        }
        s.blocked.delete(id)
        const item=visible.get(id)
        if (!item || s.clock.expired(item.expiresAt) || (s.expiry.get(id)?.at??Infinity)<=s.clock.now()) {await forget(s,db,id);continue}
        // A delayed pre-read response with a null expiry must not cancel an
        // immutable deadline already learned from the read receipt.
        if (item.expiresAt) await keepDeadline(s,db,id,item.expiresAt,observed)
        allowed.set(id,item)
        if (item.deliveredAt) {
          s.peers.get(id)?.close();s.pending.delete(id);s.hello.delete(id)
        }
        const row=await db.byId(id)
        if (item.deliveredAt && !row?.complete) statusOf(s,id,'当前设备没有此文件')
        if (row && item.deliveredAt && item.deliveredAt!==row.deliveredAt) {
          await db.update(row.key,s.signal,r=>{
            if (item.deliveredAt) r.deliveredAt=item.deliveredAt
          })
        }
      }
    }
    return allowed
  }
  function publish(s:Life,db:DeviceStore,row:RecordRow) {
    const prior=s.posting.get(row.key)
    if (prior) return prior
    const work=(async()=>{
      // Upgrade a pre-commitment outbox entry without changing its clientId.
      const receiptCommitment=row.receiptCommitment??(await proveStored(db,row,s.signal)).receiptCommitment
      const result=await post<{id:string}>(s,chatMessagesPath(row.conversationId),{
        clientId:row.key,device:{...metadata(row),receiptCommitment},burnAfterSeconds:row.burnAfterSeconds,
      })
      if (!result?.id) throw Error('消息标识无效')
      await db.update(row.key,s.signal,r=>{r.messageId=result.id})
      statusOf(s,result.id,'本机可用')
    })().catch(async e=>{
      if (e instanceof ApiError && e.status>=400 && e.status<500 && ![401,408,425,429].includes(e.status)) {
        if (e.status===403) {
          // A switch of login cookie must not destroy a durable draft. Recheck
          // the lightweight actor envelope, retaining signals consumed by this GET.
          const box=await mailbox(s)
          s.deferred=[...s.deferred,...box.signals].slice(-32)
          if (/请求校验失败/.test(e.message)) {error.value=e.message;stop();throw e}
        }
        await db.remove(row.key,s.signal,true)
        error.value=row.name+'：'+e.message
        revision.value++
      }
      throw e
    }).finally(()=>s.posting.delete(row.key))
    s.posting.set(row.key,work);return work
  }
  async function receipt(s:Life,db:DeviceStore,row:RecordRow) {
    const id=row.messageId!
    let proof:string
    try {({proof}=await proveStored(db,row,s.signal))}
    catch (e) {
      if (e instanceof DamagedChunk) {
        await db.rewind(row.key,row.next,e.index,s.signal)
        statusOf(s,id,'本机分片损坏，等待重新接收')
      }
      throw e
    }
    const result=row.deliveredAt ? {deliveredAt:row.deliveredAt} :
      await post<{deliveredAt:string}>(s,chatMessagesPath(row.conversationId)+'/'+encodeURIComponent(id)+'/delivered',{proof})
    await db.update(row.key,s.signal,r=>{
      r.complete=true;r.deliveredAt=result.deliveredAt??new Date(s.clock.now()).toISOString()
    })
    statusOf(s,id,'已接收')
  }
  function signal(s:Life,id:string,type:Signal['type'],toDevice?:string,sdp?:string,cancel=s.signal) {
    return post(s,BASE+'/signals',{device:s.device,messageId:id,type,toDevice,sdp},cancel)
  }
  async function negotiate(s:Life,db:DeviceStore,msg:Signal,iceServers:RTCIceServer[]) {
    const id=msg.messageId,item=s.pending.get(id),remote=msg.fromDevice
    if (!item || !remote || remote===s.device) return
    const existing=s.peers.get(id), sending=item.senderId===userId
    if (msg.type==='answer') {
      if (sending && existing?.remote===remote && msg.sdp && existing.pc.signalingState==='have-local-offer') {
        try { await existing.pc.setRemoteDescription({type:'answer',sdp:msg.sdp}) } catch { existing.close() }
      }
      return
    }
    if (existing || s.peers.size>=MAX_PEERS || (sending ? msg.type!=='hello' : msg.type!=='offer' || !msg.sdp)) return
    const row=await db.byId(id)
    if (!row || s.clock.expired(row.expiresAt) || row.digest!==item.digest || (sending ? !row.complete : row.next===count(row.sizeBytes))) return
    s.signal.throwIfAborted()
    // Recheck after the IDB await: simultaneous hellos may have raced this lookup.
    if (!s.pending.has(id) || s.peers.has(id) || s.peers.size>=MAX_PEERS) return
    const pc=new RTCPeerConnection({iceServers}), cancel=new AbortController()
    let timer:ReturnType<typeof setTimeout>, channel:RTCDataChannel|undefined
    const close=()=>{
      if (cancel.signal.aborted) return
      cancel.abort();clearTimeout(timer);s.peers.delete(id)
      if (channel) {channel.onclose=null;channel.onerror=null;channel.close()}
      pc.close()
    }
    const fail=(e:unknown)=>{
      if (cancel.signal.aborted) return
      close();statusOf(s,id,e instanceof Error ? e.message : '等待重试')
      if (sending && e instanceof Error && e.message==='请重新选择文件')
        void db.update(row.key,s.signal,r=>{r.complete=false}).catch(()=>{})
    }
    const touch=()=>{clearTimeout(timer);timer=setTimeout(()=>fail(Error('连接超时，等待重试')),60_000)}
    s.peers.set(id,{pc,close,remote});touch()
    pc.onconnectionstatechange=()=>{if (['failed','disconnected'].includes(pc.connectionState)) fail(Error('等待设备重新连接'))}
    const bind=(dc:RTCDataChannel)=>{
      if (channel || dc.label!=='device-file-v2' || cancel.signal.aborted) {dc.close();return}
      channel=dc
      bindWire(dc,{row,db,sending,signal:cancel.signal,touch,fail,
        progress:n=>statusOf(s,id,(sending?'发送中 ':'接收中 ')+Math.floor(100*n/count(row.sizeBytes))+'%'),
        finish:()=>{close();statusOf(s,id,'接收完成，等待确认')}, // receipt retried from durable state by poll
      })
    }
    try {
      if (sending) bind(pc.createDataChannel('device-file-v2',{ordered:true}))
      else {pc.ondatachannel=e=>bind(e.channel);await pc.setRemoteDescription({type:'offer',sdp:msg.sdp})}
      const type=sending?'offer':'answer'
      const sdp=await localSdp(pc,sending?await pc.createOffer():await pc.createAnswer(),cancel.signal)
      await signal(s,id,type,remote,sdp,cancel.signal)
    } catch (e) {fail(e)}
  }
  async function poll(s:Life) {
    const db=await s.db
    if (!s.csrfBound) await bindCsrf(s)
    // Registration, identity recheck, and TURN credential refresh share one poll.
    const box=await mailbox(s).catch(e=>{
      if (e instanceof ApiError && e.status===404 && current===s) stop()
      throw e
    })
    const {iceServers}=box, signals=s.deferred.splice(0).concat(box.signals)
    s.ready=true
    for (const row of await db.list()) {
      if (!row.messageId && row.complete && row.senderId===userId) await journal.try('outbox',()=>publish(s,db,row)).catch(()=>{})
    }
    const {items}=await get<{items:Item[]}>(s,BASE+'/pending')
    s.signal.throwIfAborted()
    const rows=await db.list()
    const ids=new Set(items.map(i=>i.id))
    const sweep=performance.now()>=s.sweep
    const check=sweep ? new Set([...ids,...s.pending.keys(),...rows.flatMap(r=>r.messageId?[r.messageId]:[])]) :
      new Set([...s.peers.keys(),...signals.map(m=>m.messageId),...items.filter(i=>!s.pending.has(i.id)).map(i=>i.id)])
    const allowed=await available(s,db,[...check])
    if (sweep) s.sweep=performance.now()+SWEEP
    // /pending is a rotating page, not a deletion feed. Keep active negotiations
    // across page boundaries. Only /available or a known expiry can erase content.
    for (const item of items) {
      if (check.has(item.id) && (!allowed.has(item.id) || allowed.get(item.id)?.deliveredAt)) continue
      s.pending.set(item.id,item)
    }
    // Serve the least recently invited peers first even when there are more
    // than four messages in one page.
    let hellos=0
    for (const item of [...s.pending.values()].sort((a,b)=>(s.hello.get(a.id)??0)-(s.hello.get(b.id)??0))) {
      let row=await db.byId(item.id)
      if (item.senderId===userId) {
        if (!row?.complete) statusOf(s,item.id,'请重新选择文件')
        continue
      }
      if (!row) {
        count(item.sizeBytes)
        if (!/^[a-f0-9]{64}$/.test(item.digest)) continue
        row={...item,key:crypto.randomUUID(),messageId:item.id,next:0,complete:false,
          expiresAt:s.expiry.has(item.id)?new Date(s.expiry.get(item.id)!.at).toISOString():null}
        await db.create(row,s.signal)
      }
      if (row.next<count(row.sizeBytes) && hellos<MAX_PEERS && !s.peers.has(item.id) && performance.now()>=(s.hello.get(item.id)??0)) {
        hellos++;await journal.try('hello',()=>signal(s,item.id,'hello')).catch(()=>{});s.hello.set(item.id,performance.now()+6000)
        const prior=s.statuses.get(item.id)
        if (!prior || ['当前设备没有此文件','正在重新连接设备','暂不可用'].includes(prior))
          statusOf(s,item.id,row.next>0?'已接收 '+Math.floor(100*row.next/count(row.sizeBytes))+'%，等待续传':'等待发送设备')
      }
    }
    for (const row of rows) {
      const id=row.messageId
      if (!id || s.blocked.has(id) || (check.has(id) && !allowed.has(id)) || s.clock.expired(row.expiresAt)) continue
      if (row.senderId!==userId && row.next===count(row.sizeBytes) && (!row.complete || !row.deliveredAt)) {
        try {await journal.try('delivery',()=>receipt(s,db,{...row,deliveredAt:allowed.get(id)?.deliveredAt??row.deliveredAt}))} catch (e) {if (!(e instanceof DamagedChunk)) statusOf(s,id,'等待确认送达')}
      } else if (row.complete && !s.peers.has(id)) {
        statusOf(s,id,row.senderId===userId ? (row.deliveredAt || allowed.get(id)?.deliveredAt ? '已送达' : '本机可用') : '已接收')
      }
    }
    for (const msg of signals) void journal.try('negotiation',()=>negotiate(s,db,msg,iceServers)).catch(()=>{})
  }
  function start() {
    if (current) return current.started
    error.value=''
    const s=current=session(userId)
    const tick=async()=>{
      if (s.signal.aborted || s.polling) return
      s.timer=undefined; s.polling=true
      try {await journal.try('poll',()=>poll(s))}
      catch (e) {
        if (s.signal.aborted) return
        if (e instanceof ApiError && (e.status===401 || e.status===403 || (!s.ready && e.status===404))) {stop();return}
      } finally {
        s.polling=false
        if (!s.signal.aborted) s.timer=setTimeout(()=>void tick(),s.wakeRequested?0:POLL)
        s.wakeRequested=false
      }
    }
    s.wake=()=>{
      if (s.signal.aborted) return
      if (s.polling) {s.wakeRequested=true;return}
      clearTimeout(s.timer);s.timer=setTimeout(()=>void tick(),0)
    }
    return s.started=(async()=>{
      try {
        const db=await s.db
        const saved=await db.deadlines()
        for (const d of saved) s.clock.observe(d.serverTime)
        for (const d of saved) arm(s,db,d.id,Date.parse(d.expiresAt),d.serverTime)
        // Legacy rows carry a date but no trusted time anchor. Never infer
        // elapsed downtime using Date.now(); wait for an authenticated sample.
        for (const r of await db.list()) if (r.messageId && r.expiresAt && !s.expiry.has(r.messageId))
          arm(s,db,r.messageId,Date.parse(r.expiresAt),-Infinity)
        await reapDue(s,db)
      } catch (e) {if (s.signal.aborted) return;error.value=e instanceof Error?e.message:'设备存储不可用';stop();return}
      return tick()
    })()
  }
  async function enqueue(conversationId:string,file:File,burnAfterSeconds?:number|null,cancel?:AbortSignal,onQueued?:()=>void) {
    cancel?.throwIfAborted()
    const s=await active(),db=await s.db
    const staging=new AbortController()
    const abort=()=>staging.abort(cancel?.aborted?cancel.reason:s.signal.reason)
    s.signal.addEventListener('abort',abort);cancel?.addEventListener('abort',abort)
    let row:RecordRow
    try {
      if (s.signal.aborted || cancel?.aborted) abort()
      staging.signal.throwIfAborted()
      await space(file.size+32*count(file.size))
      const {digest,hashes,receiptCommitment}=await manifest(file,staging.signal)
      row={key:crypto.randomUUID(),senderId:userId,conversationId,name:file.name,
        mimeType:inferMimeType(file)||'application/octet-stream',sizeBytes:file.size,digest,receiptCommitment,burnAfterSeconds,
        deliveredAt:null,next:count(file.size),complete:true}
      await db.saveFile(row,file,hashes,staging.signal)
    } finally {
      s.signal.removeEventListener('abort',abort);cancel?.removeEventListener('abort',abort)
    }
    // The IDB transaction completed. From this line on, UI cancellation has
    // no effect, even inside onQueued or while the metadata POST is pending.
    if (onQueued) await journal.try('queued-callback',async()=>{onQueued()}).catch(()=>{})
    // A transient POST failure leaves an accepted local queue entry, not a reason
    // for the UI to enqueue another copy with a different idempotency key.
    await publish(s,db,row).catch(e=>{
      if (s.signal.aborted || (e instanceof ApiError && e.status<500 && ![408,425,429].includes(e.status))) throw e
    })
  }
  async function retryTransfer(id:string):Promise<void> {
    const s=await active(), prior=s.retries.get(id)
    if (prior) return prior
    const work=(async()=>{
      const db=await s.db
      const item=(await available(s,db,[id])).get(id)
      if (!item) throw Error('附件已失效或暂不可用')
      if (item.deliveredAt) {
        const row=await db.byId(id)
        if (!row?.complete) throw Error('原件已送达其他设备，此设备没有副本')
        return
      }
      s.signal.throwIfAborted()
      const peer=s.peers.get(id)
      // Never discard committed chunks or restart a channel already moving bytes.
      if (peer?.pc.connectionState==='connected') return
      peer?.close()
      s.hello.delete(id);s.sweep=0
      statusOf(s,id,'正在重新连接设备')
      s.wake?.()
    })().finally(()=>s.retries.delete(id))
    s.retries.set(id,work)
    return work
  }
  async function fileUrl(messageId:string):Promise<string|null> {
    const s=current
    if (!s?.ready) return null
    try {
      const db=await s.db,row=await db.byId(messageId)
      if (!row?.complete || (row.senderId!==userId && !row.deliveredAt)) {
        if (!s.blocked.has(messageId) && !s.pending.has(messageId)) statusOf(s,messageId,'当前设备没有此文件')
        return null
      }
      if (!(await available(s,db,[messageId])).has(messageId)) {
        if (!s.blocked.has(messageId)) statusOf(s,messageId,'附件已失效')
        return null
      }
      const blob=await db.blob(row,s.signal)
      s.signal.throwIfAborted()
      if (!blob) {
        await db.update(row.key,s.signal,r=>{r.complete=false})
        statusOf(s,messageId,row.senderId===userId?'请重新选择文件':'当前设备没有此文件')
      }
      if (!blob || !await db.byId(messageId) || s.blocked.has(messageId) || (s.expiry.get(messageId)?.at ?? Infinity)<=s.clock.now()) return null
      s.signal.throwIfAborted()
      return URL.createObjectURL(blob)
    } catch {
      statusOf(s,messageId,'暂不可用')
      return null
    }
  }
  async function reselect(messageId:string,file:File) {
    const s=await active(),db=await s.db
    if (!(await available(s,db,[messageId])).has(messageId)) throw Error('消息已失效')
    const old=await db.byId(messageId), item=old??s.pending.get(messageId)
    if (!item || item.senderId!==userId || file.size!==item.sizeBytes) throw Error('文件不匹配')
    await space(file.size+32*count(file.size))
    const {digest,hashes}=await manifest(file,s.signal)
    if (digest!==item.digest) throw Error('文件摘要不匹配')
    const row:RecordRow={...item,messageId,key:old?.key??crypto.randomUUID(),next:count(file.size),complete:true}
    if (!(await available(s,db,[messageId])).has(messageId)) throw Error('消息已失效')
    await db.saveFile(row,file,hashes,s.signal,!!old)
    statusOf(s,messageId,'本机可用')
  }
  return {start,stop,enqueue,fileUrl,retryTransfer,reselect,rememberExpiry,revision,error,journal,status:(id:string)=>{
    // Allow computed renderers to track status() directly as well as revision.
    void revision.value
    return current?.statuses.get(id)??''
  }}
}
