const queueFeedback = document.querySelector('#queue-error');
const actionFeedback = document.querySelector('#action-feedback');
const refreshButton = document.querySelector('#refresh-queue');
const unlockAllButton = document.querySelector('#unlock-all');
const logoutButton = document.querySelector('#logout');
const params = new URLSearchParams(location.search);
const focus = params.get('focus') || location.hash.slice(1);
const requestedChannel = params.get('cid')?.trim() || '';
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

const actions = {
  claim: { label: '认领并显示二维码', busy: '认领中…', style: 'primary', endpoint: 'qr-claim' },
  release: { label: '释放', busy: '释放中…', style: 'secondary', endpoint: 'qr-release' },
  refresh: { label: '换一张', busy: '换新中…', style: 'secondary', endpoint: 'qr-refresh' },
  done: { label: '已扫完', busy: '提交中…', style: 'success', endpoint: 'qr-resolve' },
  fail: { label: '终止', busy: '终止中…', style: 'danger', endpoint: 'qr-resolve' },
  unlock: { label: '解锁 GCP', busy: '提交中…', style: 'secondary', endpoint: 'gcpunlock' }
};

const candidateStatus = {
  qr_failed: 'QR 未完成', qr_unverified: '结果未核实', probe_failed: '复核失败', verify: '待验证', manual_qr: '扫码中',
  unlocking: '解锁中',
  manual_checking: '复核中', manual_confirmed: '已确认', bound_phone: '绑定原手机',
  eligible: '未解锁', ineligible: '不可解锁', disabled: '已禁用', clean: '已验证'
};
const roleLabels = { super: '超级管理员', admin: '管理员', channel: '渠道' };

let queue = null;
let reading = null;
let pollTimer;
let transitionDeadline = 0;
let submittingAll = false;
const pending = new Map();

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = value;
  return node;
}

function setNotice(node, message, tone = 'error') {
  node.className = `notice notice-${tone}`;
  node.textContent = message;
  node.hidden = !message;
}

function setButton(button, { label, busy, disabled, glyph }) {
  button.disabled = Boolean(disabled || busy);
  button.setAttribute('aria-busy', String(Boolean(busy)));
  if (button.dataset.label === label && button.dataset.busy === String(Boolean(busy))) return;
  button.dataset.label = label;
  button.dataset.busy = String(Boolean(busy));
  button.textContent = label;
  if (busy || glyph) {
    const icon = element('span', busy ? 'spinner' : '', busy ? '' : glyph);
    icon.setAttribute('aria-hidden', 'true');
    button.prepend(icon);
  }
}

async function readJson(url, options) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => null);
  if (response.status === 401 && data?.needLogin) {
    const next = location.pathname + location.search + location.hash;
    location.assign('/login?next=' + encodeURIComponent(next));
  }
  if (!response.ok || !data?.ok) throw new Error(data?.error || `请求失败（HTTP ${response.status}）`);
  return data;
}

function withChannelScope(path) {
  if (!requestedChannel) return path;
  return path + (path.includes('?') ? '&' : '?') + 'cid=' + encodeURIComponent(requestedChannel);
}

