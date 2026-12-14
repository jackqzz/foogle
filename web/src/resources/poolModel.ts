export function poolProxyLabel(proxy: string) {
  if (!proxy) return '直连';
  const scheme = proxy.match(/^[a-z][\w+.-]*:\/\//i)?.[0] ?? '';
  const endpoint = proxy.slice(scheme.length).split('@').pop();
  const hostPort = endpoint?.match(/^(?:\[[\da-f:]+\]|[^:/@]+):\d+(?=[:/]|$)/i)?.[0];
  return hostPort ? `${scheme}${hostPort}` : '代理已配置';
}
