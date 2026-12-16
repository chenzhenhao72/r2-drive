import { expect, test, type Page } from '@playwright/test'

// These cases exercise the browser against the documented response shapes,
// including delegated and deliberately inconsistent (stale) permissions.
test.use({ trace:'off', screenshot:'off', video:'off', viewport:{width:1440,height:900} })
const href=process.env.PERMISSION_UI_TEST_ORIGIN || '/'
const ordinary=['files.list','files.preview','files.download','files.upload','files.mkdir','files.rename','files.move','files.trash','shares.manage','trash.list','trash.restore','trash.archive']
const catalog=[
  {key:'files.list',label:'列出文件',group:'文件',resource:true},
  {key:'files.download',label:'下载',group:'文件',resource:true},
  {key:'users.create',label:'创建用户',group:'管理',resource:false},
]
const node=(id:string,name:string,allowedActions:string[],kind='file')=>({
  id,name,kind,allowedActions,ownerId:'other',ownerName:'空间所有者',parentId:null,
  mimeType:kind==='file'?'image/png':null,sizeBytes:42,createdAt:'2026-01-01T00:00:00Z',deletedAt:null,hasThumbnail:false,
})
const list=(items:unknown[],more={})=>({items,total:items.length,page:1,pageSize:50,...more})

async function session(page:Page,globalActions:string[],handle:(url:URL,method:string,body:unknown)=>unknown,role='USER') {
  const requests:{path:string;method:string;body:unknown}[]=[]
  await page.route('**/api/**',async route=>{
    const req=route.request(), url=new URL(req.url()), method=req.method(),body=req.postData() ? req.postDataJSON() : null
    requests.push({path:url.pathname,method,body})
    const common:Record<string,unknown>={
      '/api/auth/me':{user:{id:'session-user',username:'测试用户',role,roles:[],globalActions},csrfToken:'fixture'},
      '/api/usage':{activeBytes:0,activeFiles:0,trashBytes:0,trashFiles:0},
      '/api/admin/permission-catalog':{items:catalog},
    }
    const value=handle(url,method,body) ?? common[url.pathname]
    await route.fulfill({status:value===undefined?404:200,json:value??{error:'Unexpected API request'}})
  })
  await page.goto(href)
  return requests
}
const nav=(page:Page)=>page.locator('.side-nav')
test('shared navigation uses folder rights and a preview signer does not create a download action',async({page})=>{
  const queries:string[]=[]
  const requests=await session(page,['files.list','files.mkdir'],(url)=>{
    if(url.pathname==='/api/files'){
      const scope=url.searchParams.get('scope'), parent=url.searchParams.get('parentId')
      queries.push(`${scope}:${parent}`)
      if(scope==='shared' && parent==='shared-folder')return list([
        node('preview','预览专用.png',['files.list','files.preview']),
        node('no-access','仅文件名.png',['files.list']),
        node('download','仅下载.png',['files.list','files.download']),
      ],{breadcrumbs:[{id:'shared-folder',name:'项目共享'}],allowedActions:[]})
      if(scope==='shared')return list([node('shared-folder','项目共享',['files.list'],'folder')],{breadcrumbs:[],allowedActions:[]})
      return list([node('own','仅可见.png',['files.list'])],{breadcrumbs:[],allowedActions:['files.mkdir']})
    }
    if(url.pathname==='/api/files/preview/access')return {viewUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',downloadUrl:null,thumbnailUrl:null,expiresAt:new Date(Date.now()+360_000).toISOString()}
    if(url.pathname==='/api/files/download/access')return {viewUrl:null,downloadUrl:null,thumbnailUrl:null,expiresAt:null}
  })
  await expect(page.getByRole('button',{name:'新建文件夹',exact:true})).toBeEnabled()
  await expect(page.getByLabel('选择图片或视频')).toBeDisabled()
  await expect(nav(page).getByRole('button',{name:'回收站'})).toHaveCount(0)
  await expect(nav(page).getByRole('button',{name:'用户管理'})).toHaveCount(0)
  await nav(page).getByRole('button',{name:'共享给我'}).click()
  await page.getByRole('button',{name:'打开文件夹 项目共享'}).click()
  await expect(page.getByRole('button',{name:'新建文件夹',exact:true})).toBeDisabled()
  await expect(page.getByRole('button',{name:'预览 仅文件名.png'})).toBeDisabled()
  const downloadCard=page.locator('article').filter({hasText:'仅下载.png'})
  await downloadCard.locator('summary').click()
  await downloadCard.getByRole('button',{name:'下载原文件'}).click()
  await expect(page.getByRole('alert')).toContainText('下载链接')
  await page.getByRole('button',{name:'预览 预览专用.png'}).click()
  const preview=page.getByRole('dialog',{name:'预览专用.png'})
  await expect(preview.locator('img')).toBeVisible()
  await expect(preview.getByRole('link',{name:'下载原文件'})).toHaveCount(0)
  expect(queries).toContain('shared:shared-folder')
  expect(requests.some(r=>r.path==='/api/files/no-access/access')).toBe(false)
})

test('delegated account creation sends only credentials and never loads roles or exposes init-only controls',async({page})=>{
  const requests=await session(page,['users.list','users.create','users.status'],(url,method)=>{
    if(url.pathname==='/api/admin/users' && method==='POST') return {}
    if(url.pathname==='/api/admin/users/member' && method==='PATCH') return {}
    if(url.pathname==='/api/admin/users')return list([{id:'member',username:'已有用户',role:'USER',status:'ACTIVE',roles:[],permissionOverrides:[],allowedActions:['users.status']}])
  })
  await nav(page).getByRole('button',{name:'用户管理'}).click()
  await expect(page.getByText('已有用户')).toBeVisible()
  await expect(page.getByRole('button',{name:'重置密码'})).toHaveCount(0)
  await expect(page.getByRole('button',{name:'删除账号'})).toHaveCount(0)
  await page.getByRole('button',{name:'编辑用户'}).click()
  const edit=page.getByRole('dialog',{name:'编辑用户'})
  await expect(edit.getByLabel('用户名')).toHaveCount(0)
  await expect(edit.getByLabel('角色',{exact:true})).toHaveCount(0)
  await edit.getByLabel('状态').selectOption('DISABLED')
  page.once('dialog',dialog=>dialog.accept())
  await edit.getByRole('button',{name:'保存用户'}).click()
  await expect(edit).toBeHidden()
  await page.getByRole('button',{name:'新建用户'}).click()
  const dialog=page.getByRole('dialog',{name:'新建用户'})
  await expect(dialog.getByLabel('角色',{exact:true})).toHaveCount(0)
  await dialog.getByLabel('用户名').fill('invitee')
  const password=crypto.randomUUID()
  await dialog.getByLabel('初始密码').fill(password)
  await dialog.getByRole('button',{name:'创建用户'}).click()
  await expect(dialog).toBeHidden()
  expect(requests.find(r=>r.path==='/api/admin/users'&&r.method==='POST')?.body).toEqual({username:'invitee',password})
  expect(requests.find(r=>r.path==='/api/admin/users/member'&&r.method==='PATCH')?.body).toEqual({status:'DISABLED'})
  expect(requests.some(r=>r.path==='/api/admin/roles'||r.path==='/api/admin/permission-catalog')).toBe(false)
})

test('access manager clones catalogue grants, sets multiple roles and explicit exceptions, and saves node rules',async({page})=>{
  const roles=[
    {id:'base',name:'基础人员',systemKey:'USER',description:null,permissions:{'files.list':'mine'}},
    {id:'team',name:'小组',systemKey:null,description:'组描述',permissions:{'files.download':'all','users.create':'all'}},
  ]
  const member={id:'member',username:'已有成员',role:'USER',status:'ACTIVE',roles:[roles[0]],permissionOverrides:[],allowedActions:['users.status','users.roles','users.edit']}
  const nodeRules=[{subjectType:'ROLE',subjectId:'team',action:'files.list',effect:'ALLOW'}]
  const requests=await session(page,[...ordinary,'roles.manage','permissions.manage','users.list','users.create','users.status'],(url)=>{
    if(url.pathname==='/api/files')return list([node('project','项目',['files.list'],'folder')],{breadcrumbs:[],allowedActions:ordinary})
    if(url.pathname==='/api/admin/roles')return list(roles)
    if(url.pathname==='/api/admin/users')return list([member])
    if(url.pathname==='/api/admin/users/member')return {}
    if(url.pathname==='/api/admin/files/project/permissions')return {rules:nodeRules}
  },'ADMIN')
  await nav(page).getByRole('button',{name:'角色管理'}).click()
  await page.locator('.admin-row').filter({hasText:'小组'}).getByRole('button',{name:'克隆角色'}).click()
  const clone=page.getByRole('dialog',{name:'克隆角色'})
  await clone.getByLabel('角色名称').fill('新组')
  await expect(clone.getByLabel('下载',{exact:true})).toHaveValue('all')
  await clone.getByLabel('下载',{exact:true}).selectOption('mine')
  await clone.getByRole('button',{name:'创建角色'}).click()
  await expect(clone).toBeHidden()
  expect(requests.find(r=>r.path==='/api/admin/roles'&&r.method==='POST')?.body).toEqual({name:'新组',description:'组描述',permissions:{'files.download':'mine','users.create':'all'}})
  await nav(page).getByRole('button',{name:'用户管理'}).click()
  await page.getByRole('button',{name:'编辑用户'}).click()
  const edit=page.getByRole('dialog',{name:'编辑用户'})
  await edit.getByLabel('角色',{exact:true}).selectOption(['base','team'])
  await edit.getByRole('button',{name:'添加权限例外'}).click()
  await edit.getByLabel('操作',{exact:true}).selectOption('files.download')
  await edit.getByLabel('效果').selectOption('DENY')
  await edit.getByText('有效权限预览',{exact:true}).click()
  const effective=edit.getByRole('row').filter({has:page.getByRole('rowheader',{name:'下载',exact:true})})
  await expect(effective.getByRole('cell').nth(0)).toContainText('拒绝')
  await expect(effective.getByRole('cell').nth(0)).toContainText('角色：小组')
  await expect(effective.getByRole('cell').nth(0)).toContainText('个人例外：拒绝')
  await expect(effective.getByRole('cell').nth(1)).toContainText('允许')
  await expect(effective.getByRole('cell').nth(1)).not.toContainText('个人例外')
  await edit.getByRole('button',{name:'保存用户'}).click()
  await expect(edit).toBeHidden()
  expect(requests.find(r=>r.path==='/api/admin/users/member'&&r.method==='PATCH')?.body).toMatchObject({roleIds:['base','team'],permissionOverrides:[{action:'files.download',scope:'mine',effect:'DENY'}]})
  await nav(page).getByRole('button',{name:'全部文件'}).click()
  const card=page.locator('article').filter({hasText:'项目'})
  await card.locator('summary').click()
  await card.getByRole('button',{name:'访问权限'}).click()
  const acl=page.getByRole('dialog',{name:'访问权限'})
  await expect(acl.getByLabel('对象',{exact:true})).toHaveValue('team')
  await acl.getByLabel('效果').selectOption('DENY')
  await acl.getByRole('button',{name:'保存权限'}).click()
  await expect(acl).toBeHidden()
  expect(requests.find(r=>r.path==='/api/admin/files/project/permissions'&&r.method==='PUT')?.body).toEqual({rules:[{...nodeRules[0],effect:'DENY'}]})
})

test('trash preserves a chosen owner and a node-only delegate can use shared trash', async({page})=>{
  const trashQueries:string[]=[]
  await session(page,['files.list','files.crossScope','users.list','trash.view','archive.view'],(url)=>{
    if(url.pathname==='/api/files')return list([],{breadcrumbs:[],allowedActions:['files.list']})
    if(url.pathname==='/api/admin/users')return list([{id:'other',username:'空间所有者',role:'USER',roles:[],permissionOverrides:[],allowedActions:[]}])
    if(url.pathname==='/api/trash'){
      const scope=url.searchParams.get('scope'), owner=url.searchParams.get('ownerId')
      trashQueries.push(`${scope}:${owner}`)
      return list([node('trash',scope==='shared'?'共享回收项':'指定用户回收项',['trash.list','trash.restore'])])
    }
    if(url.pathname==='/api/admin/deleted-files')return list([node('archive','只读归档',['archive.list'])])
  })
  await expect(nav(page).getByRole('button',{name:'已删除文件'})).toBeVisible()
  const scope=page.getByLabel('查看用户范围')
  await scope.selectOption('other')
  await nav(page).getByRole('button',{name:'回收站'}).click()
  await expect(page.getByText('指定用户回收项')).toBeVisible()
  await expect(scope).toHaveValue('other')
  expect(trashQueries).toEqual(['all:other'])
  const card=page.locator('article').filter({hasText:'指定用户回收项'})
  await card.locator('summary').click()
  await expect(card.getByRole('button',{name:'恢复',exact:true})).toBeVisible()
  await expect(card.getByRole('button',{name:'移出回收站',exact:true})).toHaveCount(0)
  await nav(page).getByRole('button',{name:'共享给我'}).click()
  await nav(page).getByRole('button',{name:'回收站'}).click()
  await expect(page.getByText('共享回收项')).toBeVisible()
  await expect(scope).toHaveValue('shared')
  expect(trashQueries).toEqual(['all:other','shared:'])
  await nav(page).getByRole('button',{name:'已删除文件'}).click()
  await expect(page.getByText('只读归档')).toBeVisible()
  await expect(page.getByRole('checkbox',{name:'选择 只读归档'})).toHaveCount(0)
})

test('move requires the current destination action, not merely visibility',async({page})=>{
  const source={...node('source','要移动.png',['files.list','files.move']),ownerId:'session-user'}
  const target={...node('target','可移入',['files.list','files.move'],'folder'),ownerId:'session-user'}
  const readOnly={...node('readonly','只读目录',['files.list'],'folder'),ownerId:'session-user'}
  const requests=await session(page,['files.list','files.move'],url=>{
    if(url.pathname==='/api/files/source')return {}
    if(url.pathname!=='/api/files')return
    const parent=url.searchParams.get('parentId')
    if(!parent)return list([source,target,readOnly],{breadcrumbs:[],allowedActions:['files.list']})
    return list([],{breadcrumbs:[{id:parent,name:parent==='target'?target.name:readOnly.name}],allowedActions:parent==='target'?['files.move']:[]})
  })
  const card=page.locator('article').filter({hasText:'要移动.png'})
  await card.locator('summary').click()
  await card.getByRole('button',{name:'移动',exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'移动到'})
  const submit=dialog.getByRole('button',{name:'移动到此处'})
  await dialog.getByRole('button',{name:'只读目录'}).click()
  await expect(dialog.getByRole('button',{name:'只读目录'})).toBeVisible()
  await expect(submit).toBeDisabled()
  await dialog.getByRole('button',{name:'根目录'}).click()
  await dialog.getByRole('button',{name:'可移入'}).click()
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(dialog).toBeHidden()
  expect(requests.filter(r=>r.method==='PATCH')).toEqual([{path:'/api/files/source',method:'PATCH',body:{parentId:'target'}}])
})

test('historical shares with no direct URL leave only permitted management controls',async({page})=>{
  await session(page,['files.list'],url=>{
    if(url.pathname==='/api/files')return list([node('shared','历史文件.png',['files.list','shares.manage'])],{breadcrumbs:[],allowedActions:[]})
    if(url.pathname==='/api/files/shared/share')return {share:{url:'/s/legacy',fileUrl:null,shareExpiresAt:null,legacy:true}}
  })
  const card=page.locator('article').filter({hasText:'历史文件.png'})
  await card.locator('summary').click()
  await card.getByRole('button',{name:'分享',exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'分享文件'})
  await expect(dialog.getByText('历史分享',{exact:true})).toBeVisible()
  await expect(dialog.getByRole('button',{name:'复制直链'})).toHaveCount(0)
  await expect(dialog.getByRole('button',{name:'撤销分享'})).toBeVisible()
})

test('new roles submit an empty grant map unless explicitly configured',async({page})=>{
  const requests=await session(page,['files.list','roles.manage'],url=>{
    if(url.pathname==='/api/files')return list([],{breadcrumbs:[],allowedActions:['files.list']})
    if(url.pathname==='/api/admin/roles')return list([{id:'base',name:'基础人员',systemKey:'USER',description:null,permissions:{'files.list':'mine'}}])
  },'ADMIN')
  await nav(page).getByRole('button',{name:'角色管理'}).click()
  await page.getByRole('button',{name:'新建角色'}).click()
  const dialog=page.getByRole('dialog',{name:'新建角色'})
  await expect(dialog.getByLabel('列出文件')).toHaveValue('')
  await expect(dialog.getByLabel('创建用户').locator('option[value=mine]')).toHaveCount(0)
  await dialog.getByLabel('角色名称').fill('空白角色')
  await dialog.getByRole('button',{name:'创建角色'}).click()
  await expect(dialog).toBeHidden()
  expect(requests.find(r=>r.path==='/api/admin/roles'&&r.method==='POST')?.body).toEqual({name:'空白角色',description:'',permissions:{}})
})

test('public preview-only and download-only links display different controls',async({page})=>{
  const future=new Date(Date.now()+360_000).toISOString()
  await page.route('**/api/public/shares/**',route=>{
    const preview=route.request().url().endsWith('/preview')
    return route.fulfill({json:{
      name:preview?'公开预览.png':'公开下载.png',mimeType:'image/png',sizeBytes:42,
      viewUrl:preview?'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7':null,
      downloadUrl:preview?null:'/fixture/download',expiresAt:future,
    }})
  })
  const shareUrl=(token:string)=>process.env.PERMISSION_UI_TEST_ORIGIN?`${process.env.PERMISSION_UI_TEST_ORIGIN}/s/${token}`:`/s/${token}`
  await page.goto(shareUrl('preview'))
  await expect(page.getByRole('heading',{name:'公开预览.png'})).toBeVisible()
  await expect(page.locator('.public-preview img')).toBeVisible()
  await expect(page.getByRole('link',{name:'下载文件'})).toHaveCount(0)
  await page.goto(shareUrl('download'))
  await expect(page.getByRole('heading',{name:'公开下载.png'})).toBeVisible()
  await expect(page.getByRole('link',{name:'下载文件'})).toHaveAttribute('href','/fixture/download')
  await expect(page.locator('.public-preview img')).toHaveCount(0)
})