function sendAction(id, kind) {
  const body = kind === 'done' || kind === 'fail' ? { action: kind } : {};
  return readJson(withChannelScope(`/api/accounts/${encodeURIComponent(id)}/${actions[kind].endpoint}`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function renderOperator() {
  const user = queue?.me;
  if (!user) return;
  const channel = queue.channel;
  const count = channel?.total ?? Number(queue.stats?.[user.id] || 0);
  const today = document.querySelector('#operator-today');
  const accounts = document.querySelector('#operator-accounts');
  const scope = document.querySelector('#operator-scope');
  const identity = channel ? [channel.email, roleLabels.channel] : [user.email, roleLabels[user.role]];
  document.querySelector('#active-operator').textContent = identity.filter(Boolean).join(' · ');
  scope.hidden = !queue.scope;
  scope.textContent = queue.viewAs ? `渠道视图：${channel.email}` : '本渠道视图';
  document.querySelector('#all-channels').hidden = !queue.viewAs;
  setNotice(document.querySelector('#scope-feedback'), requestedChannel && !queue.scope ? '渠道 ID 无效，当前显示全部渠道。' : '');
  document.querySelector('#operator-count').textContent = `${count} 次扫码完成`;
  today.hidden = !channel;
  today.textContent = channel ? `今日扫码 ${channel.today} 次` : '';
  accounts.hidden = !channel;
  accounts.textContent = channel ? `归属账号 ${channel.accounts} 个` : '';
  document.querySelector('#admin-console').hidden = !['admin', 'super'].includes(user.role);
}

function actionButton(id, kind, { disabled = false, executing = false } = {}) {
  const button = element('button', `button button-${actions[kind].style}`, actions[kind].label);
  button.type = 'button';
  button.dataset.account = id;
  button.dataset.action = kind;
  button.dataset.unavailable = String(disabled);
  button.dataset.executing = String(executing);
  button.addEventListener('click', () => void perform(kind, [id]));
  return button;
}

function eligibleCandidates() {
  return (queue?.candidates || []).filter(account => account.authorized && !account.busy && !pending.has(account.id));
}

function syncActionButtons() {
  for (const button of document.querySelectorAll('button[data-action]')) {
    const { account, action, unavailable, executing } = button.dataset;
    const activeAction = pending.get(account);
    const isRunning = executing === 'true';
    const busy = action === activeAction || isRunning;
    let label = busy ? actions[action].busy : actions[action].label;
    if (isRunning && action === 'unlock') label = '执行中…';
    setButton(button, { label, busy, disabled: Boolean(activeAction) || unavailable === 'true' });
  }
  unlockAllButton.hidden = !queue?.candidates?.length;
  setButton(unlockAllButton, {
    label: submittingAll ? '提交中…' : '全部解锁',
    busy: submittingAll,
    disabled: eligibleCandidates().length === 0
  });
}

function qrLink(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch { /* 无可用验证链接 */ }
  return '';
}

function externalLink(className, label, href) {
  const link = element('a', className, label);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function stageMessage(stage, label, description, busy = false) {
  const message = element('div');
  if (busy) message.setAttribute('role', 'status');
  const title = element('div');
  if (busy) {
    const spinner = element('span', 'spinner');
    spinner.setAttribute('aria-hidden', 'true');
    title.append(spinner, ' ');
  }
  title.append(label);
  message.append(title, element('p', 'muted', description));
  stage.append(message);
}

function renderCard(item) {
  const card = element('article', 'qr-card');
  card.id = `qr-${item.id}`;
  card.dataset.focus = String(item.id === focus);
  const title = element('h3');
  const details = externalLink('', item.email || item.id, withChannelScope(`/qr/${encodeURIComponent(item.id)}`));
  details.title = '查看单码页';
  title.append(details);
  const header = element('header', 'card-title');
  const meta = element('div', 'card-meta');
  const checking = item.state === 'manual_checking' || item.state === 'manual_confirmed';
  const unlocking = item.state === 'unlocking';
  const ready = Boolean(item.hasQr && item.mtime);
  let status = item.claimedByMe ? '等待扫码' : '待认领';
  if (unlocking) status = '解锁中';
  else if (checking) status = '系统复核中';
  else if (item.refreshRequested) status = '换新中';
  else if (!ready) status = '生成中';
  else if (item.claimed && !item.claimedByMe) status = '已被认领';
  meta.append(element('span', 'badge badge-info', status), element('span', 'muted', `换新 ${item.refresh}/${item.refreshLimit}`));
  header.append(title, meta);

  const stage = element('div', 'qr-stage');
  if (unlocking) {
    stageMessage(stage, '正在解锁…', item.detail, true);
  } else if (checking) {
    stageMessage(stage, '正在复核扫码结果…', item.detail || '系统正在校验结果', true);
  } else if (item.refreshRequested || !ready) {
    stageMessage(stage, item.refreshRequested ? '正在换新二维码…' : '正在生成二维码…', '', true);
  } else if (item.claimedByMe) {
    const params = new URLSearchParams({ t: item.mtime });
    const source = withChannelScope(`/api/accounts/${encodeURIComponent(item.id)}/qr.png?${params}`);
    const currentImage = document.getElementById(card.id)?.querySelector('img');
    const image = currentImage?.getAttribute('src') === source ? currentImage : element('img');
    image.alt = `${item.email || item.id} 的验证二维码`;
    if (image.getAttribute('src') !== source) image.src = source;
    stage.append(image);
  } else if (item.claimed) {
    stageMessage(stage, `${item.claimedBy || '其他操作者'} 已认领`, `${Math.round((item.claimAgoMs || 0) / 1000)} 秒前`);
  } else {
    stage.append(actionButton(item.id, 'claim'));
  }

  card.append(header, stage);
  if (item.state === 'manual_qr' && ready) {
    const age = (queue?.serverTime || Date.now()) - item.mtime;
    if (age > 300_000) card.append(element('p', 'badge badge-warning', '二维码已生成超过 5 分钟，扫不上时请换一张'));
    if (/过期|未检测/.test(item.detail || '')) card.append(element('p', 'badge badge-warning', item.detail));
  }
  if (item.unlockState && item.unlockState !== 'unlocked') {
    const state = candidateStatus[item.unlockState] || item.unlockState;
    card.append(element('p', 'muted', ['账号解锁态 ' + state, item.reqErr].filter(Boolean).join(' · ')));
  }
  if (item.claimedByMe && item.state === 'manual_qr') {
    const footer = element('footer', 'card-footer');
    const link = qrLink(item.qrUrl);
    if (link && ready && !item.refreshRequested) footer.append(externalLink('verification-link', '打开验证链接 ↗', link));
    const controls = element('div', 'actions');
    controls.append(
      actionButton(item.id, 'done', { disabled: item.refreshRequested || !ready }),
      actionButton(item.id, 'refresh', { disabled: item.refresh >= item.refreshLimit, executing: item.refreshRequested }),
      actionButton(item.id, 'fail'),
      actionButton(item.id, 'release')
    );
    footer.append(controls);
    card.append(footer);
  }
  const sessions = (queue?.sessions || []).filter(entry => entry.accountId === item.id).slice(0, 4);
  if (sessions.length) {
    const history = element('ul', 'card-history');
    history.setAttribute('aria-label', '近期扫码记录');
    for (const session of sessions) {
      const time = session.resolvedAt || session.claimedAt || session.createdAt;
      const text = ['第 ' + (Number(session.refreshIdx || 0) + 1) + ' 码', qrSessionLabel[session.status] || session.status,
        session.owner, qrSessionSource[session.via] || session.via, session.detail, time && clock.format(time)];
      history.append(element('li', '', text.filter(Boolean).join(' · ')));
    }
    card.append(history);
  }
  return card;
}

function renderCandidate(account) {
  const row = element('li', 'list-row');
  const details = element('div');
  const state = account.shellState || account.unlock;
  details.append(element('h3', '', account.email || account.id));
  if (state) details.append(element('span', 'badge candidate-state', candidateStatus[state] || state));
  if (account.probeError) details.append(element('p', 'muted', account.probeError));
  row.append(details, actionButton(account.id, 'unlock', { disabled: !account.authorized, executing: account.busy }));
  return row;
}

function renderSection(id, list, render, emptyText) {
  const placeholder = document.getElementById(id + '-placeholder');
  placeholder.hidden = list.length > 0;
  if (!placeholder.hidden) {
    placeholder.textContent = queue ? emptyText : queueFeedback.hidden ? '正在加载…' : '请刷新后重试';
  }
  const fragment = document.createDocumentFragment();
  for (const entry of list) fragment.append(render(entry));
  document.getElementById(id).replaceChildren(fragment);
}

function renderQueue() {
  const selection = document.activeElement?.dataset;
  const items = queue?.items || [];
  const candidates = queue?.candidates || [];
  document.querySelector('#last-updated').textContent = queue?.serverTime ? `更新于 ${clock.format(queue.serverTime)}` : '';
  document.querySelector('#queue-count').textContent = queue ? items.length : '';
  document.querySelector('#candidates-count').textContent = queue ? candidates.length : '';
  renderOperator();
  renderSection('queue-items', items, renderCard, '暂无待扫码的二维码');
  renderSection('candidates', candidates, renderCandidate, '暂无待解锁账号');
  renderQrReport(queue?.sessions || []);
  syncActionButtons();
  if (selection?.action) {
    const next = [...document.querySelectorAll('button[data-action]')]
      .find(button => button.dataset.account === selection.account && button.dataset.action === selection.action);
    if (next && !next.disabled) next.focus({ preventScroll: true });
  }
}

function scheduleTransitionRefresh() {
  const transitioning = queue?.items?.some(item =>
    item.refreshRequested || ['manual_checking', 'manual_confirmed', 'unlocking'].includes(item.state) || !item.hasQr);
  transitionDeadline = transitioning ? transitionDeadline || Date.now() + 120_000 : 0;
  const delay = !document.hidden && Date.now() < transitionDeadline ? 2500 : 15_000;
  pollTimer = setTimeout(() => {
    if (document.hidden) scheduleTransitionRefresh();
    else void loadQueue();
  }, delay);
}

async function loadQueue({ interactive = false, replace = false } = {}) {
  if (reading && !replace) return;
  reading?.abort();
  const request = new AbortController();
  reading = request;
  clearTimeout(pollTimer);
  if (interactive) setButton(refreshButton, { label: '刷新中…', busy: true });
  try {
    const next = await readJson(withChannelScope('/api/qr-queue'), { signal: request.signal });
    if (reading !== request) return;
    queue = next;
    setNotice(queueFeedback, '');
    renderQueue();
  } catch (error) {
    if (reading !== request) return;
    setNotice(queueFeedback, `读取队列失败：${error.message}`);
    if (!queue) renderQueue();
  } finally {
    if (reading === request) {
      reading = null;
      setButton(refreshButton, { label: '刷新队列', glyph: '↻' });
      scheduleTransitionRefresh();
    }
  }
}

async function perform(kind, ids) {
  if (!ids.length || ids.some(id => pending.has(id))) return;
  const all = kind === 'all';
  if (all) submittingAll = true;
  for (const id of ids) pending.set(id, all ? 'unlock' : kind);
  setNotice(actionFeedback, '');
  syncActionButtons();
  try {
    if (all) {
      const results = await Promise.allSettled(ids.map(id => sendAction(id, 'unlock')));
      const submitted = results.filter(result => result.status === 'fulfilled').length;
      const reason = results.find(result => result.status === 'rejected')?.reason?.message;
      const message = `已提交 ${submitted}/${ids.length}${reason ? ` · ${reason}` : ''}`;
      setNotice(actionFeedback, message, submitted === ids.length ? 'success' : 'error');
    } else {
      await sendAction(ids[0], kind);
    }
  } catch (error) {
    setNotice(actionFeedback, error.message);
  } finally {
    await loadQueue({ replace: true });
    for (const id of ids) pending.delete(id);
    if (all) submittingAll = false;
    syncActionButtons();
  }
}

function renewClaims() {
  // 空闲时只续租当前身份认领的二维码。
  for (const item of queue?.items || []) {
    if (item.claimedByMe && item.state === 'manual_qr' && !pending.has(item.id)) void sendAction(item.id, 'claim').catch(() => {});
  }
}

logoutButton.addEventListener('click', async () => {
  setButton(logoutButton, { label: '正在退出…', busy: true });
  try {
    await readJson('/api/auth/logout', { method: 'POST' });
    location.assign('/login');
  } catch (error) {
    setNotice(actionFeedback, error.message);
    setButton(logoutButton, { label: '退出登录' });
  }
});
const importForm = document.querySelector('#qr-import');
importForm?.addEventListener('submit', async event => {
  event.preventDefault();
  const input = document.querySelector('#qr-import-text');
  const button = importForm.querySelector('button[type=submit]');
  const text = input.value.trim();
  if (!text) return;
  setButton(button, { label: '导入中…', busy: true });
  try {
    const data = await readJson(withChannelScope('/api/accounts/import'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, defaults: { role: 'standalone' }, mastersOnly: false })
    });
    setNotice(actionFeedback, `已新增 ${data.added || 0} 个账号，更新 ${data.updated || 0} 个账号`, 'success');
    input.value = '';
    await loadQueue({ replace: true });
  } catch (error) {
    setNotice(actionFeedback, error.message);
  } finally {
    setButton(button, { label: '导入' });
  }
});
refreshButton.addEventListener('click', () => void loadQueue({ interactive: true, replace: true }));
unlockAllButton.addEventListener('click', () => void perform('all', eligibleCandidates().map(account => account.id)));
void loadQueue({ interactive: true });
setInterval(renewClaims, 30_000);
