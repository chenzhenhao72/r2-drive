<script setup lang="ts">
import { computed } from 'vue'
import { effectiveGrant } from '../access-control'
import type { PermissionItem, PermissionScope, Role, Rule } from '../types'
const props=defineProps<{items:PermissionItem[];roles:Role[];overrides:Rule[]}>()
const word=(effect:'ALLOW'|'DENY'|null)=>effect==='ALLOW'?'允许':effect==='DENY'?'拒绝':'未授权'
const scopeWord=(scope:PermissionScope,resource:boolean)=>scope==='mine'?'仅自己':resource?'所有空间':'全局'
const rows=computed(()=>props.items.map(item=>({
  item,
  cells:(item.resource ? ['mine','all'] as const : ['all'] as const).map(scope=>({
    scope,...effectiveGrant(item,scope,props.roles,props.overrides),
  })),
})))
</script>

<template>
  <details class="permission-group effective-permissions">
    <summary>有效权限预览</summary>
    <p class="muted permission-help">按当前未保存的选择计算。允许取并集，适用的拒绝优先。单个文件和目录规则在实际访问时另行应用。</p>
    <table>
      <thead><tr><th scope="col">操作</th><th scope="col">自己</th><th scope="col">其他用户</th></tr></thead>
      <tbody>
        <tr v-for="{item,cells} in rows" :key="item.key">
          <th scope="row">{{ item.label }}</th>
          <td v-for="cell in cells" :key="cell.scope" :colspan="item.resource?1:2">
            <strong>{{ item.resource?'':'全局：' }}{{ word(cell.effect) }}</strong>
            <span v-if="cell.roleNames.length">角色：{{ cell.roleNames.join('、') }}</span>
            <span v-for="rule in cell.rules" :key="rule.scope">个人例外：{{ word(rule.effect) }}（{{ scopeWord(rule.scope,item.resource) }}）</span>
          </td>
        </tr>
      </tbody>
    </table>
  </details>
</template>
