// Mocked browser acceptance. Start Vite on 127.0.0.1:5187 in this worktree.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {chromium} from 'playwright'
import {fixtureActor, locationRights, userRowRights, withRights} from './permission-fixture.mjs'

const origin=process.env.PERMISSION_UI_TEST_ORIGIN || 'http://127.0.0.1:5187'
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser=await chromium.launch({headless:true,...(existsSync(chrome)?{executablePath:chrome}:{})})
const context=await browser.newContext({viewport:{width:1280,height:800}})
const page=await context.newPage();page.setDefaultTimeout(4000);page.on('dialog',dialog=>dialog.accept())
const errors=[];page.on('pageerror',error=>errors.push(error.message))
const users=[{id:'admin',username:'admin',role:'ADMIN',roleId:'ra',roleName:'管理员',status:'ACTIVE'},{id:'u1',username:'alice',role:'USER',roleId:'ru',roleName:'普通用户',status:'DISABLED'},{id:'u2',username:'bob',role:'USER',roleId:'ru',roleName:'普通用户',status:'DELETED'}]
const roles=[{id:'ra',name:'管理员',description:'',systemKey:'ADMIN'},{id:'ru',name:'普通用户',description:'',systemKey:'USER'},{id:'rc',name:'成员',description:'',systemKey:null}]
roles.push(...Array.from({length:50},(_,i)=>({id:`r-${i}`,name:`额外角色-${i}`,description:'',systemKey:null})))
const nodes=[{id:'a',name:'A.png',ownerId:'admin',ownerName:'admin',kind:'file',parentId:null,mimeType:'image/png',sizeBytes:10,createdAt:'2026-01-01T00:00:00Z',deletedAt:null,hasThumbnail:false},{id:'b',name:'B.png',ownerId:'admin',ownerName:'admin',kind:'file',parentId:null,mimeType:'image/png',sizeBytes:10,createdAt:'2026-01-01T00:00:00Z',deletedAt:null,hasThumbnail:false}]
let share=null, heldA=[], delayA=false, failShareRead=false, requests=[], archives=Array.from({length:51},(_,i)=>({...nodes[0],id:`arch-${i}`,name:`已删除-${i}.png`,ownerId:'u2',ownerName:'bob',archivedAt:'2026-01-01T00:00:00Z'})), loginUser=users[0]
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));const until=async(fn)=>{for(let i=0;i<150;i++){if(fn())return;await wait(20)}throw Error('timed out waiting for request')}
await page.route('**/api/**',async route=>{
 const request=route.request(),url=new URL(request.url()),path=url.pathname,method=request.method(),body=request.postDataJSON?.(); requests.push({path,method,body,query:url.searchParams.toString()})
 const send=(value,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)})
 if(path==='/api/auth/me')return send({user:fixtureActor(loginUser),csrfToken:'csrf'})
 if(path==='/api/users')return send({items:users})
 if(path==='/api/usage')return send({activeBytes:10,trashBytes:20,archivedBytes:30,activeFiles:2,trashFiles:1,archivedFiles:51})
 if(path==='/api/files')return send({items:nodes.map(withRights),total:nodes.length,page:1,pageSize:50,breadcrumbs:[],allowedActions:locationRights})
 if(path==='/api/admin/permission-catalog')return send({items:[{key:'files.list',label:'浏览文件',group:'文件',resource:true}]})
 if(path==='/api/admin/roles' && method==='GET'){const p=Number(url.searchParams.get('page')||1);return send({items:roles.slice((p-1)*50,p*50),total:roles.length,page:p,pageSize:50})}
 if(path==='/api/admin/users' && method==='GET')return send({items:users.map(user=>({...fixtureActor(user),permissionOverrides:[],allowedActions:userRowRights})),total:users.length,page:1,pageSize:50})
 if(path==='/api/admin/deleted-files' && method==='GET'){const p=Number(url.searchParams.get('page')||1);return send({items:archives.slice((p-1)*50,p*50).map(withRights),total:archives.length,page:p,pageSize:50})}
 if(path==='/api/admin/deleted-files/restore' && method==='POST'){archives=archives.filter(item=>!body.ids.includes(item.id)||item.id==='arch-1');return send({results:body.ids.map(id=>id==='arch-1'?{id,ok:false,error:'保留失败'}:{id,ok:true})})}
 if(path==='/api/admin/users' && method==='POST'){assert.equal('status' in body,false);const item={id:'created',role:'USER',roleName:'普通用户',status:'ACTIVE',...body};delete item.password;users.push(item);return send({user:item})}
 if(path==='/api/admin/users/u2/restore' && method==='POST'){users[2].status='ACTIVE';return send({ok:true})}
 if(path==='/api/admin/users/u1/password' && method==='POST')return send({ok:true})
 if(path==='/api/admin/users/u1' && method==='PATCH'){Object.assign(users[1],body);return send({ok:true})}
 if(path==='/api/admin/roles' && method==='POST'){roles.push({id:'new',systemKey:null,...body});return send({ok:true})}
 const match=path.match(/^\/api\/files\/([ab])\/share$/)
 if(match){if(method==='GET' && failShareRead){failShareRead=false;return send({error:'读取失败'},503)};if(method==='GET' && match[1]==='a' && delayA)await new Promise(resolve=>heldA.push(resolve));if(method==='GET')return send({share:match[1]==='a'?share:{url:'/s/b',fileUrl:'/s/b/file',shareExpiresAt:null}});if(method==='POST'||method==='PATCH'){share={url:'/s/a',fileUrl:'/s/a/file',shareExpiresAt:body?.expiresAt||null};return send(share)};if(method==='DELETE'){share=null;return send({ok:true})}}
 return send({error:`unmocked ${method} ${path}`},404)
})
const dialog=()=>page.locator('dialog[open]')
async function openShare(name){const card=page.locator('.file-card').filter({has:page.getByRole('button',{name:`预览 ${name}`})});if(!await card.locator('details').evaluate(el=>el.open))await card.locator('summary').click();await card.getByRole('button',{name:'分享',exact:true}).click()}
try{
 await page.goto(origin);await page.getByRole('button',{name:'预览 A.png'}).waitFor()
 // Opening must be a read and not create a share; custom is converted to UTC.
 await openShare('A.png');await dialog().getByText('尚未创建分享').waitFor();assert.equal(requests.filter(r=>r.path.endsWith('/share')&&r.method==='POST').length,0)
 await dialog().getByLabel('有效期').selectOption('custom');await dialog().getByLabel('到期时间').fill('2035-03-04T12:30');await dialog().getByRole('button',{name:'创建分享'}).click();await dialog().getByLabel('分享链接').waitFor()
 const post=requests.find(r=>r.path.endsWith('/share')&&r.method==='POST');assert.equal(post.body.validity,'custom');assert.equal(post.body.expiresAt,new Date(2035,2,4,12,30).toISOString())
 await dialog().getByLabel('有效期').selectOption('1d');await dialog().getByRole('button',{name:'保存有效期'}).click();await until(()=>requests.some(r=>r.method==='PATCH'&&r.path.endsWith('/share')))
 await dialog().getByRole('button',{name:'撤销分享'}).click();await dialog().getByText('尚未创建分享').waitFor();await dialog().getByRole('button',{name:'关闭'}).click()
 // Backend returns shareExpiresAt, distinct from short-lived R2 access expiresAt.
 share={url:'/s/a',fileUrl:'/s/a/file',shareExpiresAt:'2020-01-01T00:00:00.000Z'};await openShare('A.png');await dialog().getByText(/分享已过期/).waitFor();await dialog().getByLabel('有效期').selectOption('1h');await dialog().getByRole('button',{name:'保存有效期'}).click();await until(()=>requests.filter(r=>r.method==='PATCH'&&r.path.endsWith('/share')).length===2);await dialog().getByRole('button',{name:'关闭'}).click()
 // A read failure must never make the UI assume there is no share.
 failShareRead=true;await openShare('A.png');await dialog().getByText('读取失败').waitFor();assert.equal(await dialog().getByRole('button',{name:'创建分享'}).count(),0);await dialog().getByRole('button',{name:'重新读取分享'}).click();await dialog().getByLabel('分享链接').waitFor();await dialog().getByRole('button',{name:'关闭'}).click()
 // An open dialog changes state when its share actually expires.
 share={url:'/s/a',fileUrl:'/s/a/file',shareExpiresAt:new Date(Date.now()+1300).toISOString()};await openShare('A.png');await dialog().getByText(/有效期至/).waitFor();await dialog().getByText(/分享已过期/).waitFor();await dialog().getByRole('button',{name:'关闭'}).click()
 // A stale read must not replace B's visible link.
 delayA=true;await openShare('A.png');await until(()=>heldA.length);await dialog().getByRole('button',{name:'关闭'}).click();await openShare('B.png');await dialog().getByLabel('分享链接').waitFor();heldA.shift()();await wait(100);assert.match(await dialog().getByLabel('分享链接').inputValue(),/\/s\/b$/);await dialog().getByRole('button',{name:'关闭'}).click()
 assert.match(await page.getByLabel('查看用户范围').innerText(),/alice（已停用）/);assert.match(await page.getByLabel('查看用户范围').innerText(),/bob（已删除）/);assert.match(await page.locator('.usage-card').innerText(),/已删除文件/);assert.match(await page.locator('.usage-card').innerText(),/仅统计原文件/)
 await page.locator('.side-nav').getByRole('button',{name:'用户管理'}).click();await page.getByRole('heading',{name:'用户管理'}).waitFor();await page.getByText('alice',{exact:true}).waitFor()
 await page.getByRole('button',{name:'新建用户'}).click();await dialog().getByLabel('用户名').fill('new-user');await dialog().getByLabel('角色').selectOption('r-49');assert.equal(await dialog().getByLabel('状态').count(),0);await dialog().getByLabel('初始密码').fill('test-password-3');await dialog().getByRole('button',{name:'创建用户'}).click();await until(()=>requests.some(r=>r.path==='/api/admin/users'&&r.method==='POST'&&r.body.username==='new-user'));assert.equal(requests.some(r=>r.path==='/api/admin/users/created'&&r.method==='PATCH'),false)
 const alice=page.locator('.admin-row').filter({hasText:'alice'});await alice.getByRole('button',{name:'重置密码'}).click();await dialog().getByLabel('新密码').fill('test-password-1');await dialog().getByRole('button',{name:'确认重置'}).click();await until(()=>requests.some(r=>r.path==='/api/admin/users/u1/password'&&r.body.password==='test-password-1'))
 const bob=page.locator('.admin-row').filter({hasText:'bob'});await bob.getByRole('button',{name:'恢复账号'}).click();await dialog().getByLabel('新密码').fill('test-password-2');await dialog().getByRole('button',{name:'确认恢复'}).click();await until(()=>requests.some(r=>r.path==='/api/admin/users/u2/restore'&&r.body.password==='test-password-2'))
 await page.locator('.side-nav').getByRole('button',{name:'角色管理'}).click();await page.getByRole('heading',{name:'角色管理'}).waitFor();const builtin=page.locator('.admin-row').filter({hasText:'管理员'});assert.equal(await builtin.getByRole('button',{name:'删除角色'}).isDisabled(),true);assert.equal(await builtin.getByRole('button',{name:'编辑角色'}).isDisabled(),true)
 await page.getByRole('button',{name:'新建角色'}).click();await dialog().getByLabel('角色名称').fill('新成员');await dialog().getByRole('button',{name:'创建角色'}).click();await until(()=>requests.some(r=>r.path==='/api/admin/roles'&&r.method==='POST'&&r.body.name==='新成员'))
 await page.getByRole('button',{name:'下一页'}).click();await page.locator('.admin-panel').getByText('额外角色-47').waitFor()
 await page.locator('.side-nav').getByRole('button',{name:'已删除文件'}).click();await page.getByRole('heading',{name:'已删除文件'}).waitFor();assert.match(await page.locator('.admin-panel').innerText(),/R2.*不.*释放空间/);await page.waitForFunction(()=>[...document.querySelectorAll('.admin-panel button')].some(b=>b.textContent?.trim()==='下一页'&&!b.disabled));await page.getByLabel('搜索已删除文件').fill('已删除');assert.equal(await page.getByRole('button',{name:'下一页'}).isDisabled(),true,'paging disabled while search debounce is pending');await page.getByRole('button',{name:'下一页'}).click();await page.getByText('已删除-50.png').waitFor();await page.getByRole('checkbox',{name:'选择 已删除-50.png'}).check();await page.getByRole('button',{name:'恢复到回收站'}).click();await until(()=>requests.some(r=>r.path==='/api/admin/deleted-files/restore'&&r.body.ids.includes('arch-50')))
 await page.getByRole('checkbox',{name:'选择 已删除-0.png'}).check();await page.getByRole('checkbox',{name:'选择 已删除-1.png'}).check();await page.getByRole('button',{name:'恢复到回收站'}).click();await page.getByRole('alert').getByText(/保留失败/).waitFor()
 await page.screenshot({path:'.runtime/frontend-retention-backup/admin-desktop.png',fullPage:true});await page.setViewportSize({width:768,height:1024});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'tablet overflow');await page.screenshot({path:'.runtime/frontend-retention-backup/admin-tablet.png',fullPage:true})
 await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile archive overflow');await page.locator('.mobile-nav').getByRole('button',{name:'用户管理'}).click();await page.getByRole('heading',{name:'用户管理'}).waitFor();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile users overflow');await page.screenshot({path:'.runtime/frontend-retention-backup/admin-mobile.png',fullPage:true})
 loginUser=users[1];await page.reload();await page.getByRole('button',{name:'预览 A.png'}).waitFor();assert.equal(await page.getByRole('button',{name:'用户管理'}).count(),0)
 assert.deepEqual(errors,[]);console.log('PASS mocked retention/share admin UI (desktop and 390px; not a physical device)')
}finally{heldA.splice(0).forEach(resolve=>resolve());await context.close();await browser.close()}
