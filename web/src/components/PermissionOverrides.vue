<script setup lang="ts">
import type { PermissionItem, Rule } from '../types'
import { catalogueGroups } from '../access-control'

const rules=defineModel<Rule[]>({required:true})
const props=defineProps<{items:PermissionItem[];disabled:boolean}>()
function add(){
  const first=props.items[0]; if(!first)return
  rules.value=[...rules.value,{action:first.key,scope:first.resource?'mine':'all',effect:'ALLOW'}]
}
function changeAction(rule:Rule){
  rule.scope=props.items.find(item=>item.key===rule.action)?.resource?'mine':'all'
}
function remove(index:number){rules.value=rules.value.filter((_,i)=>i!==index)}
</script>

<template>
  <fieldset class="permission-group" :disabled="disabled">
    <legend>权限例外</legend>
    <p class="muted permission-help">允许项与角色授权合并；适用的拒绝优先。</p>
    <div v-for="(rule,index) in rules" :key="index" class="permission-rule">
      <label>操作<select v-model="rule.action" aria-label="操作" @change="changeAction(rule)">
        <optgroup v-for="[group, options] in catalogueGroups(items)" :key="group" :label="group">
          <option v-for="item in options" :key="item.key" :value="item.key">{{ item.label }}</option>
        </optgroup>
      </select></label>
      <label>范围<select v-model="rule.scope">
        <option v-if="items.find(item=>item.key===rule.action)?.resource" value="mine">仅自己的空间</option><option value="all">所有空间 / 全局</option>
      </select></label>
      <label>效果<select v-model="rule.effect"><option value="ALLOW">允许</option><option value="DENY">拒绝</option></select></label>
      <button type="button" class="button secondary small" :aria-label="`移除第 ${index+1} 条权限例外`" @click="remove(index)">移除</button>
    </div>
    <button type="button" class="button secondary small" :disabled="!items.length" @click="add">添加权限例外</button>
  </fieldset>
</template>
