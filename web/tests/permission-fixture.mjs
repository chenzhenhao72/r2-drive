// Explicit permission-shaped fixtures for the legacy browser scenarios.
export const locationRights=['files.list','files.mkdir','files.upload','files.move']
export const activeRights=['files.list','files.preview','files.download','files.rename','files.move','files.trash','shares.manage']
export const trashRights=['trash.list','trash.restore','trash.archive']
export const archiveRights=['archive.list','archive.restore']
export const ownRights=[...new Set([...locationRights,...activeRights,...trashRights])]
export const adminRights=[...ownRights,...archiveRights,'users.list','users.create','users.status','roles.manage','permissions.manage','files.crossScope']
export const userRowRights=['users.roles','users.edit','users.password','users.delete','users.restore','users.status']
export const scopedRole=(id,name)=>({id,name})
export const fixtureActor=(user)=>({...user,roles:[scopedRole(user.roleId || user.role,user.roleName || (user.role==='ADMIN'?'管理员':'普通用户'))],
  globalActions:user.role==='ADMIN'?adminRights:ownRights})
export const withRights=(node)=>({...node,allowedActions:node.archivedAt?archiveRights:node.deletedAt?trashRights:activeRights})
