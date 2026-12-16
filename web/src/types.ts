export type PermissionScope = 'mine' | 'all'
export type PermissionEffect = 'ALLOW' | 'DENY'
export interface RoleRef { id:string; name:string }
export interface PermissionItem { key:string; label:string; group:string; resource:boolean }
export interface Rule { action:string; scope:PermissionScope; effect:PermissionEffect }
export interface NodeRule { subjectType:'ROLE'|'USER'; subjectId:string; action:string; effect:PermissionEffect }
export type AccountStatus = 'ACTIVE'|'DISABLED'|'DELETED'
export interface User { chatV2?:boolean; id: string; username: string; role: 'ADMIN' | 'USER'; roleId?: string | null; roleName?: string | null; status?: AccountStatus; roles?:RoleRef[]; globalActions?:string[] }
export interface Role { id:string; name:string; description:string|null; systemKey:'ADMIN'|'USER'|null; permissions?:Record<string,PermissionScope> }
export interface AdminUser extends User { roleId:string; status:AccountStatus; permissionPending?:boolean; permissionOverrides?:Rule[]; allowedActions?:string[] }
export interface AdminPage<T> { items:T[]; total:number; page:number; pageSize:number }
export interface ShareRecord { url:string; fileUrl:string|null; shareExpiresAt:string|null; expired?:boolean; legacy?:boolean }
export interface DriveNode {
  id: string; ownerId: string; ownerName: string; parentId: string | null
  kind: 'folder' | 'file'; name: string; mimeType: string | null; sizeBytes: number
  createdAt: string; deletedAt: string | null; hasThumbnail: boolean; purgePending?: boolean; archivedAt?: string|null; archiveReason?: string|null; allowedActions?:string[]
}
export interface Breadcrumb { id: string; name: string }
export interface FilePage { items: DriveNode[]; total: number; page: number; pageSize: number; breadcrumbs: Breadcrumb[]; allowedActions?:string[] }
export interface TrashPage extends AdminPage<DriveNode> { breadcrumbs?: Breadcrumb[] }
export interface BatchResult { results: { id: string; ok: boolean; error?: string }[] }
export interface PrivatePreview { viewUrl: string | null; thumbnailUrl: string | null; expiresAt: string | null }
export interface Access extends PrivatePreview { downloadUrl: string | null }
export interface PublicShare { name: string; mimeType: string; sizeBytes: number; viewUrl: string | null; downloadUrl: string | null; expiresAt: string; shareExpiresAt?:string|null }
export type Scope = PermissionScope | 'shared'
export type FileType = 'all' | 'image' | 'video'
export interface RequestOptions { method?: string; body?: unknown; signal?: AbortSignal }
export type ApiRequest = <T = unknown>(path: string, options?: RequestOptions) => Promise<T>
