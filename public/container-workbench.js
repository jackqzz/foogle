// Selection lives in the open drawer, never in the dashboard's filter/selection model.
export class ContainerSelection {
  parentId = null;
  eligible = [];
  selected = new Set();

  sync(parentId, children) {
    if (this.parentId !== parentId) this.selected.clear();
    this.parentId = parentId;
    this.eligible = children.filter(k => k.parentId === parentId && !k.dead).map(k => k.id);
    for (const id of this.selected) if (!this.eligible.includes(id)) this.selected.delete(id);
  }
  toggle(id, checked) {
    if (checked && this.eligible.includes(id)) this.selected.add(id);
    else this.selected.delete(id);
  }
  all(checked) { this.selected = new Set(checked ? this.eligible : []); }
  ids() { return this.eligible.filter(id => this.selected.has(id)); }
}

export function manualPromptHtml(job, esc) {
  if (!job.manual || job.state !== 'running') return '';
  const attrs = `data-container-parent="${esc(job.manual.parentId)}" data-container-job="${esc(job.id)}"`;
  return `<div class="container-prompt"><span>${esc(job.manual.message)}</span>
    <div class="drawer-actions"><button class="btn mini" ${attrs} data-container-answer="done">${job.action === 'login' ? '已登录，复核邮箱' : '终端已可用，确认'}</button>
    <button class="btn mini" ${attrs} data-container-answer="skip">跳过此号</button></div></div>`;
}

const invitations = { joined: '已进家庭', sent: '已邀请', rejected: '邀请被拒', conflict: '家庭冲突' };
const shells = { clean: 'Shell 记录正常', verify: '需验证', disabled: 'Shell 已禁用', unknown: 'Shell 状态未知' };
const jobStates = { queued: '排队中', running: '执行中', done: '完成', failed: '未完成', cancelled: '已取消' };

export function containerMarkup(acc, picker, jobs, esc, submitting = false) {
  const kids = (acc.containerChildren || []).filter(k => k.parentId === acc.id);
  picker.sync(acc.id, kids);
  const n = picker.selected.size, total = picker.eligible.length;
  const env = acc.childrenProfileId;
  const heading = `<div class="drawer-sec-title">子号容器<button class="btn mini" data-act="childenv" data-id="${esc(acc.id)}">${env ? '启动容器' : '创建/启动容器'}</button></div>
    <div class="state-line"><span class="chip chip-inspect ${env ? 'ok' : 'dim'}">${env ? '容器已建' : '容器未建'}</span><span class="desc">绑定子号 ${kids.length} · 同一窗口逐个办理</span></div>`;
  if (!kids.length) return heading + '<div class="empty-hint">暂无绑定子号。导入子号并选择此母号后，可在这里分步操作。</div>';
  const rows = kids.map(k => {
    const mine = jobs.filter(j => j.accountId === k.id && (j.params?.containerParent === acc.id || j.manual?.parentId === acc.id));
    const job = mine.find(j => j.manual) || mine.find(j => j.state === 'running') || mine.find(j => j.state === 'queued') || mine[0];
    const meta = [invitations[k.inviteState] || '未进家庭', k.lastLoginAt && '有登录记录', shells[k.shellState]].filter(Boolean).join(' · ');
    return `<div class="container-kid"><label class="container-pick"><input type="checkbox" data-container-kid="${esc(k.id)}" ${picker.selected.has(k.id) ? 'checked' : ''} ${k.dead ? 'disabled' : ''}>
      <span>${esc(k.email)}<small>${esc(meta)}</small></span></label>
      ${k.dead ? '<span class="chip chip-inspect bad">死号</span>' : job ? `<span class="chip chip-inspect ${job.state === 'failed' ? 'warn' : 'dim'}" title="${esc(job.result?.detail || job.error || '')}">${job.action === 'login' ? '登录' : 'Shell'} · ${job.manual ? '待人工' : esc(jobStates[job.state] || job.state)}</span>` : ''}
      ${job ? manualPromptHtml(job, esc) : ''}</div>`;
  }).join('');
  const disabled = !n || submitting ? 'disabled' : '';
  return heading + `<div class="container-select"><label><input type="checkbox" data-container-all data-partial="${n > 0 && n < total ? '1' : '0'}" ${total && n === total ? 'checked' : ''} ${total ? '' : 'disabled'}> 全选</label><span>已选 ${n} / ${total}</span></div>
    <div class="container-roster">${rows}</div>
    <div class="drawer-actions"><button class="btn mini" data-container-action="login" ${disabled}>串行登录</button><button class="btn mini" data-container-action="shellunlock" ${disabled}>串行办理 Cloud Shell</button></div>
    <div class="empty-hint">登录不会启动 Cloud Shell。需要验证时请在官方页面完成，10 分钟内确认或跳过。Cloud Shell 可用不代表 Antigravity 已开通。</div>`;
}
