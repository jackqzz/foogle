import { checkQrFlow, qrPhase } from './qr-check.js';

const queueFeedback = document.querySelector('#queue-error');
const actionFeedback = document.querySelector('#action-feedback');
const refreshButton = document.querySelector('#refresh-queue');
const unlockAllButton = document.querySelector('#unlock-all');
const logoutButton = document.querySelector('#logout');
const params = new URLSearchParams(location.search);
const focus = params.get('focus') || location.hash.slice(1);
const requestedChannel = params.get('cid')?.trim() || '';
const singleId = location.pathname.match(/^\/qr\/([0-9a-f]+)$/)?.[1];
const filters = document.querySelector('#queue-filters');
const results = new Map();
const expanded = new Set();
let selected = 'all';
let receivedAt = 0;
const serverNow = () => queue?.serverTime ? queue.serverTime + Date.now() - receivedAt : Date.now();
if (singleId) {
  document.body.classList.add('single');
  document.title = '扫码详情 · Foogle';
  document.querySelector('h1').textContent = '扫码详情';
  document.querySelector('.brand').href = withChannelScope('/qrs');
  document.querySelector('#admin-console').hidden = true;
}
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

const actions = {
  claim: { label: '认领并显示二维码', busy: '认领中…', style: 'primary', endpoint: 'qr-claim' },
  reserve: { label: '认领账号', busy: '认领中…', style: 'primary', endpoint: 'qr-claim' },
  release: { label: '释放', busy: '释放中…', style: 'secondary', endpoint: 'qr-release' },
  refresh: { label: '刷新二维码', busy: '刷新中…', style: 'secondary', endpoint: 'qr-refresh' },
  done: { label: '已扫完', busy: '提交中…', style: 'success', endpoint: 'qr-resolve' },
  fail: { label: '终止', busy: '终止中…', style: 'danger', endpoint: 'qr-resolve' },
  unlock: { label: '解锁 GCP', busy: '提交中…', style: 'primary', endpoint: 'gcpunlock' }
};

