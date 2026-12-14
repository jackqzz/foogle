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

let loginRedirectHold: { requested: boolean } | undefined;

function redirectToLogin() {
  const next = location.pathname + location.search + location.hash;
  location.assign('/login?next=' + encodeURIComponent(next));
}

// A self-reset revokes the session before its one-time password result is dismissed.
export function deferLoginRedirect() {
  const hold = { requested: false };
  loginRedirectHold = hold;
  return (signIn = false) => {
    if (loginRedirectHold !== hold) return;
    loginRedirectHold = undefined;
    if (signIn || hold.requested) redirectToLogin();
  };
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
    if (loginRedirectHold) loginRedirectHold.requested = true;
    else redirectToLogin();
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
