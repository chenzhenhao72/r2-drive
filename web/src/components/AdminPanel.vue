<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api, ApiError } from '../api'
import { canOpenNode, itemOpenLabel, usePreviewThumbnails } from '../file-preview'
import { allNodesAllow, catalogue, catalogueGroups, duplicateRule, hasGlobal, hasNode, listAll } from '../access-control'
import { archivedQuery, isBuiltinRole, ownerLabel, resetUserPassword, restoreArchived, restoreUser } from '../retention'
import { errorMessage, formatBytes, formatDate } from '../utils'
import type { AccountStatus, AdminPage, AdminUser, Breadcrumb, DriveNode, PermissionItem, PermissionScope, Role, Rule, TrashPage, User } from '../types'
import FilePreviewDialog from './FilePreviewDialog.vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import PermissionOverrides from './PermissionOverrides.vue'
import EffectivePermissions from './EffectivePermissions.vue'

const props=defineProps<{view:'users'|'roles'|'archived';user:User;users:User[]}>()
const emit=defineEmits<{changed:[]}>()
const list=ref<AdminUser[]>([]), roles=ref<Role[]>([]), archived=ref<DriveNode[]>([])
const page=ref(1), total=ref(0), loading=ref(false), busy=ref(false), error=ref(''), notice=ref('')
const searchDraft=ref(''), search=ref(''), owner=ref(''), selected=ref<string[]>([])
const parentId=ref<string|null>(null), crumbs=ref<Breadcrumb[]>([]), previewNode=ref<DriveNode|null>(null)
const {thumbUrls,thumbSequence,clear:clearThumbnails,queue:queueThumbnails,retry:retryThumbnail}=usePreviewThumbnails()
const can=(action:string)=>hasGlobal(props.user,action)
const rowCan=(item:AdminUser | null,action:string)=>item?.allowedActions?.includes(action)===true
const canEditUser=(item:AdminUser)=>item.status!=='DELETED' && (
  rowCan(item,'users.edit') || rowCan(item,'users.roles') || (can('users.status') && rowCan(item,'users.status'))
)
let sequence=0, formSequence=0, timer:ReturnType<typeof setTimeout>|undefined
const pages=computed(()=>Math.max(1,Math.ceil(total.value/50)))
const searchPending=computed(()=>searchDraft.value.trim()!==search.value)
const title=computed(()=>({users:'用户管理',roles:'角色管理',archived:'已删除文件'}[props.view]))
const canSelect=(node:DriveNode)=>!parentId.value && hasNode(node,'archive.restore') && !node.purgePending
const restorable=computed(()=>archived.value.filter(canSelect))
const allSelected=computed(()=>restorable.value.length>0 && restorable.value.every(node=>selected.value.includes(node.id)))
const selectionAllowed=computed(()=>allNodesAllow(restorable.value,selected.value,'archive.restore'))
const statusLabel=(status?:AccountStatus)=>({ACTIVE:'正常',DISABLED:'已停用',DELETED:'已删除'}[status || 'ACTIVE'])
const userRoles=(item:AdminUser)=>item.roles?.map(role=>role.name).join('、') || (item.roles ? '—' : item.roleName || '—')

