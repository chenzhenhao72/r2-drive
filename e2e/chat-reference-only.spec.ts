import { test, expect, type Browser, type BrowserContext } from '@playwright/test'
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const base='/api/chat'
const origin='http://127.0.0.1:4179'
const image=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082','hex')
const video=readFileSync('e2e/fixtures/video.mp4')
const hash=(buffer:Buffer)=>createHash('sha256').update(buffer).digest('hex')
test.skip(process.env.CHAT_E2E_REFERENCE_ONLY!=='1','requires local no-chat-bucket fixture')

async function signIn(browser:Browser, username:string, password:string, mobile=false) {
  const ctx=await browser.newContext({baseURL:origin,...(mobile?{viewport:{width:390,height:844}}:{})})
  const r=await ctx.request.post('/api/auth/login',{data:{username,password}})
  expect(r.status()).toBe(200)
  const session=await r.json()
  const post=(url:string,data:unknown)=>ctx.request.post(url,{data,headers:{'x-csrf-token':session.csrfToken}})
  return {ctx,post,role:session.user.role}
}
async function seedDrive(ctx:BrowserContext, post:Awaited<ReturnType<typeof signIn>>['post'], filename:string,mimeType:string,data:Buffer) {
  const init=await post('/api/uploads',{filename,mimeType,sizeBytes:data.length,parentId:null})
  expect(init.status()).toBe(200)
  const path='/api/uploads/'+(await init.json()).id
  const signed=await post(path+'/parts',{partNumbers:[1]})
  expect(signed.status()).toBe(200)
  const put=await ctx.request.put((await signed.json()).parts[0].url,{data})
  expect(put.status()).toBe(200)
  const done=await post(path+'/complete',{parts:[{partNumber:1,eTag:put.headers().etag}]})
  expect(done.status()).toBe(200)
  return (await done.json()).item.id as string
}

test('ordinary friends can chat and receive existing image/video with no chat upload store',async({browser})=>{
  const a=await signIn(browser,'demo','Demo-Fixture-2026!'), b=await signIn(browser,'reference-member','Reference-Member-Fixture-2026!',true)
  const observer=await signIn(browser,'outsider','Outsider-Fixture-2026!')
  try {
    expect([a.role,b.role]).toEqual(['USER','USER'])
    expect((await a.ctx.request.get('/api/admin/users')).status()).toBe(403)
    expect((await b.ctx.request.get('/api/admin/users')).status()).toBe(403)
    const assets=[{name:'fixture-photo-'+randomUUID()+'.png',mime:'image/png',data:image},
      {name:'fixture-video-'+randomUUID()+'.mp4',mime:'video/mp4',data:video}]
    const nodes=[]
    for (const asset of assets) nodes.push(await seedDrive(a.ctx,a.post,asset.name,asset.mime,asset.data))
    const aPage=await a.ctx.newPage(), bPage=await b.ctx.newPage()
    for(const p of [aPage,bPage]){
      await p.goto('/')
      await p.getByRole('button',{name:'好友与聊天',exact:true}).first().click()
    }
    await aPage.getByLabel('对方的完整用户名').fill('reference-member')
    await aPage.getByRole('button',{name:'发送申请'}).click()
    await bPage.getByRole('button',{name:'接受',exact:true}).click()
    await aPage.getByRole('button',{name:'reference-member',exact:true}).click()
    await bPage.getByRole('button',{name:'demo',exact:true}).click()
    const roster=await (await a.ctx.request.get(base+'/friends')).json()
    expect(roster.enabled).toBe(true)
    expect(roster.uploadsEnabled).toBe(false)
    const path=base+'/conversations/'+roster.friends.find((f:{username:string})=>f.username==='reference-member').conversationId
    await expect(aPage.getByRole('button',{name:'从设备选择'})).toHaveCount(0)
    expect((await a.post(path+'/uploads',{name:'fixture.png',mimeType:'image/png',sizeBytes:image.length})).status()).toBe(503)
    const message='普通账号的测试消息 '+randomUUID()
    await aPage.getByRole('textbox',{name:'消息内容'}).fill(message)
    await aPage.getByRole('button',{name:'发送消息',exact:true}).click()
    await expect(bPage.getByText(message,{exact:true})).toBeVisible()
    for(const [i,asset] of assets.entries()){
      await aPage.getByRole('button',{name:'从网盘选择'}).click()
      const choose=aPage.getByRole('dialog',{name:'从我的网盘选择',exact:true})
      if (i===0) {
        const cover=choose.getByRole('button',{name:'预览 '+asset.name,exact:true})
        await expect.poll(()=>cover.locator('img').evaluateAll(images=>images.some(el=>el.naturalWidth>0))).toBe(true)
        if (process.env.CHAT_CAPTURE_UI==='1') await choose.screenshot({path:'artifacts/chat-media-picker-desktop.png'})
        await cover.click()
        const preview=aPage.getByRole('dialog',{name:asset.name,exact:true})
        await expect(preview.locator('img')).toBeVisible()
        await preview.getByRole('button',{name:'关闭',exact:true}).click()
        await expect(choose.getByRole('button',{name:'发送附件',exact:true})).toBeDisabled()
      }
      await choose.getByRole('checkbox',{name:'选择 '+asset.name,exact:true}).check()
      await choose.getByRole('button',{name:'发送附件',exact:true}).click()
      await expect(choose).toHaveCount(0)
      const incoming=bPage.getByRole('button',{name:new RegExp(asset.name)})
      await incoming.click()
      const view=bPage.getByRole('dialog',{name:i===0?'图片预览':'视频预览',exact:true})
      if(i===1){
        const player=view.locator('video')
        await expect(player).toBeVisible()
        await player.evaluate((element:HTMLVideoElement)=>{element.muted=true;return element.play()})
        await expect.poll(()=>player.evaluate((element:HTMLVideoElement)=>element.currentTime)).toBeGreaterThan(0)
      } else {
        const picture=view.locator('img')
        await expect(picture).toBeVisible()
        await expect.poll(()=>picture.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBeGreaterThan(0)
      }
      const item=(await (await b.ctx.request.get(path+'/messages')).json()).messages.find((m:{media?:{name:string}})=>m.media?.name===asset.name)
      expect(item).toBeTruthy()
      const url=path+'/messages/'+item.id+'/media'
      const bytes=await b.ctx.request.get(url)
      expect(bytes.status()).toBe(200)
      expect(hash(await bytes.body())).toBe(hash(asset.data))
      const range=await b.ctx.request.get(url,{headers:{Range:'bytes=0-15'}})
      expect(range.status()).toBe(206)
      expect(await range.body()).toEqual(asset.data.subarray(0,16))
      expect((await observer.ctx.request.get(url)).status()).toBe(404)
      expect((await b.ctx.request.get('/api/files/'+nodes[i]+'/access')).status()).toBe(404)
      await view.getByRole('button',{name:'关闭',exact:true}).click()
    }
  }finally{ await Promise.all([a.ctx.close(),b.ctx.close(),observer.ctx.close()]) }
})
