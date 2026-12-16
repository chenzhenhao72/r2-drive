import { test, expect, type APIResponse } from '@playwright/test'
import { randomUUID } from 'node:crypto'

test.use({trace:'off',screenshot:'off',video:'off'})
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=','base64')
async function result(response: APIResponse) {
  expect(response.status(), new URL(response.url()).pathname.replace(/\/[^/]{24,}$/,'/[resource]')).toBe(200)
  return response.json()
}

test('a mobile collaborator can upload and preview in a shared folder, and revocation affects only their public link',async ({browser,playwright,baseURL})=>{
  const admin=await playwright.request.newContext({baseURL})
  const anon=await playwright.request.newContext({baseURL})
  const phone=await browser.newContext({baseURL,viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const add=async (name:string,data:object={})=>{
    const r=await result(await admin.post('/api/admin/roles',{data:{name,permissions:data},headers:adminHeaders}))
    return r.role.id as string
  }
  let adminHeaders:Record<string,string>={}
  try {
    const owner=await result(await admin.post('/api/auth/login',{data:{username:'admin',password:'Admin-Fixture-2026!'}}))
    adminHeaders={'x-csrf-token':owner.csrfToken}
    const suffix=randomUUID().slice(0,8)
    const collaborator=await add('项目审核 '+suffix,{'files.list':'mine'})
    const other=await add('个人上传 '+suffix,{'files.upload':'mine'})
    const username='collaborator-'+suffix, password='Test-Only-'+randomUUID()
    await result(await admin.post('/api/admin/users',{headers:adminHeaders,data:{username,password,roleIds:[collaborator,other],
      permissionOverrides:[{action:'files.download',scope:'all',effect:'DENY'}]}}))
    const folderName='测试协作目录 '+suffix, fileName='collaborative-'+suffix+'.png'
    const {item:folder}=await result(await admin.post('/api/folders',{headers:adminHeaders,data:{name:folderName,parentId:null}}))
    const unrelated='独立私有目录 '+suffix
    await result(await admin.post('/api/folders',{headers:adminHeaders,data:{name:unrelated,parentId:null}}))
    const acl=(actions:string[])=>actions.map(action=>({subjectType:'ROLE',subjectId:collaborator,action,effect:'ALLOW'}))
    const aclPath='/api/admin/files/'+folder.id+'/permissions'
    const actions=['files.list','files.preview','files.download','files.upload','shares.manage']
    await result(await admin.put(aclPath,{headers:adminHeaders,data:{rules:acl(actions)}}))

    const page=await phone.newPage()
    await page.goto('/')
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button',{name:'登录',exact:true}).click()
    const shared=page.locator('.mobile-nav').getByRole('button',{name:/^(?:共享给我|与我共享)$/})
    await expect(shared).toBeVisible()
    await shared.click()
    await expect(page.getByText(unrelated,{exact:true})).toBeHidden()
    await page.getByRole('button',{name:'打开文件夹 '+folderName,exact:true}).click()
    await expect(page.getByRole('button',{name:'上传文件',exact:true})).toBeEnabled()
    await page.getByLabel('选择图片或视频').setInputFiles({name:fileName,mimeType:'image/png',buffer:png})
    const openFile=page.getByRole('button',{name:'预览 '+fileName,exact:true})
    await expect(openFile).toBeVisible({timeout:20000})
    await openFile.click()
    const preview=page.getByRole('dialog',{name:fileName,exact:true})
    await expect(preview.locator('img')).toBeVisible()
    await expect(preview.getByRole('link',{name:'下载原文件'})).toHaveCount(0)
    await preview.getByRole('button',{name:'关闭'}).click()
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBeTruthy()

    const dir=await result(await admin.get('/api/files',{params:{parentId:folder.id}}))
    const file=dir.items.find((entry:{name:string})=>entry.name===fileName)
    expect(file.ownerId).toBe(owner.user.id)
    const mySession=await result(await page.request.get('/api/auth/me'))
    expect(mySession.user.roles.map((role:{id:string})=>role.id).sort()).toEqual([collaborator,other].sort())
    const myHeaders={'x-csrf-token':mySession.csrfToken}
    const sharePath='/api/files/'+file.id+'/share'
    const a=await result(await page.request.post(sharePath,{headers:myHeaders,data:{validity:'1h'}}))
    const b=await result(await admin.post(sharePath,{headers:adminHeaders,data:{validity:'1h'}}))
    expect(a.url).not.toBe(b.url)
    const publicApi=(url:string)=>'/api/public/shares/'+new URL(url).pathname.split('/').pop()
    const shareA=await result(await anon.get(publicApi(a.url)))
    expect(shareA.viewUrl).toBeTruthy()
    expect(shareA.downloadUrl).toBeNull()
    await result(await admin.put(aclPath,{headers:adminHeaders,data:{rules:acl(actions.filter(action=>action!=='shares.manage'))}}))
    expect((await page.request.get(sharePath)).status()).toBe(404)
    expect((await anon.get(publicApi(a.url))).status()).toBe(404)
    expect((await anon.get(publicApi(b.url))).status()).toBe(200)
    await result(await admin.put(aclPath,{headers:adminHeaders,data:{rules:acl(actions)}}))
    expect((await anon.get(publicApi(a.url))).status()).toBe(404)
  } finally {await phone.close(); await anon.dispose(); await admin.dispose()}
})