const candidateStatus = {
  qr_error:'系统异常',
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
  const timeout = AbortSignal.timeout(12000);
  const response = await fetch(url, { cache: 'no-store', ...options,
    signal: options?.signal ? AbortSignal.any([options.signal,timeout]) : timeout });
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

function sendAction(id, kind, renew=false) {
  const body = kind === 'done' || kind === 'fail' ? { action: kind } : {};
  const item=queue.items.find(a=>a.id===id);
  if (kind==='claim' || kind==='reserve') body.intent=renew?'renew':'claim';
  if (item?.claimId) body.claimId=item.claimId;
  if (['refresh','done','fail'].includes(kind)) body.sessionId = item?.sessionId;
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
  document.querySelector('#operator-count').textContent = `我的累计通过 ${count} 次`;
  today.hidden = queue.today == null;
  today.textContent = `${channel?'':'全部渠道'}今日通过 ${queue.today} 次`;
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
  return (queue?.candidates || []).filter(account => account.claimedByMe && account.authorized && !account.busy && !pending.has(account.id));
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
  unlockAllButton.hidden = singleId || (!submittingAll && eligibleCandidates().length<2);
  setButton(unlockAllButton, {
    label: submittingAll ? '提交中…' : '解锁已认领账号',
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

function phase(item) {
  return qrPhase(item, serverNow(), receivedAt);
}

function showQrChecks() {
  const dialog = document.querySelector('#qr-check');
  const results = dialog.querySelector('.check-results');
  const {summary, note, rows} = checkQrFlow();
  results.replaceChildren(element('strong', '', summary), element('p', 'muted', note));
  for (const {name, ok} of rows) {
    const row = element('div', 'actions', name);
    row.append(element('span', ok ? 'badge badge-success' : 'badge badge-danger', ok ? '符合预期' : '未通过'));
    results.append(row);
  }
  dialog.showModal();
}

function clockText(item, state) {
  if (state === 'loading' || state === 'retry') {
    const age = serverNow() - (item.deliveryStartedAt || item.at || item.checkedAt || receivedAt);
    const seconds = Math.floor((age-(state==='retry'?60000:0))/1000);
    return `${state==='retry'?'重试 1/1':'已等待'} · ${Math.min(60, Math.max(0,seconds))} / 60 秒`;
  }
  const left = Math.max(0,Math.ceil((item.mtime+300000-serverNow())/1000));
  return `剩余 ${String(Math.floor(left/60)).padStart(2,'0')}:${String(left%60).padStart(2,'0')}`;
}

function renderHistory(card, item) {
  const sessions = (queue.sessions || []).filter(s=>s.accountId===item.id);
  if (!sessions.length) return;
  const panel = element('details','card-history');
  panel.open = expanded.has(item.id);
  panel.ontoggle = () => {
    if (panel.isConnected) panel.open ? expanded.add(item.id) : expanded.delete(item.id);
  };
  const failures = sessions.filter(s=>['failed','rejected'].includes(s.status)).length;
  const summary = element('summary','',`操作记录 · ${sessions.length} 张码`);
  summary.append(element('span',failures?'failure':'muted',`失败 ${failures} 次`));
  const list = element('ol');
  for (const s of sessions) {
    const events = [[s.createdAt,`生成第 ${Number(s.refreshIdx||0)+1} 张码`],
      [s.firstClaimedAt || s.claimedAt,s.owner && `${s.owner} 认领`],
      [s.refreshStartedAt,'请求换码'],[s.progressAt,'进入解锁'],[s.reviewAt,'开始复核'],
      [s.resolvedAt,[qrSessionLabel[s.status],s.detail].filter(Boolean).join(' · ')]];
    for (const [at,label] of events) {
      if (!at || !label) continue;
      const li = element('li');
      li.append(element('time','',clock.format(at)),element('span','',label));
      list.append(li);
    }
  }
  panel.append(summary,list);
  card.append(panel);
}

function renderCard(item) {
  const card = element('article', 'qr-card');
  card.id = `qr-${item.id}`;
  card.dataset.focus = String(item.id === focus);
  const title = element('h3');
  const details = item.idle ? element('span','',item.email || item.id) : externalLink('', item.email || item.id, withChannelScope(`/qr/${encodeURIComponent(item.id)}`));
  if (!item.idle) details.title = '查看单码页';
  title.append(details);
  const header = element('header', 'card-title');
  const meta = element('div', 'card-meta');
  const state=phase(item);
  card.dataset.phase=state;
  card.dataset.unclaimed=String(!item.claimed && !item.busy && ['idle','ready','expired'].includes(state));
  const ready = state==='ready';
  const expired = state==='expired';
  const waiting = ['retry','loading'].includes(state);
  const status = {idle:item.claimedByMe?'我已认领':item.claimed?'已被认领':'待认领',queued:'处理中',unlocking:'解锁中',checking:'复核中',expired:'已过期',loading:item.refreshRequested?'刷新中':'生成中',
    retry:'重试中',timeout:'等待超时',issue:qrSessionLabel[item.result?.status] || '异常',success:'已通过',
    ready:item.claimedByMe?'等待扫码':item.claimed?'已被认领':'待认领'}[state];
  const tone = state==='success'?'success':state==='issue'||state==='timeout'?'danger':expired||state==='retry'?'warning':'info';
  const round = item.result?.refreshIdx ?? item.refresh;
  meta.append(element('span', `badge badge-${tone}`, status), element('span','muted',
    item.idle || item.state==='generating'?'':`第 ${Number(round||0)+1} 张码`));
  header.append(title, meta);

  const stage = element('div', 'qr-stage');
  stage.setAttribute('aria-label', status);
  if (item.result) {
    const s=item.result;
    const info=[s.owner, s.resolvedAt && clock.format(s.resolvedAt), s.resolvedAt>s.createdAt && `耗时 ${Math.round((s.resolvedAt-s.createdAt)/1000)} 秒`];
    stageMessage(stage,state==='success'?'✓ 解锁成功':status,state==='success'?info.filter(Boolean).join(' · '):s.detail);
    if(!singleId && state==='success') {
      stage.firstElementChild.append(element('p','muted','5 秒后移入扫码记录'));
    } else if(!singleId && state==='issue') {
      const close=element('button','button button-secondary','收起结果');
      close.onclick=()=>{results.delete(item.id);renderQueue();};
      stage.append(close);
    }
  } else if (item.idle) {
    const last=candidateStatus[item.shellState] || candidateStatus[item.unlock] || '';
    stageMessage(stage,item.busy?'处理中':'未拉起',item.busy?'等待任务返回':item.detail || last,!!item.busy);
    if (!item.claimed && !item.busy) stage.append(actionButton(item.id,'reserve'));
  } else if (state==='timeout') {
    stageMessage(stage,'等待超时','出码等待已结束，请刷新状态查看最终结果');
  } else if (state==='unlocking') {
    stageMessage(stage,'正在解锁访问权限','请保持验证页面打开',true);
  } else if (state==='checking') {
    stageMessage(stage,item.state==='manual_confirmed'?'正在核实最终结果':'已收到扫码信号','等待复核，请勿重复扫码',true);
  } else if (waiting) {
    stageMessage(stage,state==='retry'?'等待超时，正在重试读取':item.refreshRequested?'正在刷新二维码':'正在生成二维码',clockText(item,state),true);
    stage.querySelector('p').classList.add('qr-clock');
  } else if (expired && item.claimedByMe) {
    const previous = document.getElementById(card.id)?.querySelector('img');
    if (previous?.dataset.mtime === String(item.mtime)) stage.append(previous);
    const overlay=element('div','expired-overlay');
    overlay.append(element('strong','','已过期'),actionButton(item.id,'refresh',{disabled:item.refresh>=item.refreshLimit}));
    stage.append(overlay);
  } else if (item.claimedByMe) {
    const params = new URLSearchParams({ t: item.mtime });
    const source = withChannelScope(`/api/accounts/${encodeURIComponent(item.id)}/qr.png?${params}`);
    const currentImage = document.getElementById(card.id)?.querySelector('img');
    const image = currentImage?.getAttribute('src') === source ? currentImage : element('img');
    image.alt = `${item.email || item.id} 的验证二维码`;
    image.dataset.mtime = String(item.mtime);
    if (image.getAttribute('src') !== source) image.src = source;
    stage.append(image);
  } else if (item.claimed) {
    stageMessage(stage, `${item.claimedBy || '其他操作者'} 已认领`, `${Math.round((item.claimAgoMs || 0) / 1000)} 秒前`);
  } else {
    stage.append(actionButton(item.id, 'claim'));
  }

  card.append(header, stage);
  if (item.idle && item.claimedByMe && !item.busy) {
    const controls=element('footer','actions');
    const check=element('button','button button-secondary','自动化测试');
    check.type='button';
    check.title='仅用模拟数据检查扫码状态';
    check.addEventListener('click',showQrChecks);
    controls.append(actionButton(item.id,'unlock',{disabled:!item.authorized}), check, actionButton(item.id,'release'));
    controls.append(element('p','muted','解锁需人工扫码 · 测试仅用模拟数据'));
    card.append(controls);
  }
  if (ready) {
    card.append(element('div','qr-clock',clockText(item,state)));
    if (/过期|未检测/.test(item.detail || '')) card.append(element('p', 'badge badge-warning', item.detail));
  }
  if (item.claimedByMe && item.state === 'manual_qr' && !item.result) {
    const footer = element('footer', 'card-footer');
    const link = qrLink(item.qrUrl);
    if (link && ready && !item.refreshRequested) footer.append(externalLink('verification-link', '打开验证链接 ↗', link));
    const controls = element('div', 'actions');
    controls.append(
      actionButton(item.id, 'done', { disabled: !ready }),
      actionButton(item.id, 'refresh', { disabled: item.refresh >= item.refreshLimit || waiting || state==='timeout', executing: waiting })
    );
    const secondary = element('div','actions secondary-actions');
    secondary.append(element('span','muted',`认领人 ${item.claimedBy || '我'}`),actionButton(item.id,'fail'));
    if (!item.refreshRequested) secondary.append(actionButton(item.id,'release'));
    footer.append(controls,secondary);
    if (item.refresh>=item.refreshLimit) footer.append(element('p','muted','已达换码上限'));
    card.append(footer);
  }
  renderHistory(card,item);
  return card;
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

const categories = {all:'全部',unclaimed:'未认领',idle:'未拉起',ready:'待扫码',busy:'处理中',expired:'已过期',issue:'异常'};
const category = state => ['queued','loading','retry','unlocking','checking'].includes(state)?'busy':state==='timeout'?'issue':state;
for (const key of Object.keys(categories)) {
  const button=element('button','');
  button.dataset.filter=key;
  button.onclick=()=>{selected=key; filterCards();};
  filters.append(button);
}

function filterCards() {
  const counts={all:0,unclaimed:0};
  for(const card of document.querySelectorAll('.qr-card')) {
    const key=category(card.dataset.phase);
    counts[key]=(counts[key]||0)+1;
    counts.all++;
    const unclaimed=card.dataset.unclaimed==='true';
    if (unclaimed) counts.unclaimed++;
    card.hidden=selected!=='all' && selected!==key && key!=='success' && !(selected==='unclaimed' && unclaimed);
  }
  for(const button of filters.children) {
    const key=button.dataset.filter;
    button.textContent=`${categories[key]} ${counts[key]||0}`;
    button.setAttribute('aria-pressed',String(selected===key));
  }
  const placeholder=document.querySelector('#queue-items-placeholder');
  if(queue && counts.all && !document.querySelector('.qr-card:not([hidden])')) {
    placeholder.textContent='当前筛选下没有账号';
    placeholder.hidden=false;
  } else if(counts.all) placeholder.hidden=true;
}

function resultFor(item,sessions) {
  const last=sessions.find(s=>s.accountId===item.id);
  const fallback={qr_error:'system_error',qr_failed:'aborted',qr_unverified:'unverified',probe_failed:'failed',disabled:'failed'}[item.state];
  if (last && ['confirmed','system_error','failed','unverified','aborted','rejected'].includes(last.status) &&
      (!item.sessionId || item.sessionId===last.id) && (!fallback || (last.status!=='confirmed' && last.resolvedAt >= (item.checkedAt||0)-2000))) return last;
  if (fallback) return {status:fallback,detail:item.detail,resolvedAt:item.checkedAt};
  return null;
}

function acceptSnapshot(next) {
  receivedAt=Date.now();
  if(singleId) {
    const {sessions=[],serverTime,...item}=next;
    if(item.deliveryStartedAt && !item.refreshRequested && !['unlocking','manual_checking','manual_confirmed'].includes(item.state)) item.state='generating';
    if(!['manual_qr','manual_checking','manual_confirmed','unlocking','generating'].includes(item.state)) {
      item.result=resultFor(item,sessions) || {status:'unverified',detail:item.detail || '当前没有待扫码任务'};
    }
    queue={items:[item],sessions,serverTime,candidates:[]};
    return;
  }
  const live=new Set(next.items.map(a=>a.id));
  for (const candidate of next.candidates || []) {
    if (!live.has(candidate.id)) next.items.push({...candidate,idle:true});
  }
  // 服务端按出码时间排序。换码时沿用账号在本页的位置，新账号按返回顺序追加。
  if (queue?.items.length) {
    const positions = new Map(queue.items.map((item, index) => [item.id, index]));
    next.items.sort((a, b) => (positions.get(a.id) ?? positions.size) - (positions.get(b.id) ?? positions.size));
  }
  for(const [id,held] of results) {
    if(live.has(id) || (held.result.id && !next.sessions.some(s=>s.id===held.result.id))) results.delete(id);
  }
  for(const old of queue?.items || []) {
    if(old.idle || live.has(old.id)) continue;
    const candidate=next.candidates?.find(c=>c.id===old.id);
    const result=resultFor({...old,state:candidate?.shellState,detail:candidate?.detail,checkedAt:candidate?.checkedAt},next.sessions);
    if(!result || (old.deliveryStartedAt && result.resolvedAt<old.deliveryStartedAt)) continue;
    const held={id:old.id,email:old.email,result};
    results.set(old.id,held);
    if(result.status==='confirmed') setTimeout(()=>{
      if(results.get(old.id)===held) {results.delete(old.id);renderQueue();}
    },5000);
  }
  queue=next;
}

function updateClocks() {
  if(!queue) return;
  for (const item of queue.items) {
    if (results.has(item.id)) continue;
    const card=document.getElementById('qr-'+item.id);
    if(!card) continue;
    const state=phase(item);
    if(card.dataset.phase!==state) {
      card.replaceWith(renderCard(item));
      syncActionButtons();
      filterCards();
      if(state==='retry'||state==='timeout') void loadQueue();
      continue;
    }
    const label=card.querySelector('.qr-clock');
    if(!label) continue;
    label.textContent=clockText(item,state);
    label.classList.toggle('soon',state==='ready' && item.mtime+300000-serverNow()<=60000);
  }
}

function renderQueue() {
  const selection = document.activeElement?.dataset;
  const items = (queue?.items || []).map(item=>results.get(item.id) || item);
  const present=new Set(items.map(item=>item.id));
  for (const held of results.values()) if (!present.has(held.id)) items.push(held);
  document.querySelector('#last-updated').textContent = queue?.serverTime ? `更新于 ${clock.format(queue.serverTime)}` : '';
  document.querySelector('#queue-count').textContent = queue ? items.length : '';
  renderOperator();
  renderSection('queue-items', items, renderCard, '暂无待扫码的二维码');
  filterCards();
  updateClocks();
  if(!singleId) renderQrReport(queue?.sessions || []);
  syncActionButtons();
  if (selection?.action) {
    const next = [...document.querySelectorAll('button[data-action]')]
      .find(button => button.dataset.account === selection.account && button.dataset.action === selection.action);
    if (next && !next.disabled) next.focus({ preventScroll: true });
  }
}

function scheduleTransitionRefresh() {
  if(singleId && queue?.items[0]?.result) return;
  const transitioning = queue?.items?.some(item => category(phase(item))==='busy');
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
    const next = await readJson(withChannelScope(singleId?`/api/accounts/${singleId}/qr-status`:'/api/qr-queue'), { signal: request.signal });
    if (reading !== request) return;
    acceptSnapshot(next);
    setNotice(queueFeedback, '');
    renderQueue();
  } catch (error) {
    if (reading !== request) return;
    setNotice(queueFeedback, `读取队列失败：${error.message}`);
    if (!queue) renderQueue();
  } finally {
    if (reading === request) {
      reading = null;
      setButton(refreshButton, { label: singleId?'刷新状态':'刷新队列', glyph: '↻' });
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
  if (document.hidden) return;
  for (const item of queue?.items || []) {
    if (item.claimedByMe && item.claimId && !pending.has(item.id)) void sendAction(item.id, 'claim',true).catch(()=>void loadQueue());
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
setInterval(updateClocks, 500);
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden) {updateClocks();void loadQueue();}
});
