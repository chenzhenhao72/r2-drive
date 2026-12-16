import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'

/* Real browser + real app + actual migrated PostgreSQL. The Playwright web
 * server is e2e/fixture-server.ts, whose object service is entirely local. */
// Browser diagnostics can capture fixture credentials or signed URLs.
test.use({trace:'off',screenshot:'off',video:'off'})

const appOrigin = 'http://127.0.0.1:4179'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=', 'base64')
function fixturePassword(user: 'admin'|'demo'): string {
  const fixture=readFileSync(resolve('e2e/fixture-server.ts'),'utf8')
  const key=user==='admin' ? 'ADMIN_INITIAL_PASSWORD' : 'DEMO_INITIAL_PASSWORD'
  const match=fixture.match(new RegExp(`process\\.env\\.${key}\\s*=\\s*['"]([^'"]+)['"]`))
  if (!match) throw new Error('browser fixture login configuration missing')
  return match[1]
}
async function restrictToLocal(context: BrowserContext) {
  await context.route('**/*', async route => {
    const url=new URL(route.request().url())
    if (['http:','https:'].includes(url.protocol) && !['127.0.0.1','localhost','::1','[::1]'].includes(url.hostname)) return route.abort('blockedbyclient')
    return route.continue()
  })
}
async function login(page: Page, user: 'admin'|'demo') {
  await page.goto(appOrigin)
  await page.getByLabel('用户名').fill(user)
  await page.getByLabel('密码').fill(fixturePassword(user))
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await expect(page.getByRole('heading',{name:'全部文件'})).toBeVisible()
}
async function session(page:Page) {
  const response=await page.request.get(`${appOrigin}/api/auth/me`)
  expect(response.ok()).toBeTruthy()
  const result=await response.json()
  expect(result.user?.id).toBeTruthy()
  return result as {user:{id:string};csrfToken:string}
}
function databaseUrl(): string {
  const value=process.env.TEST_DATABASE_URL
  if (!value) throw new Error('TEST_DATABASE_URL is required')
  const url=new URL(value)
  if (!['127.0.0.1','localhost','::1','[::1]'].includes(url.hostname) || url.pathname!=='/self_storage_test' || url.searchParams.has('host') || url.searchParams.has('hostaddr')) throw new Error('browser test requires dedicated local self_storage_test database')
  return value
}
async function fixtureSchema(userId:string): Promise<{pool:Pool;schema:string}> {
  const pool=new Pool({connectionString:databaseUrl(),max:1})
  try {
    const result=await pool.query<{nspname:string}>("SELECT nspname FROM pg_namespace WHERE nspname ~ '^browser_[0-9a-f]{32}$'")
    const matches:string[]=[]
    for (const {nspname} of result.rows) {
      const found=await pool.query(`SELECT 1 FROM "${nspname}".users WHERE id=$1`,[userId])
      if (found.rowCount) matches.push(nspname)
    }
    if (matches.length!==1) throw new Error('could not uniquely identify browser fixture schema')
    return {pool,schema:matches[0]}
  } catch (error) { await pool.end(); throw error }
}
async function seedArchived(page:Page, count:number, prefix:string): Promise<string[]> {
  const current=await session(page), {pool,schema}=await fixtureSchema(current.user.id)
  try {
    const ids:string[]=[]
    for (let index=0;index<count;index++) {
      const id=randomUUID(); ids.push(id)
      await pool.query(`INSERT INTO "${schema}".nodes
        (id,owner_id,kind,name,mime_type,size_bytes,object_key,deleted_at,trash_batch,archived_at,archive_batch,archive_reason)
        VALUES($1,$2,'file',$3,'image/png',1,$4,now()-interval '31 days',gen_random_uuid(),now(),gen_random_uuid(),'RETENTION')`,
        [id,current.user.id,`${prefix}-${String(index).padStart(3,'0')}.png`,`self-storage/v1/objects/${current.user.id}/${randomUUID()}/${randomUUID()}`])
    }
    return ids
  } finally { await pool.end() }
}
async function openMenu(page:Page, fileName:string) {
  const card=page.locator('article').filter({hasText:fileName})
  await expect(card).toHaveCount(1)
  const details=card.locator('details')
  if (!await details.evaluate((el:HTMLDetailsElement)=>el.open)) await details.locator('summary').click()
  return card
}