async function load(keepError=false) {
  const turn=++sequence, view=props.view
  loading.value=true; previewNode.value=null; clearThumbnails(); if(!keepError)error.value=''
  try {
    if(view==='users' && !can('users.list')) {list.value=[]; total.value=0; return}
    const query=new URLSearchParams({page:String(page.value),q:search.value})
    if(view==='roles') {
      const result=await api.request<AdminPage<Role>>(`/api/admin/roles?${query}`)
      if(turn!==sequence)return
      roles.value=result.items; total.value=result.total
    } else if(view==='users') {
      const result=await api.request<AdminPage<AdminUser>>(`/api/admin/users?${query}`)
      if(turn!==sequence)return
      list.value=result.items; total.value=result.total
    } else {
      const result=await api.request<TrashPage>(`/api/admin/deleted-files?${archivedQuery(page.value,search.value,owner.value,parentId.value)}`)
      if(turn!==sequence)return
      archived.value=result.items; total.value=result.total; selected.value=[]; crumbs.value=result.breadcrumbs ?? []
      if (page.value<=pages.value) queueThumbnails(result.items,'archive')
    }
    if(page.value>pages.value){page.value=pages.value;void load(keepError)}
  } catch(e) {
    if(turn!==sequence)return
    if(view==='archived' && parentId.value && e instanceof ApiError && e.status===404){navigateArchive(null);return}
    list.value=[];roles.value=[];archived.value=[];crumbs.value=[];selected.value=[];total.value=0;error.value=errorMessage(e)
  } finally {if(turn===sequence)loading.value=false}
}
watch(()=>props.view,()=>{
  clearTimeout(timer);formSequence++;page.value=1;searchDraft.value='';search.value='';owner.value='';selected.value=[];notice.value=''
  parentId.value=null;crumbs.value=[];userOpen.value=false;roleOpen.value=false;passwordOpen.value=false;void load()
})
watch(searchDraft,value=>{
  clearTimeout(timer);selected.value=[]
  if(value.trim()!==search.value)timer=setTimeout(()=>{search.value=value.trim();page.value=1;void load()},300)
})
onBeforeUnmount(()=>{sequence++;formSequence++;clearTimeout(timer)})
function navigateArchive(id:string|null) {
  clearTimeout(timer); parentId.value=id; page.value=1; searchDraft.value=''; search.value=''; selected.value=[]; notice.value=''
  void load()
}
function changeArchiveOwner() {
  clearTimeout(timer); parentId.value=null; crumbs.value=[]; page.value=1; search.value=searchDraft.value.trim(); selected.value=[]; notice.value=''
  void load()
}
function openArchive(node:DriveNode) {
  if(loading.value || searchPending.value || busy.value || !canOpenNode(node,'archive'))return
  if(node.kind==='folder')navigateArchive(node.id)
  else previewNode.value=node
}
function setPage(value:number){if(value>=1 && value<=pages.value && !loading.value && !searchPending.value){page.value=value;void load()}}
function toggle(id:string){
  if(!restorable.value.some(node=>node.id===id))return
  selected.value=selected.value.includes(id)?selected.value.filter(x=>x!==id):[...selected.value,id]
}
function toggleAll(){selected.value=allSelected.value?[]:restorable.value.map(node=>node.id)}

