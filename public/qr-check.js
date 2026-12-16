// Both consoles exercise the same display logic as the live queue. No account or network access.
export function qrPhase(item, now, receivedAt) {
  if (item.result) return item.result.status === 'confirmed' ? 'success' : 'issue';
  if (item.idle) return item.busy ? 'queued' : 'idle';
  if (item.state === 'unlocking') return 'unlocking';
  if (['manual_checking','manual_confirmed'].includes(item.state)) return 'checking';
  if (item.refreshRequested || !item.hasQr || !item.mtime) {
    const age = now - (item.deliveryStartedAt || item.at || item.checkedAt || receivedAt);
    if (age >= 120000) return 'timeout';
    return item.retrying || age >= 60000 ? 'retry' : 'loading';
  }
  if (item.expired || now-item.mtime >= 300000) return 'expired';
  return 'ready';
}

export function checkQrFlow() {
  const start = 1_800_000_000_000;
  const qr = {hasQr:true, mtime:start};
  const waiting = {...qr, refreshRequested:true, deliveryStartedAt:start};
  const cases = [
    ['等待出码', waiting, 59999, 'loading'],
    ['60 秒后重试', waiting, 60000, 'retry'],
    ['120 秒后超时', waiting, 120000, 'timeout'],
    ['有效期内待扫码', qr, 299999, 'ready'],
    ['5 分钟后过期', qr, 300000, 'expired'],
    ['解锁中不显示过期', {...qr, state:'unlocking'}, 300000, 'unlocking'],
    ['人工确认后等待复核', {state:'manual_confirmed'}, 0, 'checking'],
    ['复核失败', {result:{status:'failed'}}, 0, 'issue'],
    ['复核通过', {result:{status:'confirmed'}}, 0, 'success']
  ];
  const rows = cases.map(([name, sample, age, expected]) => ({
    name, ok:qrPhase(sample, start + age, start) === expected
  }));
  const passed = rows.filter(row => row.ok).length;
  return {
    summary: passed === rows.length ? `${passed} 项检查全部通过` : `${rows.length - passed} 项检查未通过`,
    note: '仅用模拟数据检查页面状态，不提交任务或修改账号。',
    rows
  };
}