test.describe('retention integration, local storage only', () => {
  test.beforeEach(async ({context}) => { await restrictToLocal(context) })
  test('browser share validity and stable link follow trash, restore and manual revoke', async ({page,browser}) => {
    await login(page,'demo')
    const name=`retention-${randomUUID()}.png`
    await expect(page.getByRole('button',{name:'上传文件',exact:true})).toBeEnabled()
    await page.getByLabel('选择图片或视频').setInputFiles({name,mimeType:'image/png',buffer:png})
    await expect(page.getByRole('button',{name:`预览 ${name}`,exact:true})).toBeVisible({timeout:20_000})
    let card=await openMenu(page,name)
    await card.getByRole('button',{name:'分享',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'分享文件'})
    const validity=dialog.getByLabel('有效期')
    await expect(validity).toBeVisible()
    await validity.selectOption('7d')
    await dialog.getByRole('button',{name:/保存|创建分享|生成分享/}).click()
    const shareLink=dialog.getByLabel('分享链接'); await expect(shareLink).toBeVisible()
    const stable=await shareLink.inputValue(); expect(stable.startsWith(`${appOrigin}/s/`)).toBeTruthy()
    const anonymous=await browser.newContext()
    try {
      await restrictToLocal(anonymous)
      const shared=await anonymous.newPage(); await shared.goto(stable)
      await expect(shared.getByRole('heading',{name})).toBeVisible()
      await dialog.getByRole('button',{name:'关闭'}).click()
      card=await openMenu(page,name); page.once('dialog',d=>d.accept())
      await card.getByRole('button',{name:'移入回收站'}).click()
      await shared.reload(); await expect(shared.getByRole('heading',{name:'分享暂时不可用'})).toBeVisible()
      await page.getByRole('button',{name:'回收站',exact:true}).click()
      await page.getByRole('button',{name:`预览 ${name}`,exact:true}).click()
      const trashed=page.getByRole('dialog',{name,exact:true})
      await expect(trashed.getByRole('img',{name,exact:true})).toBeVisible()
      await trashed.getByRole('button',{name:'放大图片',exact:true}).click()
      await expect(trashed.getByText('125%')).toBeVisible()
      await expect(trashed.getByRole('link',{name:'下载原文件'})).toHaveCount(0)
      await trashed.getByRole('button',{name:'关闭'}).click()
      card=await openMenu(page,name)
      const restored=page.waitForResponse(res=>res.request().method()==='POST' && new URL(res.url()).pathname==='/api/trash/restore')
      await card.getByRole('button',{name:'恢复',exact:true}).click()
      expect((await (await restored).json()).results.every((item:{ok:boolean})=>item.ok)).toBeTruthy()
      await shared.reload(); await expect(shared.getByRole('heading',{name})).toBeVisible()
      await page.getByRole('button',{name:'全部文件',exact:true}).first().click()
      card=await openMenu(page,name); await card.getByRole('button',{name:'分享',exact:true}).click()
      await expect(dialog.getByLabel('分享链接')).toBeVisible()
      expect((await dialog.getByLabel('分享链接').inputValue())===stable).toBeTruthy()
      page.once('dialog',d=>d.accept()); await dialog.getByRole('button',{name:'撤销分享'}).click()
      await shared.reload(); await expect(shared.getByRole('heading',{name:'分享暂时不可用'})).toBeVisible()
      await dialog.getByRole('button',{name:'关闭'}).click()
      card=await openMenu(page,name); page.once('dialog',d=>d.accept()); await card.getByRole('button',{name:'移入回收站'}).click()
      await page.getByRole('button',{name:'回收站',exact:true}).click()
      card=await openMenu(page,name); await card.getByRole('button',{name:'恢复',exact:true}).click()
      await shared.reload(); await expect(shared.getByRole('heading',{name:'分享暂时不可用'})).toBeVisible()
    } finally { await anonymous.close() }
  })

  test('admin searches archived files, paginates 50, and restores selection to trash', async ({page}) => {
    await login(page,'admin')
    const prefix=`browser-archive-${randomBytes(5).toString('hex')}`
    const ids=await seedArchived(page,51,prefix)
    await page.getByRole('button',{name:/已删除文件|删除文件管理/}).first().click()
    await expect(page.getByRole('heading',{name:/已删除文件|删除文件管理/})).toBeVisible()
    const panel=page.locator('.admin-panel')
    await panel.getByLabel('搜索已删除文件').fill(prefix)
    await expect.poll(async()=>panel.locator('article').filter({hasText:prefix}).count()).toBe(50)
    await expect(panel.getByText(/每页\s*50|50\s*项/).first()).toBeVisible()
    await panel.getByRole('button',{name:'下一页'}).click()
    await expect.poll(async()=>panel.locator('article').filter({hasText:prefix}).count()).toBe(1)
    const last=panel.locator('article').filter({hasText:prefix}).first()
    await last.getByRole('checkbox').check()
    page.once('dialog',d=>d.accept()); await page.getByRole('button',{name:/恢复到回收站/}).click()
    await expect.poll(async()=>{
      const current=await session(page), {pool,schema}=await fixtureSchema(current.user.id)
      try { const rows=await pool.query(`SELECT count(*)::int AS count FROM "${schema}".nodes WHERE id=ANY($1::uuid[]) AND archived_at IS NULL AND deleted_at IS NOT NULL`,[ids]); return rows.rows[0].count }
      finally { await pool.end() }
    }).toBe(1)
  })

  test('administrator manages custom roles and user status while normal user has no admin controls', async ({page,browser}) => {
    await login(page,'admin')
    const suffix=randomBytes(5).toString('hex'), role=`role-${suffix}`, username=`member-${suffix}`, password=randomBytes(24).toString('base64url')
    await page.getByRole('button',{name:/角色管理/}).first().click()
    await page.getByRole('button',{name:/新建角色|添加角色/}).click()
    const roleDialog=page.getByRole('dialog',{name:/角色/})
    await roleDialog.getByLabel('角色名称').fill(role)
    await roleDialog.getByLabel('浏览文件',{exact:true}).selectOption('mine')
    await roleDialog.getByRole('button',{name:/保存|创建/}).click()
    await expect(page.locator('.admin-panel article').filter({hasText:role})).toBeVisible()
    await page.getByRole('button',{name:/用户管理|账号管理/}).first().click()
    await page.getByRole('button',{name:/新建用户|添加用户/}).click()
    const userDialog=page.getByRole('dialog',{name:/用户/})
    // New accounts are created active; exposing a disabled option would require
    // two requests and create a misleading window of enabled access.
    await expect(userDialog.getByLabel('状态')).toHaveCount(0)
    await userDialog.getByLabel('用户名').fill(username)
    await userDialog.getByLabel(/初始密码|密码/).fill(password)
    await userDialog.getByLabel('角色').selectOption({label:role})
    await userDialog.getByRole('button',{name:/保存|创建/}).click()
    const row=page.locator('tr, article').filter({hasText:username})
    await expect(row).toBeVisible(); await row.getByRole('button',{name:'编辑用户'}).click()
    const edit=page.getByRole('dialog',{name:'编辑用户'})
    await edit.getByLabel('状态').selectOption('DISABLED')
    page.once('dialog',d=>d.accept()); await edit.getByRole('button',{name:'保存用户'}).click()
    await expect(row).toContainText('已停用')
    await row.getByRole('button',{name:'编辑用户'}).click()
    await edit.getByLabel('状态').selectOption('ACTIVE'); await edit.getByRole('button',{name:'保存用户'}).click()
    await expect(row).toContainText('正常')
    const userContext=await browser.newContext()
    try {
      await restrictToLocal(userContext)
      const normal=await userContext.newPage(); await normal.goto(appOrigin)
      await normal.getByLabel('用户名').fill(username); await normal.getByLabel('密码').fill(password)
      await normal.getByRole('button',{name:'登录',exact:true}).click()
      await expect(normal.getByRole('heading',{name:'全部文件'})).toBeVisible()
      await expect(normal.getByRole('button',{name:/用户管理|账号管理|角色管理|已删除文件/})).toHaveCount(0)
      const denied=await normal.request.get(`${appOrigin}/api/admin/users`)
      expect([403,404]).toContain(denied.status())
    } finally { await userContext.close() }
    page.once('dialog',d=>d.accept()); await row.getByRole('button',{name:/删除/}).click()
    await expect(row).toContainText('已删除')
    await row.getByRole('button',{name:/恢复/}).click()
    const restore=page.getByRole('dialog',{name:/恢复/})
    await restore.getByLabel(/密码/).fill(randomBytes(24).toString('base64url'))
    await restore.getByRole('button',{name:/恢复|确认/}).click()
    await expect(row).toContainText('正常')
  })
})
