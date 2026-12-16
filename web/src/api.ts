import type { ApiRequest, FileType, Scope } from './types'

export class ApiError extends Error {
  readonly status:number
  constructor(message:string, status:number) { super(message); this.name='ApiError'; this.status=status }
}

export class ApiNetworkError extends Error {
  constructor() { super('网络连接失败，请检查网络后重试'); this.name='ApiNetworkError' }
}

export interface FileFilters { page: number; parentId: string | null; q: string; type: FileType; scope: Scope; ownerId: string }
export function buildFilesQuery(filters: FileFilters): string {
  return new URLSearchParams({page: String(filters.page), parentId: filters.parentId || '', q: filters.q, type: filters.type, scope: filters.scope, ownerId: filters.ownerId}).toString()
}
export function createApi(fetcher: typeof fetch = fetch): { request: ApiRequest; setCsrfToken: (value: string | null) => void } {
  let csrfToken: string | null = null
  async function request<T>(path: string, options: {method?: string; body?: unknown; signal?: AbortSignal} = {}): Promise<T> {
    if (!path.startsWith('/api/')) throw new Error('请求地址不正确')
    const method = (options.method || 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && path !== '/api/auth/login' && csrfToken) headers['X-CSRF-Token'] = csrfToken
    let response: Response
    try {
      response = await fetcher(path, {method, headers, credentials: 'same-origin', signal: options.signal, ...(options.body !== undefined ? {body: JSON.stringify(options.body)} : {})})
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw new ApiNetworkError()
    }
    let data: unknown
    try { data = await response.json() } catch { data = null }
    if (!response.ok) {
      const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : `请求失败（${response.status}）`
      throw new ApiError(message, response.status)
    }
    return data as T
  }
  return {request, setCsrfToken(value) { csrfToken = value }}
}
export const api = createApi()
