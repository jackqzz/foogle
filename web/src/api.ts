export class ApiError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;

  constructor(message: string, status: number, payload: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(path, {
    method: options.method,
    signal: options.signal,
    headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const data = await response.json().catch(() => null);
  if (response.status === 401 && data?.needLogin) {
    const next = location.pathname + location.search + location.hash;
    location.assign('/login?next=' + encodeURIComponent(next));
  }
  if (!response.ok || !data || data.ok === false) {
    const message = typeof data?.error === 'string' ? data.error : (typeof data?.detail === 'string' ? data.detail : `请求失败（HTTP ${response.status}）`);
    throw new ApiError(message, response.status, data ?? {});
  }
  return data as T;
}

export function errorMessage(error: unknown): string {
  if (error instanceof TypeError) return '无法连接后端，请检查本地服务';
  return error instanceof Error ? error.message : '操作失败';
}
