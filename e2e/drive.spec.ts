import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { deflateSync, crc32 } from 'node:zlib'
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

function chunk(name: string, data: Buffer): Buffer {
  const kind=Buffer.from(name,'ascii'), size=Buffer.alloc(4), crc=Buffer.alloc(4)
  size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([kind,data])) >>> 0)
  return Buffer.concat([size,kind,data,crc])
}
function samplePng(): Buffer {
  const width=32,height=32, header=Buffer.alloc(13); header.writeUInt32BE(width,0); header.writeUInt32BE(height,4); header[8]=8; header[9]=6
  const pixels=Buffer.alloc((width*4+1)*height)
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) { const i=y*(width*4+1)+1+x*4; pixels[i]=34+x*4; pixels[i+1]=110+y*3; pixels[i+2]=210; pixels[i+3]=255 }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))])
}
async function login(page: import('@playwright/test').Page, user='demo') {
  await page.goto('/')
  await page.getByLabel('用户名').fill(user)
  await page.getByLabel('密码').fill(user === 'admin' ? 'Admin-Fixture-2026!' : 'Demo-Fixture-2026!')
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await expect(page.getByRole('heading',{name:'全部文件'})).toBeVisible()
}

test.describe('desktop drive', () => {
  test.use({viewport:{width:1440,height:900}})
  test('uploads directly, previews, shares, revokes and organizes files', async ({page,browser}) => {
    const rawParts: string[]=[]; const apiBodies: number[]=[]; const shareMethods:string[]=[]
    page.on('request', request => {
      const url = new URL(request.url())
      if (/^\/api\/files\/[^/]+\/share$/.test(url.pathname)) shareMethods.push(request.method())
      if (request.method() === 'PUT' && url.pathname.startsWith('/part/')) rawParts.push(url.origin)
      if (url.origin === 'http://127.0.0.1:4179' && url.pathname.startsWith('/api/') && request.method() !== 'GET') apiBodies.push(request.postDataBuffer()?.length ?? 0)
    })
    await login(page)
    const name=`browser-${randomUUID()}.png`
    await expect(page.getByRole('button',{name:'上传文件',exact:true})).toBeEnabled()
    await page.getByLabel('选择图片或视频').setInputFiles({name,mimeType:'image/png',buffer:samplePng()})
    await expect(page.getByRole('button',{name:`预览 ${name}`,exact:true})).toBeVisible({timeout:20_000})
    expect(rawParts.length).toBeGreaterThan(0)
    expect(rawParts.every(origin => origin !== 'http://127.0.0.1:4179')).toBeTruthy()
    expect(apiBodies.every(size => size < 256 * 1024)).toBeTruthy()
    await page.getByRole('button',{name:`预览 ${name}`,exact:true}).click()
    const preview=page.getByRole('dialog',{name,exact:true})
    await expect(preview.locator('img')).toBeVisible()
    await expect(preview.getByRole('link',{name:'下载原文件'})).toHaveAttribute('href', /\/object\//)
    await preview.getByRole('button',{name:'关闭'}).click()

    const card=page.locator('article').filter({has:page.getByRole('button',{name:`预览 ${name}`,exact:true})})
    await card.locator('summary').click()
    await card.getByRole('button',{name:'分享',exact:true}).click()
    const share=page.getByRole('dialog',{name:'分享文件'})
    await expect(share.getByText('尚未创建分享')).toBeVisible()
    expect(shareMethods).toEqual(['GET'])
    await share.getByLabel('有效期').selectOption('7d')
    await share.getByRole('button',{name:'创建分享',exact:true}).click()
    await expect(share.getByText(/有效期至/)).toBeVisible()
    const shareLink=share.getByLabel('分享链接')
    await expect(shareLink).toBeVisible()
    const url=await shareLink.inputValue()
    const anonymous=await browser.newContext()
    const sharedPage=await anonymous.newPage(); await sharedPage.goto(url)
    await expect(sharedPage.getByRole('heading',{name})).toBeVisible()
    await expect(sharedPage.getByRole('link',{name:'下载文件'})).toBeVisible()
    await expect(sharedPage.getByText(/分享有效期至/)).toBeVisible()
    page.once('dialog', dialog => dialog.accept())
    await share.getByRole('button',{name:'撤销分享'}).click()
    await expect(page.getByRole('status')).toContainText('分享已撤销')
    await sharedPage.reload(); await expect(sharedPage.getByRole('heading',{name:'分享暂时不可用'})).toBeVisible()
    await anonymous.close()
    await share.getByRole('button',{name:'关闭'}).click()

    const folderName=`浏览器测试文件夹-${randomUUID()}`
    await page.getByRole('button',{name:'新建文件夹',exact:true}).click()
    const create=page.getByRole('dialog',{name:'新建文件夹',exact:true})
    await create.getByLabel('文件夹名称').fill(folderName)
    await create.getByRole('button',{name:'创建文件夹',exact:true}).click()
    const openFolder=page.getByRole('button',{name:`打开文件夹 ${folderName}`,exact:true})
    await expect(openFolder).toBeVisible()
    await card.locator('summary').click()
    await card.getByRole('button',{name:'移动',exact:true}).click()
    const move=page.getByRole('dialog',{name:'移动到'})
    await move.getByRole('button',{name:folderName}).click()
    await move.getByRole('button',{name:'移动到此处'}).click()
    await expect(page.getByRole('button',{name:`预览 ${name}`,exact:true})).toHaveCount(0)
    await openFolder.click()
    await expect(page.getByRole('button',{name:`预览 ${name}`,exact:true})).toBeVisible()
    mkdirSync(resolve('artifacts'),{recursive:true})
    await page.screenshot({path:resolve('artifacts/preview-desktop.png'),fullPage:true})
  })
})

test.describe('mobile drive', () => {
  test.use({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  test('opens, uploads, plays supported video and remains within viewport', async ({page}) => {
    await login(page)
    const videoPath=resolve('e2e/fixtures/video.mp4')
    expect(existsSync(videoPath)).toBeTruthy()
    const name=`mobile-${randomUUID()}.mp4`
    await expect(page.getByRole('button',{name:'上传文件',exact:true})).toBeEnabled()
    await page.getByLabel('选择图片或视频').setInputFiles({name,mimeType:'video/mp4',buffer:readFileSync(videoPath)})
    await expect(page.getByRole('button',{name:`预览 ${name}`,exact:true})).toBeVisible({timeout:20_000})
    await page.getByRole('button',{name:`预览 ${name}`,exact:true}).click()
    const preview=page.getByRole('dialog',{name,exact:true})
    const video=preview.locator('video')
    await expect(video).toBeVisible()
    await expect.poll(async () => video.evaluate((v: HTMLVideoElement) => v.readyState),{timeout:15_000}).toBeGreaterThanOrEqual(1)
    await preview.getByRole('button',{name:'关闭'}).click()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBeTruthy()
    mkdirSync(resolve('artifacts'),{recursive:true})
    await page.screenshot({path:resolve('artifacts/preview-mobile.png'),fullPage:true})
  })
})

test.describe('tablet drive', () => {
  test.use({viewport:{width:768,height:1024},isMobile:true,hasTouch:true})
  test('logs in, shows primary controls and has no horizontal overflow', async ({page}) => {
    await login(page)
    // The screenshot is a simulated viewport, not a real-device capture.
    mkdirSync(resolve('artifacts'),{recursive:true})
    await page.screenshot({path:resolve('artifacts/preview-tablet.png'),fullPage:true})
    await expect(page.getByRole('heading',{name:'全部文件'})).toBeVisible()
    await expect(page.getByRole('button',{name:'新建文件夹'})).toBeVisible()
    await expect(page.getByRole('button',{name:'上传文件'})).toBeVisible()
    await expect(page.getByLabel('搜索当前文件夹')).toBeVisible()
    await expect(page.getByRole('button',{name:'列表视图'})).toBeVisible()
    await expect(page.getByRole('button',{name:'回收站',exact:true})).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBeTruthy()
  })
})

test('recovers a lost second PUT and lost confirmation without uploading twice', async ({page}) => {
  const seen:number[]=[]
  let lostComplete=false, statusReads=0, multipartId:string|undefined
  await page.route(/\/api\/uploads\?*$/, async route=>{
    if(route.request().method()!=='POST') return route.continue()
    const response=await route.fetch()
    await route.fulfill({response,json:{...await response.json(),recovery:true}})
  })
  await page.route(/\/part\/[^/]+\/[12]$/, async route=>{
    if(route.request().method()!=='PUT') return route.continue()
    const [, , id, rawNumber]=new URL(route.request().url()).pathname.split('/')
    multipartId ??= id
    if (multipartId!==id) return route.continue() // Separate, single-part thumbnail upload.
    const number=Number(rawNumber)
    seen.push(number)
    if (number!==2 || seen.filter(n=>n===2).length!==1) return route.continue()
    const response=await route.fetch()
    expect(response.status()).toBe(200)
    await route.abort('connectionreset')
  })
  await page.route(/\/api\/uploads\/[^/]+\/complete$/, async route=>{
    const response=await route.fetch()
    expect(response.status()).toBe(200)
    lostComplete=true
    await route.fulfill({status:503,json:{error:'Temporary test error'}})
  })
  page.on('request',req=>{if(req.method()==='GET' && /\/api\/uploads\/[^/]+\/status\?/.test(req.url())) statusReads++})
  await login(page)
  const name=`recover-${randomUUID()}.mp4`
  // A known playable source plus padding creates a second multipart piece.
  const file=Buffer.concat([readFileSync(resolve('e2e/fixtures/video.mp4')),Buffer.alloc(16*1024*1024)])
  await expect(page.getByRole('button',{name:'上传文件',exact:true})).toBeEnabled()
  await page.getByLabel('选择图片或视频').setInputFiles({name,mimeType:'video/mp4',buffer:file})
  await expect(page.getByRole('button',{name:`预览 ${name}`,exact:true})).toHaveCount(1,{timeout:25_000})
  expect(seen).toEqual([1,2])
  expect(lostComplete).toBeTruthy()
  expect(statusReads).toBe(2)
})