const userOpen=ref(false), editUser=ref<AdminUser|null>(null), username=ref(''), roleIds=ref<string[]>([])
const userStatus=ref<'ACTIVE'|'DISABLED'>('ACTIVE'), userPassword=ref(''), modalError=ref('')
const assignableRoles=ref<Role[]>([]), items=ref<PermissionItem[]>([]), overrides=ref<Rule[]>([]), formLoading=ref(false)
const changeName=computed(()=>!editUser.value || rowCan(editUser.value,'users.edit'))
const changeRoles=computed(()=>can('roles.manage') && (!editUser.value || rowCan(editUser.value,'users.roles')))
const changeRules=computed(()=>can('permissions.manage') && changeRoles.value)
const changeStatus=computed(()=>!!editUser.value && can('users.status') && rowCan(editUser.value,'users.status'))
const builtinSelected=computed(()=>roleIds.value.some(id=>assignableRoles.value.some(role=>role.id===id && role.systemKey==='ADMIN')))
const formReady=ref(false)
watch(userOpen,open=>{if(!open){formSequence++;userPassword.value=''}})
async function openUser(item?:AdminUser){
  if(busy.value || (item ? !canEditUser(item) : !can('users.create')))return
  const turn=++formSequence
  editUser.value=item || null;username.value=item?.username || ''
  roleIds.value=item?.roles?.map(role=>role.id) ?? (item?.roleId?[item.roleId]:[])
  if(item?.roleId && roleIds.value.includes(item.roleId))roleIds.value=[item.roleId,...roleIds.value.filter(id=>id!==item.roleId)]
  overrides.value=(item?.permissionOverrides || []).map(rule=>({...rule}))
  userStatus.value=item?.status==='DISABLED'?'DISABLED':'ACTIVE';userPassword.value='';modalError.value='';userOpen.value=true
  formReady.value=false;formLoading.value=changeRoles.value || changeRules.value
  try{
    const [choices,actions]=await Promise.all([
      changeRoles.value ? listAll<Role>(api.request,'/api/admin/roles') : [],
      changeRules.value ? catalogue(api.request) : [],
    ])
    if(turn!==formSequence)return
    assignableRoles.value=choices;items.value=actions
    if(!item && changeRoles.value){const basic=choices.find(role=>role.systemKey==='USER'); if(basic)roleIds.value=[basic.id]}
    formReady.value=true
  }catch(e){if(turn===formSequence)modalError.value=errorMessage(e)}
  finally{if(turn===formSequence)formLoading.value=false}
}
async function saveUser(){
  const item=editUser.value
  if(busy.value || !formReady.value || (item ? !canEditUser(item) : !can('users.create')))return
  if(changeName.value && !username.value.trim()){modalError.value='请填写用户名';return}
  if(changeRoles.value && builtinSelected.value && roleIds.value.length>1){modalError.value='内置管理员无需叠加其他角色';return}
  if(changeRules.value && !builtinSelected.value && duplicateRule(overrides.value)){modalError.value='同一操作和范围只能有一条权限例外';return}
  if(!item && userPassword.value.length<8){modalError.value='密码至少需要 8 个字符';return}
  if(item?.id===props.user.id && changeStatus.value && userStatus.value==='DISABLED'){modalError.value='请由其他管理员停用当前账号';return}
  if(item && changeStatus.value && item.status!==userStatus.value && userStatus.value==='DISABLED' && !window.confirm(`确定停用 ${item.username}？该账号将停止登录，文件保留在 R2，不会释放空间。`))return
  const primary=item?.roleId
  const assigned=primary && roleIds.value.includes(primary) ? [primary,...roleIds.value.filter(id=>id!==primary)] : roleIds.value
  const body={
    ...(changeName.value ? {username:username.value.trim()} : {}),
    ...(changeRoles.value ? {roleIds:assigned} : {}),
    ...(changeRules.value ? {permissionOverrides:builtinSelected.value?[]:overrides.value} : {}),
    ...(item ? (changeStatus.value ? {status:userStatus.value}: {}) : {password:userPassword.value}),
  }
  busy.value=true;modalError.value=''
  try {
    await api.request(item?`/api/admin/users/${encodeURIComponent(item.id)}`:'/api/admin/users',{method:item?'PATCH':'POST',body})
    userOpen.value=false;userPassword.value=''
    notice.value=item?'用户已更新':!changeRoles.value || !roleIds.value.length?'用户已创建，等待分配角色':'用户已创建'
    if(item?.id===props.user.id && changeName.value && body.username!==props.user.username){window.location.reload();return}
    emit('changed');void load()
  }catch(e){modalError.value=errorMessage(e)}finally{busy.value=false}
}
async function deleteUser(item:AdminUser){
  if(!rowCan(item,'users.delete') || busy.value || item.id===props.user.id || item.status==='DELETED')return
  if(!window.confirm(`确定删除账号 ${item.username}？账号将停止登录，文件保留在 R2 且不会释放空间；需要时可恢复账号。`))return
  busy.value=true;error.value=''
  try{await api.request(`/api/admin/users/${encodeURIComponent(item.id)}`,{method:'DELETE'});notice.value='账号已删除，文件仍保留在 R2';emit('changed');void load()}catch(e){error.value=errorMessage(e)}finally{busy.value=false}
}
const passwordOpen=ref(false), passwordTarget=ref<AdminUser|null>(null), passwordMode=ref<'reset'|'restore'>('reset'), password=ref('')
watch(passwordOpen,open=>{if(!open)password.value=''})
const passwordAction=(mode:'reset'|'restore')=>mode==='restore'?'users.restore':'users.password'
function openPassword(item:AdminUser,mode:'reset'|'restore'){
  if(busy.value || !rowCan(item,passwordAction(mode)))return
  passwordTarget.value=item;passwordMode.value=mode;password.value='';modalError.value='';passwordOpen.value=true
}
async function savePassword(){
  const item=passwordTarget.value;if(!item||busy.value||!rowCan(item,passwordAction(passwordMode.value)))return
  if(password.value.length<8){modalError.value='密码至少需要 8 个字符';return}
  busy.value=true;modalError.value=''
  try{
    if(passwordMode.value==='restore')await restoreUser(api.request,item.id,password.value)
    else await resetUserPassword(api.request,item.id,password.value)
    password.value='';passwordOpen.value=false;notice.value=passwordMode.value==='restore'?'账号已恢复；已删除文件仍需从管理页面恢复至回收站':'密码已重置';emit('changed');void load()
  }catch(e){modalError.value=errorMessage(e)}finally{busy.value=false}
}

