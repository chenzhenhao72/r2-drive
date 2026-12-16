import { test, expect, type Browser, type BrowserContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const base = '/api/chat'
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082','hex')
const movie = readFileSync('e2e/fixtures/video.mp4')

async function account(browser:Browser, username:'admin'|'demo'|'outsider', context?: BrowserContext) {
  const ctx=context ?? await browser.newContext({baseURL:'http://127.0.0.1:4179'})
  const password=({admin:'Admin',demo:'Demo',outsider:'Outsider'})[username]+'-Fixture-2026!'
  const login=await ctx.request.post('/api/auth/login',{data:{username,password}})
  expect(login.status()).toBe(200)
  const {csrfToken}=await login.json()
  const send = (url:string, data?:unknown) => ctx.request.post(url,{data,headers:{'x-csrf-token':csrfToken}})
  return {ctx,send}
}

async function ensureFriendship(a:Awaited<ReturnType<typeof account>>,b:Awaited<ReturnType<typeof account>>) {
  const roster=await (await a.ctx.request.get(base+'/friends')).json()
  expect(roster.uploadsEnabled).toBe(true)
  const prior=roster.friends.find((friend:{username:string})=>friend.username==='demo')?.conversationId as string | undefined
  if (prior) return prior
  const invitation=await a.send(base+'/requests',{username:'demo'})
  expect(invitation.status()).toBe(200)
  const {id}=await invitation.json() as {id:string}
  expect((await b.send(base+'/requests/'+id+'/respond',{accept:true})).status()).toBe(200)
  return id
}

test('private Range, cross-session clear and permanent expiry do not affect drive originals', async ({browser}) => {
  const a=await account(browser,'admin'), b=await account(browser,'demo'), other=await account(browser,'outsider'), a2=await account(browser,'admin')
  try {
    const id=await ensureFriendship(a,b)
    const convo=base+'/conversations/'+id
    const sendMessage=async(user:typeof a, body:object) => {
      const result=await user.send(convo+'/messages',{clientId:randomUUID(),...body})
      expect(result.status(),await result.text()).toBe(200)
      return result.json()
    }
    const filename='chat-original-'+randomUUID()+'.png'
    const driveTask=await a.send('/api/uploads',{filename,mimeType:'image/png',sizeBytes:png.length,parentId:null})
    expect(driveTask.status()).toBe(200)
    const {id:driveId}=await driveTask.json()
    const driveSign=await a.send('/api/uploads/'+driveId+'/parts',{partNumbers:[1]})
    const drivePut=await a.ctx.request.put((await driveSign.json()).parts[0].url,{data:png})
    expect(drivePut.status()).toBe(200)
    const driveDone=await a.send('/api/uploads/'+driveId+'/complete',{parts:[{partNumber:1,eTag:drivePut.headers().etag}]})
    expect(driveDone.status()).toBe(200)
    const {item:{id:nodeId}}=await driveDone.json()
    const drivePage=await a.ctx.newPage()
    await drivePage.goto('/')
    const driveCard=drivePage.locator('article').filter({has:drivePage.getByRole('button',{name:'预览 '+filename,exact:true})})
    await driveCard.locator('summary').click()
    await driveCard.getByRole('button',{name:'发给好友',exact:true}).click()
    const sendDialog=drivePage.getByRole('dialog',{name:'发给好友'})
    await sendDialog.getByLabel('选择好友').selectOption({label:'demo'})
    await sendDialog.getByRole('button',{name:'发送到聊天'}).click()
    await expect(sendDialog).toHaveCount(0)
    const driveMessages=await (await b.ctx.request.get(convo+'/messages')).json()
    const referenced=driveMessages.messages.find((m:{media?:{name:string}})=>m.media?.name===filename)
    expect(referenced?.id).toBeTruthy()
    const originalRead=convo+'/messages/'+referenced.id+'/media'
    expect(await (await b.ctx.request.get(originalRead)).body()).toEqual(png)
    expect((await other.ctx.request.head(originalRead)).status()).toBe(404)
    expect((await b.send(convo+'/messages',{nodeId,clientId:randomUUID()})).status()).toBe(404)

    const init=await a.send(convo+'/uploads',{filename:'direct-chat.mp4',mimeType:'video/mp4',sizeBytes:movie.length})
    expect(init.status(),await init.text()).toBe(200)
    const {uploadId}=await init.json()
    const path=convo+'/uploads/'+uploadId
    const signed=await a.send(path+'/part',{partNumber:1})
    expect(signed.status(),await signed.text()).toBe(200)
    const upload=await a.ctx.request.put((await signed.json()).url,{data:movie})
    expect(upload.status()).toBe(200)
    const completed=await a.send(path+'/complete',{parts:[{partNumber:1,eTag:upload.headers().etag}]})
    expect(completed.status(),await completed.text()).toBe(200)
    const direct=await sendMessage(a,{attachmentId:(await completed.json()).attachmentId,burnAfterSeconds:2})
    const media=convo+'/messages/'+direct.id+'/media'
    let ranged=await b.ctx.request.get(media,{headers:{Range:'bytes=0-15'}})
    expect(ranged.status()).toBe(206)
    expect(ranged.headers()['content-range']).toBe('bytes 0-15/'+movie.length)
    expect(ranged.headers().location).toBeUndefined()
    expect(await ranged.body()).toEqual(movie.subarray(0,16))
    const shown=async (user:typeof a) => (await (await user.ctx.request.get(convo+'/messages')).json()).messages as Array<{id:string;expiresAt:string|null}>
    expect((await shown(b)).find(m=>m.id===direct.id)?.expiresAt).toBeNull()
    expect((await a.send(convo+'/clear')).status()).toBe(200)
    expect(await shown(a2)).toEqual([])
    expect((await a2.ctx.request.get(media)).status()).toBe(404)
    ranged=await b.ctx.request.get(media,{headers:{Range:'bytes=-4'}})
    expect(await ranged.body()).toEqual(movie.subarray(-4))
    const r=await b.send(convo+'/read',{messageIds:[direct.id]})
    expect((await r.json()).receipts[0].expiresAt).toBeTruthy()
    const newer=await sendMessage(b,{text:'发给清空后的你',burnAfterSeconds:null})
    expect((await shown(a2)).map(m=>m.id)).toEqual([newer.id])
    await expect.poll(async()=> (await b.ctx.request.get(media,{headers:{Range:'bytes=0-1'}})).status()).toBe(404)
    expect((await shown(b)).some(m=>m.id===direct.id)).toBe(false)
    expect(await (await b.ctx.request.get(originalRead)).body()).toEqual(png)
    const source=await a.ctx.request.get('/api/files/'+nodeId+'/access')
    expect(await (await a.ctx.request.get((await source.json()).viewUrl)).body()).toEqual(png)
    expect((await a.ctx.request.get('/api/files/'+nodeId+'/share').then(res=>res.json())).url ?? null).toBeNull()
  } finally {
    await Promise.all([a.ctx,b.ctx,other.ctx,a2.ctx].map(ctx=>ctx.close()))
  }
})

test('two browser windows use chat and start image/video clocks only when opened', async ({browser}) => {
  const a=await account(browser,'admin'), b=await account(browser,'outsider')
  try {
    const aPage=await a.ctx.newPage(), bPage=await b.ctx.newPage()
    await bPage.setViewportSize({width:390,height:844})
    for (const page of [aPage,bPage]) {
      await page.goto('/')
      await page.getByRole('button',{name:'好友与聊天',exact:true}).first().click()
    }
    await aPage.getByLabel('对方的完整用户名').fill('outsider')
    await aPage.getByRole('button',{name:'发送申请'}).click()
    await bPage.getByRole('button',{name:'接受',exact:true}).click()
    await aPage.getByRole('button',{name:'outsider',exact:true}).click()
    await bPage.getByRole('button',{name:'admin',exact:true}).click()
    const roster=await (await a.ctx.request.get(base+'/friends')).json()
    const id=roster.friends.find((friend:{username:string})=>friend.username==='outsider').conversationId as string
    const convo=base+'/conversations/'+id
    const quickText='从浏览器发来的文字 '+randomUUID()
    await aPage.getByRole('textbox',{name:'消息内容'}).fill(quickText)
    await aPage.getByRole('button',{name:'发送消息',exact:true}).click()
    await bPage.bringToFront()
    await expect(bPage.getByText(quickText,{exact:true})).toBeVisible()
    const pending=async () => (await (await b.ctx.request.get(convo+'/messages')).json()).messages as Array<{
      id:string;kind:string;text:string|null;readAt:string|null;expiresAt:string|null;media?:{name:string}
    }>
    await expect.poll(async()=>Boolean((await pending()).find(m=>m.text===quickText)?.readAt)).toBe(true)
    const upload=async (name:string,mimeType:string,buffer:Buffer) => {
      await aPage.bringToFront()
      await aPage.getByRole('button',{name:'本条保留设置'}).click()
      const setting=aPage.getByRole('dialog',{name:'本条保留设置'})
      await setting.getByLabel('保留方式').selectOption('custom')
      await setting.getByRole('textbox',{name:'时长',exact:true}).fill('5')
      await setting.getByLabel('单位').selectOption('second')
      await setting.getByRole('button',{name:'应用设置'}).click()
      await aPage.getByRole('button',{name:'从设备选择'}).click()
      const picker=aPage.getByRole('dialog',{name:'从设备选择'})
      await picker.getByLabel('图片或视频').setInputFiles({name,mimeType,buffer})
      await picker.getByRole('button',{name:'上传并发送'}).click()
      await expect(picker).toHaveCount(0)
      await bPage.bringToFront()
    }
    const pictureName='ui-photo-'+randomUUID()+'.png'
    await upload(pictureName,'image/png',png)
    const photo=bPage.getByRole('button',{name:new RegExp(pictureName)})
    await expect(photo).toBeVisible()
    expect((await pending()).find(m=>m.media?.name===pictureName)?.readAt).toBeNull()
    await photo.click()
    await expect.poll(async()=>Boolean((await pending()).find(m=>m.media?.name===pictureName)?.expiresAt)).toBe(true)
    await expect(photo).toHaveCount(0,{timeout:15_000})
    await expect(bPage.getByRole('dialog',{name:'图片预览',exact:true})).toHaveCount(0)

    const videoName='ui-video-'+randomUUID()+'.mp4'
    await upload(videoName,'video/mp4',movie)
    await bPage.getByRole('button',{name:new RegExp(videoName)}).click()
    const player=bPage.getByRole('dialog',{name:'视频预览',exact:true}).locator('video')
    await expect(player).toBeVisible()
    expect((await pending()).find(m=>m.media?.name===videoName)?.readAt).toBeNull()
    await player.evaluate((element:HTMLVideoElement)=>{element.muted=true; return element.play()})
    await expect.poll(async()=>Boolean((await pending()).find(m=>m.media?.name===videoName)?.readAt)).toBe(true)
    expect(await bPage.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true)

    await aPage.bringToFront()
    await aPage.getByRole('button',{name:'清空聊天'}).click()
    await aPage.getByRole('button',{name:'仅为我清空'}).click()
    await expect(aPage.getByText(quickText,{exact:true})).toHaveCount(0)
    expect((await pending()).some(m=>m.text===quickText)).toBe(true)
  } finally { await Promise.all([a.ctx.close(),b.ctx.close()]) }
})
