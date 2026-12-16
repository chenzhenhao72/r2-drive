import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

test.use({ viewport: { width: 1440, height: 900 }, trace: 'off', screenshot: 'off', video: 'off' })

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT7sAAAAASUVORK5CYII=', 'base64')
const owner = { id: 'other', username: '资料所有者', role: 'USER' }
const nav = (page: Page) => page.getByRole('navigation', { name: '文件分类' }).getByRole('button', { name: '回收站', exact: true })
const archiveNav = (page: Page) => page.getByRole('navigation', { name: '文件分类' }).getByRole('button', { name: '已删除文件', exact: true })

for (const phase of ['trash', 'archive'] as const) {
  const archived = phase === 'archive'
  const base = archived ? '/api/admin/deleted-files' : '/api/trash'
  const firstFolder = { id: 'folder', name: '相册' }
  const secondFolder = { id: 'nested', name: '子目录' }
  function row(id: string, name: string, allowedActions: string[], extra: object = {}) {
    return {
      id, name, kind: 'file', allowedActions, ownerId: owner.id, ownerName: owner.username,
      parentId: null, mimeType: 'image/png', sizeBytes: pixel.length, hasThumbnail: true,
      createdAt: '2026-01-01T00:00:00Z', deletedAt: '2026-01-02T00:00:00Z',
      archivedAt: archived ? '2026-01-03T00:00:00Z' : null, ...extra,
    }
  }
  const listAction = `${phase}.list`
  const restoreAction = `${phase}.restore`
  const folder = ({ id, name }: typeof firstFolder) => row(id, name, [listAction, restoreAction], { kind: 'folder', mimeType: null, hasThumbnail: false })
  const allowed = row('allowed', '可预览.png', [listAction, 'files.preview', 'files.download', 'shares.manage', restoreAction])
  const second = row('second', '下一张.png', [listAction, 'files.preview'], { hasThumbnail: false })
  const denied = row('denied', '仅列表.png', [listAction])
  const pending = row('pending', '待核查.png', [listAction, 'files.preview'], { purgePending: true })
  const list = (items: unknown[], breadcrumbs?: unknown[]) => ({ items, total: items.length, page: 1, pageSize: 50, breadcrumbs })

  async function session(page: Page) {
    const queries: URL[] = [], previews: string[] = [], unexpected: string[] = [], mutations: unknown[] = []
    await page.route('**/deleted-preview-pixel.png*', async route => {
      await route.fulfill({ contentType: 'image/png', body: pixel })
    })
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url())
      const { pathname, searchParams } = url
      const parent = searchParams.get('parentId')
      let json: unknown, status = 200
      if (pathname === '/api/auth/me') {
        json = { user: {
          id: 'me', username: '多角色成员', role: 'USER', roles: [{ id: 'browse', name: '浏览员' }, { id: 'retention', name: '保留员' }],
          globalActions: ['files.list', 'files.crossScope', 'users.list', 'trash.view', 'archive.view'],
        }, csrfToken: 'local-fixture' }
      } else if (pathname === '/api/usage') {
        json = { activeBytes: 0, activeFiles: 0, trashBytes: 0, trashFiles: 1, archivedBytes: 0, archivedFiles: 1 }
      } else if (pathname === '/api/admin/users') {
        json = list([owner])
      } else if (pathname === '/api/files') {
        json = { ...list([], []), allowedActions: ['files.list'] }
      } else if (pathname === base && request.method() === 'GET') {
        queries.push(url)
        if (searchParams.get('q')) json = list([allowed], [])
        else if (parent === firstFolder.id) json = list([folder(secondFolder)], [firstFolder])
        else if (parent === secondFolder.id) json = list([allowed, denied, pending, second], [firstFolder, secondFolder])
        else json = list([folder(firstFolder), row('hidden-folder', '仅显示的目录', [], { kind: 'folder', hasThumbnail: false })], [])
      } else if (pathname === `${base}/restore` && request.method() === 'POST') {
        const body = request.postDataJSON()
        mutations.push(body)
        json = { results: body.ids.map((id: string) => ({ id, ok: true })) }
      } else if (pathname.startsWith(`${base}/`) && pathname.endsWith('/preview') && request.method() === 'GET') {
        const id = pathname.slice(base.length + 1, -'/preview'.length)
        const thumbnail = searchParams.get('thumbnail') === '1'
        previews.push(`${id}:${thumbnail ? 'thumbnail' : 'view'}`)
        if (id !== allowed.id && id !== second.id) {
          status = 403; json = { error: '没有预览权限' }
        } else {
          json = {
            viewUrl: thumbnail ? null : '/deleted-preview-pixel.png?view=' + id,
            thumbnailUrl: thumbnail ? '/deleted-preview-pixel.png?thumb=' + id : null,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
          }
        }
      } else {
        status = 404; unexpected.push(pathname); json = { error: 'Unexpected local request' }
      }
      await route.fulfill({ status, json })
    })
    await page.goto('/')
    await expect(page.getByText('浏览员、保留员')).toBeVisible()
    return { queries, previews, unexpected, mutations }
  }

  test(`${phase}: nested breadcrumbs and per-row private preview, without download or sharing`, async ({ page }) => {
    const { queries, previews, unexpected } = await session(page)
    if (archived) {
      await archiveNav(page).click()
      await page.getByLabel('筛选所属用户').selectOption(owner.id)
    } else {
      await page.getByLabel('查看用户范围').selectOption(owner.id)
      await nav(page).click()
    }
    await expect(page.getByRole('button', { name: '打开文件夹 仅显示的目录', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: '打开文件夹 相册', exact: true }).click()
    await page.getByRole('button', { name: '打开文件夹 子目录', exact: true }).click()

    const breadcrumbs = page.getByRole('navigation', { name: '当前位置' })
    await expect(page.locator('.breadcrumbs')).toHaveCount(1)
    await expect(breadcrumbs.getByRole('button', { name: '子目录', exact: true })).toHaveAttribute('aria-current', 'location')
    expect(queries.at(-1)?.searchParams.get('parentId')).toBe(secondFolder.id)
    expect(queries.at(-1)?.searchParams.get('ownerId')).toBe(owner.id)
    if (!archived) expect(queries.at(-1)?.searchParams.get('scope')).toBe('all')

    const open = (name: string) => page.getByRole('button', { name: '预览 ' + name, exact: true })
    await expect(open(denied.name)).toBeDisabled()
    await expect(open(pending.name)).toBeDisabled()
    await expect(open(allowed.name).locator('img')).toHaveAttribute('src', /thumb=allowed/)
    await expect(page.getByRole('checkbox', { name: '选择 ' + allowed.name })).toHaveCount(0)
    await open(allowed.name).click()
    const dialog = page.getByRole('dialog')
    const image = dialog.getByRole('img', { name: allowed.name })
    await expect(image).toHaveAttribute('src', /view=allowed/)
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
    await expect(dialog.getByRole('link')).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: /下载|分享/ })).toHaveCount(0)
    await expect(dialog.getByText('1 / 2', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '下一张' }).click()
    await expect(dialog.getByRole('img', { name: second.name })).toHaveAttribute('src', /view=second/)
    await dialog.getByRole('button', { name: '关闭' }).click()
    expect([...new Set(previews)].sort()).toEqual(['allowed:thumbnail', 'allowed:view', 'second:view'])
    expect(unexpected).toEqual([])

    await breadcrumbs.getByRole('button', { name: '相册', exact: true }).click()
    await expect(page.getByRole('button', { name: '打开文件夹 子目录', exact: true })).toBeVisible()
    await expect(breadcrumbs.getByRole('button', { name: '相册', exact: true })).toHaveAttribute('aria-current', 'location')
    await breadcrumbs.getByRole('button', { name: archived ? '返回已归档根目录' : '返回最近删除根目录', exact: true }).click()
    await page.getByRole('button', { name: '打开文件夹 相册', exact: true }).click()
    await page.getByRole('button', { name: '打开文件夹 子目录', exact: true }).click()
    await expect(open(allowed.name)).toBeEnabled()
    await page.getByLabel(archived ? '筛选所属用户' : '查看用户范围').selectOption(archived ? '' : 'shared')
    await expect(page.getByRole('button', { name: '打开文件夹 相册', exact: true })).toBeVisible()
    expect(queries.at(-1)?.searchParams.get('parentId')).toBe('')
    expect(queries.at(-1)?.searchParams.get('ownerId')).toBe('')
    if (!archived) expect(queries.at(-1)?.searchParams.get('scope')).toBe('shared')
  })

  if (archived) {
    test('archive search and restore remain independent of the preview button', async ({ page }) => {
      const { queries, previews, mutations } = await session(page)
      await archiveNav(page).click()
      const panel = page.locator('.admin-panel')
      await panel.getByLabel('筛选所属用户').selectOption(owner.id)
      await panel.getByLabel('搜索已删除文件').fill(allowed.name)
      const article = panel.locator('article').filter({ hasText: allowed.name })
      await article.getByRole('checkbox').check()
      await expect(article.getByRole('button', { name: '预览 ' + allowed.name })).toBeEnabled()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      expect(previews).not.toContain('allowed:view')
      expect(queries.at(-1)?.searchParams.get('ownerId')).toBe(owner.id)
      expect(queries.at(-1)?.searchParams.get('parentId')).toBe('')
      expect(queries.at(-1)?.searchParams.get('q')).toBe(allowed.name)
      page.once('dialog', dialog => dialog.accept())
      await panel.getByRole('button', { name: '恢复到回收站', exact: true }).click()
      await expect(panel.getByText('已恢复 1 项至回收站')).toBeVisible()
      expect(mutations).toEqual([{ ids: [allowed.id] }])
    })
  }
}