const roleOpen=ref(false), editRole=ref<Role|null>(null), cloneSource=ref<Role|null>(null), roleName=ref(''), roleDescription=ref('')
const grants=ref<Record<string,PermissionScope|''>>({})
const groups=computed(()=>catalogueGroups(items.value))
watch(roleOpen,open=>{if(!open)formSequence++})
async function openRole(item?:Role,clone=false){
  if(!can('roles.manage') || busy.value || (item && (clone?item.systemKey==='ADMIN':isBuiltinRole(item))))return
  const turn=++formSequence
  editRole.value=clone?null:item||null;cloneSource.value=clone?item||null:null
  roleName.value=clone?`${item?.name.slice(0,95)}（副本）`:item?.name||''
  roleDescription.value=item?.description||'';grants.value={};modalError.value='';roleOpen.value=true;formReady.value=false;formLoading.value=true
  try{
    const actions=await catalogue(api.request)
    if(turn!==formSequence)return
    items.value=actions
    grants.value={...item?.permissions}
    formReady.value=true
  }catch(e){if(turn===formSequence)modalError.value=errorMessage(e)}
  finally{if(turn===formSequence)formLoading.value=false}
}
async function saveRole(){
  if(!can('roles.manage') || busy.value || !formReady.value || !roleName.value.trim())return
  const permissions=Object.fromEntries(items.value.flatMap(item=>{
    const scope=grants.value[item.key]
    return (scope==='all' || (scope==='mine' && item.resource)) ? [[item.key,scope]] : []
  }))
  busy.value=true;modalError.value=''
  try{await api.request(editRole.value?`/api/admin/roles/${encodeURIComponent(editRole.value.id)}`:'/api/admin/roles',{method:editRole.value?'PATCH':'POST',body:{name:roleName.value.trim(),description:roleDescription.value.trim(),permissions}});roleOpen.value=false;notice.value=editRole.value?'角色已更新':'角色已创建';emit('changed');void load()}catch(e){modalError.value=errorMessage(e)}finally{busy.value=false}
}
async function deleteRole(item:Role){
  if(!can('roles.manage') || isBuiltinRole(item)||busy.value||!window.confirm(`确定删除角色 ${item.name}？已分配的角色需先调整。`))return
  busy.value=true;error.value=''
  try{await api.request(`/api/admin/roles/${encodeURIComponent(item.id)}`,{method:'DELETE'});notice.value='角色已删除';emit('changed');void load()}catch(e){error.value=errorMessage(e)}finally{busy.value=false}
}
async function restoreFiles(){
  if(!selectionAllowed.value||busy.value||loading.value||searchPending.value)return
  if(!window.confirm(`确定将选中的 ${selected.value.length} 项恢复到回收站？文件仍保留在 R2，不会释放空间。`))return
  busy.value=true;error.value='';notice.value=''
  try{const result=await restoreArchived(api.request,selected.value);const failures=result.filter(r=>!r.ok);const ok=result.length-failures.length;if(ok)notice.value=`已恢复 ${ok} 项至回收站`;if(failures.length)error.value=failures.map(r=>`${archived.value.find(n=>n.id===r.id)?.name||r.id}：${r.error||'恢复失败'}`).join('；');emit('changed');void load(true)}catch(e){error.value=errorMessage(e)}finally{busy.value=false}
}
void load()
</script>

