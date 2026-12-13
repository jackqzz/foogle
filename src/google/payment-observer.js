// Observe only this task's page, its popups and the temporary settings check.
// Do not retain URLs, request/response contents, page text or account identifiers.
export function paymentObserver(page) {
  const context = page.context();
  const started = Date.now();
  const windows = new Map();
  const requests = new WeakMap();
  const trace = [];
  let stage = 'settings';
  let stopped = false;
  const now = () => Date.now() - started;
  function record(data) {
    if (stopped) return;
    if (trace.length >= 80) trace.shift();
    trace.push({ at: now(), stage, ...data });
  }
  function attach(tab, source) {
    if (windows.has(tab)) return;
    windows.set(tab, source);
    if (source !== 'recheck') tab.on('popup', popup);
    record({ source, event: 'attached' });
  }
  function popup(tab) {
    attach(tab, 'popup');
    // Playwright can emit popup after its first document response. Read only timing
    // and status from the navigation, never the name (URL) or server timing fields.
    tab.evaluate(() => {
      const n = performance.getEntriesByType('navigation')[0];
      return n && {status:n.responseStatus, ms:Math.round(n.responseStart)};
    }).then(timing => {
      if (Number.isInteger(timing?.status) && timing.status > 0 && Number.isFinite(timing.ms)) {
        record({source:'popup',type:'document',event:'navigation', ...timing});
      }
    }).catch(() => {});
  }
  function request(req) {
    try {
      const type = req.resourceType();
      if (!['document','xhr','fetch'].includes(type)) return;
      const frame = req.frame();
      const source = windows.get(frame.page());
      if (!source) return;
      const entry = { source, type, frame: !!frame.parentFrame(), start: now(), stage };
      requests.set(req, entry);
    } catch { /* Requests without a page cannot be attributed. */ }
  }
  function finish(req, status) {
    const entry = requests.get(req);
    if (!entry) return;
    requests.delete(req);
    record({ ...entry, status, ms: now() - entry.start });
  }
  const response = res => finish(res.request(), res.status());
  const failed = req => finish(req, 'failed');
  attach(page, 'main');
  context.on('request', request);
  context.on('response', response);
  context.on('requestfailed', failed);
  return {
    trace, windows, attach,
    phase(name) { stage = name; record({ event: 'phase' }); },
    stop() {
      stopped = true;
      context.off('request', request);
      context.off('response', response);
      context.off('requestfailed', failed);
      for (const tab of windows.keys()) tab.off('popup', popup);
    }
  };
}