test.describe('mobile deleted video against the local API fixture', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('a retained video loads only in preview and remains archived', async ({ page, context, baseURL, browser }) => {
    const local = ['127.0.0.1', 'localhost', '[::1]']
    const origin = new URL(baseURL ?? '').origin
    if (!local.includes(new URL(origin).hostname)) throw new Error('The deleted video spec requires the local browser fixture')
    const restrictToLocal = (target: BrowserContext) => target.route('**/*', route => {
      const url = new URL(route.request().url())
      return ['http:', 'https:'].includes(url.protocol) && !local.includes(url.hostname) ? route.abort() : route.continue()
    })
    await restrictToLocal(context)
    const fixture = readFileSync('e2e/fixture-server.ts', 'utf8')
    async function login(target: Page, user: 'admin' | 'demo') {
      const key = user === 'admin' ? 'ADMIN_INITIAL_PASSWORD' : 'DEMO_INITIAL_PASSWORD'
      const password = fixture.match(new RegExp(`process\\.env\\.${key}\\s*=\\s*['"]([^'"]+)['"]`))?.[1]
      if (!password) throw new Error('Local fixture password missing')
      await target.goto('/')
      await target.getByLabel('用户名').fill(user)
      await target.getByLabel('密码').fill(password)
      await target.getByRole('button', { name: '登录', exact: true }).click()
      await expect(target.getByRole('heading', { name: '全部文件', exact: true })).toBeVisible()
    }
    await login(page, 'admin')
    const { csrfToken } = await (await page.request.get('/api/auth/me')).json()
    const headers = { 'X-CSRF-Token': csrfToken, Origin: origin }
    const name = `retained-${randomUUID()}.mp4`
    const create = await page.request.post('/api/folders', {
      headers, data: { name: `retained-folder-${randomUUID()}`, parentId: null },
    })
    expect(create.ok()).toBe(true)
    const folder = (await create.json()).item
    const folderButton = page.getByRole('button', { name: '打开文件夹 ' + folder.name, exact: true })
    const previewButton = page.getByRole('button', { name: '预览 ' + name, exact: true })
    await page.reload()
    await folderButton.click()
    await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeEnabled()
    await page.getByLabel('选择图片或视频').setInputFiles({
      name, mimeType: 'video/mp4', buffer: readFileSync('e2e/fixtures/video.mp4'),
    })
    await expect(previewButton).toBeVisible({ timeout: 20_000 })
    const active = await page.request.get('/api/files?' + new URLSearchParams({ parentId: folder.id, q: name }))
    expect(active.ok()).toBe(true)
    const file = (await active.json()).items[0]
    const trashed = await page.request.post('/api/files/trash', { headers, data: { ids: [folder.id] } })
    expect((await trashed.json()).results[0].ok).toBe(true)

    const previewRequests: string[] = [], mutations: string[] = [], videoRequests: string[] = []
    page.on('request', req => {
      const url = new URL(req.url())
      if (url.pathname.endsWith('/' + file.id + '/preview') && !url.searchParams.has('thumbnail')) previewRequests.push(url.pathname)
      if (url.pathname.startsWith('/api/') && req.method() !== 'GET') mutations.push(url.pathname)
      if (req.resourceType() === 'media') videoRequests.push(url.pathname)
    })
    const mobileNav = page.locator('.mobile-nav')
    await mobileNav.getByRole('button', { name: '回收站', exact: true }).click()
    await folderButton.click()
    await expect(previewButton).toBeVisible()
    expect(await page.locator('.file-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(2)
    await expect(page.locator('video')).toHaveCount(0)
    expect(previewRequests).toEqual([])
    expect(videoRequests).toEqual([])

    const archived = await page.request.post(`/api/trash/${folder.id}/archive`, { headers, data: {} })
    expect(archived.ok()).toBe(true)
    await mobileNav.getByRole('button', { name: '已删除文件', exact: true }).click()
    await folderButton.click()
    await expect(previewButton).toBeVisible()
    await expect(page.locator('video')).toHaveCount(0)
    expect(previewRequests).toEqual([])
    expect(videoRequests).toEqual([])

    await previewButton.click()
    const dialog = page.getByRole('dialog', { name, exact: true })
    const video = dialog.locator('video')
    await expect(video).toBeVisible()
    await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1)
    await expect(video).toHaveAttribute('controls', '')
    await expect(video).toHaveAttribute('playsinline', '')
    await expect(video).toHaveAttribute('controlslist', /nodownload/)
    await expect(dialog.getByRole('link')).toHaveCount(0)
    expect(previewRequests).toContain(`/api/admin/deleted-files/${file.id}/preview`)
    expect(videoRequests.length).toBeGreaterThan(0)
    expect(mutations).toEqual([])
    expect((await page.request.get(`/api/files/${file.id}/access`)).status()).toBe(404)
    const stillArchived = await page.request.get('/api/admin/deleted-files?' + new URLSearchParams({ parentId: folder.id }))
    expect((await stillArchived.json()).items).toEqual(expect.arrayContaining([expect.objectContaining({ id: file.id })]))

    const member = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    try {
      await restrictToLocal(member)
      const memberPage = await member.newPage()
      await login(memberPage, 'demo')
      await expect(memberPage.locator('.mobile-nav').getByRole('button', { name: '已删除文件', exact: true })).toHaveCount(0)
      expect((await memberPage.request.get(`/api/admin/deleted-files/${file.id}/preview`)).status()).toBe(403)
    } finally { await member.close() }
  })
})