<template>
  <section class="workspace admin-panel">
    <div class="page-heading"><div><p class="eyebrow">管理空间</p><h1>{{ title }}</h1><p v-if="view==='users'" class="muted">管理账号、角色和登录状态。删除账号后文件保留在 R2，不会释放空间。</p><p v-else-if="view==='roles'" class="muted">内置角色只读。自定义角色可按操作配置授权范围。</p><p v-else class="muted">有预览权限的文件可直接打开。原文件保留在 R2；恢复后先进入回收站。</p></div><button v-if="view==='users' && can('users.create')" class="button primary" @click="openUser()"><Icon name="plus" />新建用户</button><button v-else-if="view==='roles' && can('roles.manage')" class="button primary" @click="openRole()"><Icon name="plus" />新建角色</button></div>
    <div v-if="view!=='users' || can('users.list')" class="admin-filters"><label class="search-box"><Icon name="search" :size="17"/><input v-model="searchDraft" type="search" maxlength="255" :placeholder="view==='users'?'搜索用户名':view==='roles'?'搜索角色':'搜索已删除文件'" :aria-label="view==='users'?'搜索用户名':view==='roles'?'搜索角色':'搜索已删除文件'" /></label><label v-if="view==='archived' && users.length" class="admin-owner">所属用户<select v-model="owner" aria-label="筛选所属用户" :disabled="busy" @change="changeArchiveOwner"><option value="">全部可见用户</option><option v-for="person in users" :key="person.id" :value="person.id">{{ ownerLabel(person) }}</option></select></label></div>
    <nav v-if="view==='archived'" class="breadcrumbs archive-breadcrumbs" aria-label="当前位置">
      <button aria-label="返回已归档根目录" :aria-current="!parentId ? 'location' : undefined" :disabled="busy" @click="navigateArchive(null)">已归档</button>
      <template v-for="crumb in crumbs" :key="crumb.id"><Icon name="chevron" :size="14"/><button :aria-current="crumb.id===parentId ? 'location' : undefined" :disabled="busy" @click="navigateArchive(crumb.id)">{{ crumb.name }}</button></template>
    </nav>
    <p v-if="notice" class="status-message" role="status">{{ notice }}</p><p v-if="error" class="form-error page-error" role="alert">{{ error }}</p>
    <div v-if="view==='archived' && selected.length" class="selection-bar"><span>已选择 {{ selected.length }} 项</span><button class="button secondary" :disabled="busy||loading||!selectionAllowed" @click="restoreFiles">恢复到回收站</button></div>
    <div v-if="view!=='users' || can('users.list')" class="admin-list" :aria-busy="loading || searchPending">
      <div v-if="view==='archived' && archived.length && !loading && !searchPending" class="admin-list-head"><label v-if="restorable.length"><input type="checkbox" :checked="allSelected" @change="toggleAll" /> 全选本页</label><span>{{ total }} 项</span></div>
      <div v-if="loading || searchPending" class="empty"><span class="spinner"></span><p>正在加载…</p></div>
      <template v-else-if="view==='users'">
        <article v-for="item in list" :key="item.id" class="admin-row">
          <div class="admin-row-main"><strong>{{ item.username }}</strong><div class="admin-meta"><span>{{ userRoles(item) }}</span><span :class="['status-pill',item.status?.toLowerCase()]">{{ statusLabel(item.status) }}</span><span v-if="item.permissionPending" class="status-pill">待分配角色</span></div></div>
          <div class="admin-row-actions">
            <template v-if="item.status!=='DELETED'">
              <button v-if="canEditUser(item)" class="button secondary small" @click="openUser(item)">编辑用户</button>
              <button v-if="rowCan(item,'users.password')" class="button secondary small" @click="openPassword(item,'reset')">重置密码</button>
              <button v-if="rowCan(item,'users.delete')" class="button danger small" :disabled="busy || item.id===user.id" @click="deleteUser(item)">删除账号</button>
            </template>
            <button v-else-if="rowCan(item,'users.restore')" class="button secondary small" @click="openPassword(item,'restore')">恢复账号</button>
          </div>
        </article>
        <p v-if="!list.length" class="admin-empty">暂无用户</p>
      </template>
      <template v-else-if="view==='roles'">
        <article v-for="role in roles" :key="role.id" class="admin-row"><div class="admin-row-main"><strong>{{ role.name }}</strong><div class="admin-meta"><span>{{ role.description || (isBuiltinRole(role)?'内置角色':'自定义角色') }}</span><span v-if="isBuiltinRole(role)" class="status-pill">内置</span></div></div><div class="admin-row-actions"><button class="button secondary small" :disabled="isBuiltinRole(role)" @click="openRole(role)">编辑角色</button><button v-if="role.systemKey!=='ADMIN'" class="button secondary small" @click="openRole(role,true)">克隆角色</button><button class="button danger small" :disabled="isBuiltinRole(role)||busy" @click="deleteRole(role)">删除角色</button></div></article><p v-if="!roles.length" class="admin-empty">暂无角色</p>
      </template>
      <template v-else>
        <article v-for="node in archived" :key="node.id" class="admin-row">
          <label v-if="canSelect(node)" class="admin-file-check"><input type="checkbox" :checked="selected.includes(node.id)" :aria-label="`选择 ${node.name}`" @change="toggle(node.id)" /></label>
          <div class="admin-row-main">
            <button type="button" class="archive-open" :disabled="busy || !canOpenNode(node,'archive')" :aria-label="itemOpenLabel(node)" @click="openArchive(node)">
              <img v-if="thumbUrls[node.id]" :key="`${thumbSequence}-${thumbUrls[node.id]}`" :src="thumbUrls[node.id]" :data-thumbnail-sequence="thumbSequence" alt="" loading="lazy" @error="retryThumbnail(node,'archive',$event)" />
              <Icon v-else :name="node.kind==='folder' ? 'folder' : node.mimeType?.startsWith('video/') ? 'video' : 'image'" :size="18" />
              <strong :title="node.name">{{ node.name }}</strong>
            </button>
            <div class="admin-meta"><span>{{ node.ownerName }}</span><span>{{ node.kind==='folder'?'文件夹':formatBytes(node.sizeBytes) }}</span><span>删除于 {{ formatDate(node.archivedAt || null) }}</span></div>
            <span v-if="node.purgePending" class="purge-badge" title="历史删除可能已部分执行，请联系管理员核查">历史删除待核查</span>
          </div>
        </article>
        <p v-if="!archived.length" class="admin-empty">{{ search ? '没有找到相关文件' : parentId ? '文件夹里没有项目' : '暂无已删除文件' }}</p>
      </template>
    </div>
    <div v-if="view!=='users' || can('users.list')" class="pagination"><span>每页 50 项 · 共 {{ total }} 项</span><div><button class="button secondary small" :disabled="page<=1||loading||searchPending" @click="setPage(page-1)">上一页</button><span>{{ page }} / {{ pages }}</span><button class="button secondary small" :disabled="page>=pages||loading||searchPending" @click="setPage(page+1)">下一页</button></div></div>
  </section>
  <FilePreviewDialog v-if="view==='archived'" v-model="previewNode" :items="archived" mode="archive" />
  <Modal v-model="userOpen" :title="editUser?'编辑用户':'新建用户'">
    <form class="form-stack" @submit.prevent="saveUser">
      <p v-if="formLoading" class="muted" role="status">正在读取角色和权限…</p>
      <p v-if="editUser && !changeName" class="muted">{{ editUser.username }}</p>
      <label v-if="changeName">用户名<input v-model="username" required maxlength="255" autocomplete="off" /></label>
      <template v-if="changeRoles && formReady">
        <label>角色<select v-model="roleIds" multiple aria-label="角色" aria-describedby="roles-help"><option v-for="role in assignableRoles" :key="role.id" :value="role.id">{{ role.name }}{{ role.systemKey==='ADMIN'?'（管理员权限）':'' }}</option></select></label>
        <p id="roles-help" class="permission-help muted">可多选；未分配角色的账号暂不可登录。内置管理员单独分配。</p>
      </template>
      <p v-else-if="!editUser && !changeRoles" class="permission-help muted">账号创建后等待管理员分配角色，暂不可登录。</p>
      <label v-if="changeStatus">状态<select v-model="userStatus"><option value="ACTIVE">正常</option><option value="DISABLED" :disabled="editUser?.id===user.id">停用</option></select></label>
      <label v-if="!editUser">初始密码<input v-model="userPassword" type="password" minlength="8" required autocomplete="new-password" /></label>
      <PermissionOverrides v-if="formReady && changeRules && !builtinSelected" v-model="overrides" :items="items" :disabled="busy" />
      <EffectivePermissions v-if="formReady && changeRules" :items="items" :roles="assignableRoles.filter(role=>roleIds.includes(role.id))" :overrides="overrides" />
      <p v-if="modalError" class="form-error" role="alert">{{ modalError }}</p>
      <div class="modal-actions"><button type="button" class="button secondary" @click="userOpen=false">取消</button><button class="button primary" :disabled="busy || !formReady">{{ editUser?'保存用户':'创建用户' }}</button></div>
    </form>
  </Modal>
  <Modal v-model="passwordOpen" :title="passwordMode==='restore'?'恢复账号':'重置密码'"><form class="form-stack" @submit.prevent="savePassword"><p class="modal-description">{{ passwordTarget?.username }} · {{ passwordMode==='restore'?'设置新密码并恢复登录，文件需另行恢复。':'手动设置该账号的新密码。' }}</p><label>新密码<input v-model="password" type="password" minlength="8" required autocomplete="new-password" /></label><p v-if="modalError" class="form-error" role="alert">{{ modalError }}</p><div class="modal-actions"><button type="button" class="button secondary" @click="passwordOpen=false">取消</button><button class="button primary" :disabled="busy">{{ passwordMode==='restore'?'确认恢复':'确认重置' }}</button></div></form></Modal>
  <Modal v-model="roleOpen" :title="editRole?'编辑角色':cloneSource?'克隆角色':'新建角色'">
    <form class="form-stack" @submit.prevent="saveRole">
      <p class="permission-help muted">{{ cloneSource ? `从「${cloneSource.name}」复制授权；不会复制成员。` : editRole ? '选择角色授予的操作和范围。' : '默认没有授权；请选择需要授予的操作。' }}</p>
      <label>角色名称<input v-model="roleName" maxlength="100" required /></label><label>角色描述<input v-model="roleDescription" maxlength="255" /></label>
      <p v-if="formLoading" class="muted" role="status">正在读取操作目录…</p>
      <button v-if="formReady" type="button" class="button secondary small" :disabled="busy" @click="grants={}">清空授权</button>
      <fieldset v-for="[group, options] in groups" v-show="formReady" :key="group" class="permission-group" :disabled="busy">
        <legend>{{ group }}</legend>
        <div v-for="action in options" :key="action.key" class="permission-grant">
          <label :for="`grant-${action.key}`">{{ action.label }}</label>
          <select :id="`grant-${action.key}`" :value="grants[action.key] || ''" @change="grants[action.key]=($event.target as HTMLSelectElement).value as PermissionScope|''">
            <option value="">无授权</option><option v-if="action.resource" value="mine">仅自己的空间</option><option value="all">{{ action.resource?'所有空间':'全局' }}</option>
          </select>
        </div>
      </fieldset>
      <p v-if="modalError" class="form-error" role="alert">{{ modalError }}</p>
      <div class="modal-actions"><button type="button" class="button secondary" @click="roleOpen=false">取消</button><button class="button primary" :disabled="busy || !formReady">{{ editRole?'保存角色':'创建角色' }}</button></div>
    </form>
  </Modal>
</template>

<style scoped>
.archive-breadcrumbs { margin-bottom: 16px; }
.archive-open { display: flex; align-items: center; gap: 8px; max-width: 100%; min-height: 30px; padding: 0; border: 0; background: none; color: #263c59; font-size: 14px; text-align: left; }
.archive-open:not(:disabled):hover { color: var(--blue); text-decoration: underline; }
.archive-open:disabled { opacity: 1; cursor: default; }
.archive-open svg, .archive-open img { flex: none; }
.archive-open img { width: 32px; height: 30px; object-fit: cover; border-radius: 4px; }
.archive-open strong { min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 767px) { .archive-open, .archive-breadcrumbs button { min-height: 44px; } }
</style>
