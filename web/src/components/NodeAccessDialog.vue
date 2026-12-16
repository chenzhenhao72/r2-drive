<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api'
import { catalogue,catalogueGroups,listAll } from '../access-control'
import type { AdminUser, DriveNode, NodeRule, PermissionItem, Role, RoleRef } from '../types'
import { errorMessage } from '../utils'
import Modal from './Modal.vue'

const open=defineModel<boolean>({required:true})
const props=defineProps<{node:DriveNode|null}>()
const emit=defineEmits<{changed:[]}>()
const rules=ref<NodeRule[]>([]), roles=ref<RoleRef[]>([]), users=ref<RoleRef[]>([]), items=ref<PermissionItem[]>([])
const loading=ref(false), loaded=ref(false), busy=ref(false), error=ref('')
const groups=computed(()=>catalogueGroups(items.value))
const subjects=(kind:NodeRule['subjectType'])=>kind==='ROLE'?roles.value:users.value
let sequence=0
async function load(){
  const seq=++sequence, nodeId=props.node?.id
  if(!nodeId || !open.value)return
  rules.value=[];loaded.value=false;loading.value=true;error.value=''
  try{
    const [current,allRoles,allUsers,actions]=await Promise.all([
      api.request<{rules:NodeRule[]}>(`/api/admin/files/${encodeURIComponent(nodeId)}/permissions`),
      listAll<Role>(api.request,'/api/admin/roles'),listAll<AdminUser>(api.request,'/api/admin/users'),catalogue(api.request),
    ])
    if(seq!==sequence)return
    rules.value=current.rules;roles.value=allRoles.filter(role=>role.systemKey!=='ADMIN')
    users.value=allUsers.filter(user=>user.role!=='ADMIN' && user.status!=='DELETED').map(user=>({id:user.id,name:user.username}))
    items.value=actions.filter(action=>action.resource)
    loaded.value=true
  }catch(e){if(seq===sequence)error.value=errorMessage(e)}
  finally{if(seq===sequence)loading.value=false}
}
watch(()=>[open.value,props.node?.id],()=>{sequence++;busy.value=false;if(open.value)void load()})
onBeforeUnmount(()=>{sequence++})
function add(){
  const subjectType=roles.value.length?'ROLE':'USER', subjectId=subjects(subjectType)[0]?.id, action=items.value[0]?.key
  if(subjectId&&action)rules.value.push({subjectType,subjectId,action,effect:'ALLOW'})
}
function changeType(rule:NodeRule){ rule.subjectId=subjects(rule.subjectType)[0]?.id || '' }
async function save(){
  const seq=sequence,id=props.node?.id
  if(!id||!loaded.value||busy.value)return
  const keys=new Set(rules.value.map(rule=>`${rule.subjectType}:${rule.subjectId}:${rule.action}`))
  if(rules.value.some(rule=>!rule.subjectId)||keys.size!==rules.value.length){error.value='请选择对象并移除重复规则';return}
  busy.value=true;error.value=''
  try{
    await api.request(`/api/admin/files/${encodeURIComponent(id)}/permissions`,{method:'PUT',body:{rules:rules.value}})
    if(seq===sequence){open.value=false;emit('changed')}
  }catch(e){if(seq===sequence)error.value=errorMessage(e)}
  finally{if(seq===sequence)busy.value=false}
}
</script>

<template>
  <Modal v-model="open" title="访问权限">
    <p class="modal-description">「{{ node?.name }}」的规则。文件夹规则会作用于下级项目；适用的拒绝优先。</p>
    <p v-if="loading" class="muted" role="status">正在读取权限…</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <button v-if="!loaded && !loading" type="button" class="button secondary" @click="load">重试</button>
    <form v-if="loaded" class="form-stack" @submit.prevent="save">
      <fieldset class="permission-group" :disabled="busy">
        <legend>项目规则</legend>
        <p v-if="!rules.length" class="permission-help muted">此项目尚无直接规则。</p>
        <div v-for="(rule,index) in rules" :key="index" class="permission-rule node-rule">
          <label>对象类型<select v-model="rule.subjectType" @change="changeType(rule)"><option value="ROLE">角色</option><option value="USER">用户</option></select></label>
          <label>对象<select v-model="rule.subjectId" aria-label="对象" required>
            <option v-if="rule.subjectId && !subjects(rule.subjectType).some(item=>item.id===rule.subjectId)" :value="rule.subjectId">{{ rule.subjectId }}</option>
            <option v-for="item in subjects(rule.subjectType)" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select></label>
          <label>操作<select v-model="rule.action">
            <optgroup v-for="[group, options] in groups" :key="group" :label="group">
              <option v-for="item in options" :key="item.key" :value="item.key">{{ item.label }}</option>
            </optgroup>
          </select></label>
          <label>效果<select v-model="rule.effect"><option value="ALLOW">允许</option><option value="DENY">拒绝</option></select></label>
          <button type="button" class="button secondary small" :aria-label="`移除第 ${index+1} 条规则`" @click="rules.splice(index,1)">移除</button>
        </div>
        <button type="button" class="button secondary small" :disabled="!(roles.length || users.length) || !items.length" @click="add">添加规则</button>
      </fieldset>
      <div class="modal-actions"><button type="button" class="button secondary" @click="open=false">取消</button><button class="button primary" :disabled="busy">保存权限</button></div>
    </form>
  </Modal>
</template>
