// Ephemeral negotiation only. Binary attachment content is never accepted here.
import { createHmac } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import { requireUser } from './auth'
import { chatV2For } from './chat'

const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v)
const base = '/api/chat/device'
type Signal = { messageId: string; fromDevice: string; type: 'hello'|'offer'|'answer'; sdp?: string }
type Endpoint = { owner: string; session: string; until: number; queue: Signal[]; since: number; sent: number }
type Allowed = {id: string; sender_id: string; peer: string; peer_name: string; expires_at: Date|null; delivered_at:Date|null; peer_active:boolean}
const visible = `SELECT m.id,m.sender_id,m.expires_at,m.delivered_at,peer.id AS peer,peer.username AS peer_name, (peer.status='ACTIVE' AND NOT peer.permission_pending) AS peer_active
  FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id AND c.state='accepted'
  JOIN chat_members me ON me.conversation_id=c.id AND me.user_id=$1
  JOIN users peer ON peer.id=CASE WHEN c.user_low=me.user_id THEN c.user_high ELSE c.user_low END
  JOIN chat_members them ON them.conversation_id=c.id AND them.user_id=peer.id
  WHERE m.device_digest IS NOT NULL AND m.seq>me.cleared_through
    AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())`
const pending = visible+" AND peer.status='ACTIVE' AND NOT peer.permission_pending AND m.seq>them.cleared_through AND m.delivered_at IS NULL"
export function turnIceServers(user: string, now = Date.now()) {
  const urls = (process.env.CHAT_TURN_URLS||'').split(',').map(s=>s.trim()).filter(Boolean)
  const secret = process.env.CHAT_TURN_SECRET
  if (!urls.length || !secret || secret.length<32 || urls.some(s=>!/^turns?:[a-z0-9.[\]:-]+(?:\?transport=(?:tcp|udp))?$/i.test(s))) return []
  const username = Math.floor(now/1000+600)+':'+user
  return [{urls, username, credential:createHmac('sha1',secret).update(username).digest('base64')}]
}

export function registerDeviceSignals(app: FastifyInstance, db: Pool) {
  const endpoints = new Map<string,Endpoint>()
  const sweep = () => { const now=Date.now(); for (const [k,p] of endpoints) if(p.until<=now) endpoints.delete(k) }
  const timer=setInterval(sweep,30_000); timer.unref()
  app.addHook('onClose',async()=>{clearInterval(timer);endpoints.clear()})
  function allowed(req: FastifyRequest,reply: FastifyReply) {
    const user=requireUser(req,reply)
    if(user && !chatV2For(user.username)){reply.code(404).send({error:'设备聊天未开启'});return null}
    return user
  }
  app.post(base+'/available',{bodyLimit:8*1024},async(req,reply)=>{
    const user=allowed(req,reply); if(!user)return
    const ids=(req.body as {ids?:unknown}|null)?.ids
    if(!Array.isArray(ids)||ids.length>100||!ids.every(uuid))return reply.code(400).send({error:'无效消息列表'})
    const result=await db.query<Allowed>(visible+' AND m.id=ANY($2::uuid[])',[user.id,ids])
    return {serverTime:new Date().toISOString(),items:result.rows.filter(r=>r.peer_active).map(r=>({id:r.id,expiresAt:r.expires_at,deliveredAt:r.delivered_at})),
      unavailable:result.rows.filter(r=>!r.peer_active).map(r=>r.id)}
  })
  app.get(base+'/signals',async(req,reply)=>{
    const user=allowed(req,reply); if(!user)return
    const {device}=req.query as {device?:string}
    if(!uuid(device))return reply.code(400).send({error:'无效设备标识'})
    const key=user.id+':'+device
    sweep()
    let p=endpoints.get(key)
    if(p && p.session!==req.authSessionId){endpoints.delete(key);p=undefined}
    if(!p){
      if(endpoints.size>=256||[...endpoints.values()].filter(e=>e.owner===user.id).length>=12)
        return reply.code(429).send({error:'在线设备过多'})
      p={owner:user.id,session:req.authSessionId!,until:0,queue:[],since:Date.now(),sent:0}
      endpoints.set(key,p)
    }
    p.until=Date.now()+90_000
    const queued=p.queue.splice(0)
    let signals:Signal[]=[]
    if(queued.length){
      const permitted=new Set((await db.query<Allowed>(pending+' AND m.id=ANY($2::uuid[])',[user.id,queued.map(s=>s.messageId)])).rows.filter(r=>chatV2For(r.peer_name)).map(r=>r.id))
      signals=queued.filter(s=>permitted.has(s.messageId))
    }
    // TURN credentials only for participants with a pending device transfer.
    const hasTransfer=signals.length || (process.env.CHAT_TURN_SECRET && (await db.query(pending+' AND ($2 OR peer.username=ANY($3::text[])) LIMIT 1',
      [user.id,process.env.CHAT_V2_ENABLED==='true',(process.env.CHAT_V2_USERS||'').split(',').map(x=>x.trim())])).rowCount)
    return {serverTime:new Date().toISOString(),actorId:user.id,signals,iceServers:hasTransfer?turnIceServers(user.id):[]}
  })
  app.post(base+'/signals',{bodyLimit:24*1024},async(req,reply)=>{
    const user=allowed(req,reply); if(!user)return
    const data=req.body as Partial<Signal>&{device?:string;toDevice?:string}|null
    if(!data||typeof data!=='object'||Object.keys(data).some(k=>!['device','toDevice','messageId','type','sdp'].includes(k)))
      return reply.code(400).send({error:'无效信令'})
    const {device,toDevice,messageId,type,sdp}=data
    if(!uuid(device)||!uuid(messageId)||!['hello','offer','answer'].includes(type||'')||
        (type==='hello' ? sdp!==undefined||toDevice!==undefined : !uuid(toDevice)||typeof sdp!=='string'||sdp.length>16000||
          !sdp.startsWith('v=0')||!/^m=application .*SCTP/m.test(sdp)))
      return reply.code(400).send({error:'无效信令'})
    const from=endpoints.get(user.id+':'+device), now=Date.now()
    if(!from || from.until<=now || from.session!==req.authSessionId) return reply.code(409).send({error:'设备需要重新连接'})
    if(now-from.since>=60000){from.since=now;from.sent=0}
    if(++from.sent>180)return reply.code(429).send({error:'信令发送过快'})
    const row=(await db.query<Allowed>(pending+' AND m.id=$2',[user.id,messageId])).rows[0]
    if(!row||!chatV2For(row.peer_name)||((type==='offer')!==(user.id===row.sender_id)))
      return reply.code(404).send({error:'传输不存在'})
    for(const [key,peer] of endpoints){
      if(peer.owner!==row.peer||peer.until<=now||toDevice && key!==row.peer+':'+toDevice)continue
      peer.queue=peer.queue.filter(s=>!(s.messageId===messageId && s.fromDevice===device && s.type===type))
      if(peer.queue.length>=12)peer.queue.shift()
      peer.queue.push({messageId,fromDevice:device,type:type!,...(type==='hello'?{}:{sdp})})
    }
    return {ok:true}
  })
}
