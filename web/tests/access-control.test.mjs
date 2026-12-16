import {test} from 'node:test'
import assert from 'node:assert/strict'
import * as access from '../src/access-control.ts'

const download={key:'files.download',label:'下载',resource:true,group:'文件'}
const manage={key:'users.create',label:'创建用户',resource:false,group:'管理'}
const roles=[
  {id:'team',name:'小组',permissions:{'files.download':'all'}},
  {id:'private',name:'个人',permissions:{'files.download':'mine','users.create':'all'}},
]
const rules=[
  {action:'files.download',scope:'mine',effect:'DENY'},
  {action:'users.create',scope:'all',effect:'ALLOW'},
]
test('effective scope preview attributes role union and explicit denies only to applicable scopes',()=>{
  assert.deepEqual(access.effectiveGrant(download,'mine',roles,rules),{effect:'DENY',roleNames:['小组','个人'],rules:[rules[0]]})
  assert.deepEqual(access.effectiveGrant(download,'all',roles,rules),{effect:'ALLOW',roleNames:['小组'],rules:[]})
  assert.deepEqual(access.effectiveGrant(manage,'all',roles,rules),{effect:'ALLOW',roleNames:['个人'],rules:[rules[1]]})
  assert.deepEqual(access.effectiveGrant(download,'all',[],rules),{effect:null,roleNames:[],rules:[]})
})
