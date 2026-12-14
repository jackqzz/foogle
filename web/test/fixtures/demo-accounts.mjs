import assert from 'node:assert/strict';
import { idForEmail, importAccounts, patchAccount } from '../../../src/store.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const domain = 'example.test';
const totpExample = 'JBSWY3DPEHPK3PXP';

const masterRows = [
  ['aurora', '北美家庭 · 主运营', 'logged_in', 'manager', 'open', 'ultra-family'],
  ['bay', '东亚家庭 · 已关闭付款', 'logged_in', 'manager', 'closed_or_none', 'pro'],
  ['cedar', '影音家庭 · 待复核', 'session_unconfirmed', 'manager', 'open', 'youtube'],
  ['dune', '旧版测试组', 'logged_out', 'no_family', 'closed_or_none', 'none'],
  ['echo', '停用项目 · 保留订阅', 'logged_in', 'manager', 'closed_or_none', 'ultra'],
  ['fjord', '新导入 · 待配置', 'pending'],
  ['grove', '开发家庭 · 待开共享', 'logged_in', 'manager', 'open', 'pro'],
  ['harbor', '欧洲家庭 · 会话过期', 'session_unconfirmed', 'not_logged_in', 'not_logged_in', 'not_logged_in'],
  ['indigo', '归档 · 已停用', 'dead', 'error', 'error', 'none'],
  ['jade', '临时影音组', 'running', 'no_family', 'open', 'youtube'],
  ['kite', '季度验收 · 窗口已关闭', 'closed', 'no_family', 'closed_or_none', 'pro'],
  ['lumen', '迁移账号 · 待重查订阅', 'logged_in', 'member_of_other', 'error', 'error'],
  ['meadow', '附属环境 · 需要二次验证码', 'otp_required', 'unknown', 'open', 'pro'],
  ['north', '隔离环境 · 需人工验证', 'needs_verification', 'not_logged_in', 'not_logged_in', 'not_logged_in'],
  ['orbit', '北美家庭 · 共享中', 'logged_in', 'manager', 'open', 'ultra'],
  ['prairie', '预备母号 · 未开通订阅', 'pending', 'no_family', 'closed_or_none', 'none'],
  ['quartz', '新加坡环境 · 启动中', 'launching', 'no_family', 'closed_or_none', 'pro'],
  ['ridge', '待排查 · 探测遇到超时', 'error', 'error', 'error', 'error'],
  ['spruce', '存储套餐 · 空家庭组', 'logged_in', 'manager', 'open', 'storage'],
  ['tide', '双订阅家庭 · 待开共享', 'logged_in', 'manager', 'closed_or_none', 'ultra-family']
];

const childGroups = {
  aurora: [
    ['alex', 'Alex · 浏览器验收', 'logged_in', 'joined', 'clean'],
    ['briar', 'Briar', 'logged_in', 'joined', 'verify'],
    ['chao', 'Chao', 'logged_in', 'joined', 'bound_phone'],
    ['della', 'Della', 'logged_in', 'joined', 'clean'],
    ['ellis', 'Ellis · 归档', 'dead', 'sent', 'disabled'],
    ['faye', 'Faye', 'needs_verification', 'pending', 'manual_qr'],
    ['gray', 'Gray', 'pending', 'sent']
  ],
  bay: [
    ['hana', 'Hana', 'logged_in', 'joined', 'clean'],
    ['ira', 'Ira', 'logged_in', 'joined'],
    ['jules', 'Jules · 人机检测未通过', 'dead', 'rejected'],
    ['kit', 'Kit', 'logged_out', 'sent', 'verify'],
    ['lee', 'Lee', 'pending', 'pending']
  ],
  cedar: [
    ['marlowe', 'Marlowe', 'session_unconfirmed', 'joined', 'unknown'],
    ['nico', 'Nico', 'otp_required', 'sent'],
    ['oak', 'Oak', 'captcha', 'rejected'],
    ['pia', 'Pia · 家庭组冲突', 'logged_out', 'conflict']
  ],
  echo: [
    ['quinn', 'Quinn', 'logged_in', 'joined', 'disabled'],
    ['ren', 'Ren', 'suspended', 'none', 'disabled'],
    ['sage', 'Sage', 'pending', 'sent']
  ],
  grove: [
    ['tao', 'Tao', 'logged_in', 'joined', 'clean'],
    ['uma', 'Uma', 'logged_in', 'joined', 'verify'],
    ['vera', 'Vera', 'qr_challenge', 'sent', 'manual_qr'],
    ['wren', 'Wren', 'logged_out', 'pending']
  ],
  harbor: [
    ['xiu', 'Xiu', 'sms_required', 'pending', 'verify'],
    ['yuri', 'Yuri', 'no_account', 'rejected']
  ],
  orbit: [
    ['zane', 'Zane', 'logged_in', 'joined'],
    ['mika', 'Mika', 'logged_in', 'joined', 'clean'],
    ['jo', 'Jo', 'blocked', 'conflict'],
    ['val', 'Val', 'bad_password', 'pending']
  ],
  prairie: [
    ['lin', 'Lin · 预备成员', 'pending'],
    ['noa', 'Noa', 'running', 'pending']
  ],
  tide: [
    ['rue', 'Rue', 'closed'],
    ['nadi', 'Nadi', 'unknown', 'conflict']
  ],
  '': [
    ['sol', 'Sol · 待划分母号', 'pending'],
    ['beau', 'Beau · 待重新检查', 'error', 'none', 'qr_failed'],
    ['shan', 'Shan', 'launching', 'none', 'unknown']
  ]
};

const standaloneRows = [
  ['ivy', 'Ivy · 独立验证', 'logged_in', 'none', 'clean'],
  ['jin', 'Jin · 已退出登录', 'logged_out'],
  ['lark', 'Lark · 待补资料', 'pending'],
  ['mica', 'Mica · 待核实', 'session_unconfirmed'],
  ['reed', 'Reed', 'closed'],
  ['serin', 'Serin · 旧记录', 'unknown'],
  ['tess', 'Tess · 归档', 'dead'],
  ['yun', 'Yun · 浏览器已打开', 'logged_in']
];

const statusDetails = {
  pending: '资料待核对',
  launching: '已创建启动任务，正在准备窗口',
  running: '实例已就绪，正在处理当前任务',
  logged_in: '已匹配预期邮箱，登录态有效',
  session_unconfirmed: '会话存在，等待复核邮箱',
  otp_required: '登录页要求输入二次验证码',
  sms_required: '登录页要求短信验证',
  needs_verification: '当前会话等待人工确认',
  qr_challenge: '登录页需要扫描二维码',
  no_account: '登录页未找到此邮箱',
  unknown: '暂未取得足够状态信息',
  captcha: '登录页出现人机验证',
  bad_password: '登录页拒绝了当前密码',
  blocked: '登录被服务端拦截',
  suspended: '账号已停用',
  logged_out: '未发现有效登录态',
  closed: '窗口已关闭',
  dead: '多次复检后标记为死号',
  error: '读取状态超时，等待复查'
};

const familyDetails = {
  no_family: '未找到已建立的家庭组',
  member_of_other: '目前是其他家庭组的成员',
  not_logged_in: '会话已失效，待登录后复核',
  error: '家庭详情页未能完成加载',
  unknown: '页面未返回清楚的家庭组状态'
};

const paymentDetails = {
  open: '付款资料开启',
  closed_or_none: '付款资料已关闭或未曾开通',
  not_logged_in: '会话已失效，待登录后复核',
  error: '付款设置未能完成加载'
};

const shellDetails = {
  clean: '终端会话正常',
  verify: '终端页等待验证',
  bound_phone: '终端页要求验证已绑定号码',
  disabled: '云服务不可用',
  manual_qr: '示例会话待人工确认',
  qr_failed: '验证窗口已结束',
  unknown: '尚未核对终端状态'
};

const planNames = {
  'ultra-family': ['Google AI Ultra', 'YouTube Premium'],
  ultra: ['Google AI Ultra'],
  pro: ['Google AI Pro'],
  youtube: ['YouTube Premium'],
  storage: ['Google One 2 TB']
};

function rosterMember(name, email, rank) {
  return { name: name.split(' · ')[0], email, href: `https://${domain}/family/member/g/${804_200 + rank}` };
}

function familyInspection(state, key, children, checkedAt) {
  if (state !== 'manager') return { state, detail: familyDetails[state], checkedAt };
  const members = children.filter(child => child.parentKey === key && child.inviteState === 'joined')
    .map((child, index) => rosterMember(child.label, child.email, index + 1));
  if (key === 'aurora') members.push(rosterMember('Lin · 访客', `guest.lin@${domain}`, 5));
  const sharing = ['cedar', 'grove', 'spruce', 'tide'].includes(key) ? 'off' : 'on';
  const invitations = children.filter(child => child.parentKey === key && child.inviteState === 'sent' && child.status !== 'dead')
    .map((child, index) => ({ id: String(804_300 + index), name: child.label, email: child.email }));
  return {
    state, sharing, memberCount: members.length, capacity: 6, full: members.length === 5,
    members: members.map(member => member.name), memberRefs: members, invitations, domVerified: key !== 'cedar', checkedAt,
    detail: `已核对 ${members.length} 位家庭成员，${sharing === 'on' ? '套餐共享已开启' : '套餐共享待开启'}`
  };
}

function subscriptionInspection(plan, now, checkedAt) {
  const date = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const renew = `Renews on ${date.format(now + 23 * day)}`;
  const memberSince = date.format(now - 34 * day);
  const names = planNames[plan] || [];
  const items = names.map(name => name === 'YouTube Premium'
    ? { name, source: 'subscriptions', note: 'Family subscription', renew }
    : { name, source: 'one', note: `开通于 ${memberSince}`, memberSince, renew: '' });
  const details = { none: '两个来源均无有效订阅', not_logged_in: '会话已过期，订阅状态待重新读取', error: '订阅页加载超时' };
  return {
    state: items.length ? 'active' : plan, items, checkedAt,
    detail: items.length ? `${items.length} 项订阅已核对` : details[plan],
    evidence: items.map(item => item.renew || `Current plan: ${item.name}`)
  };
}

function cloudInspection(account, checkedAt) {
  const state = account.key === 'echo' ? 'banned'
    : account.key === 'marlowe' ? 'unauthorized'
      : ['aurora', 'bay', 'alex', 'della', 'gray', 'ivy', 'orbit', 'mika'].includes(account.key) ? 'clean' : 'unknown';
  if (state === 'unknown' && !account.shell) return null;
  const shell = account.shell ? { state: account.shell, checkedAt, detail: shellDetails[account.shell] } : null;
  return {
    state, shell,
    detail: state === 'clean' ? '最近一次示例检查通过' : state === 'banned' ? '示例账号访问已停用'
      : state === 'unauthorized' ? '示例授权已过期' : '',
    checkedAt: state === 'unknown' ? 0 : checkedAt,
    refreshToken: state === 'unknown' ? '' : 'demo-placeholder-refresh-token',
    authorizedAt: state === 'unknown' ? 0 : checkedAt - 19 * minute,
    unlock: state === 'clean' ? { state: 'unlocked', project: `demo-cloud-${account.key}`, detail: '示例项目已关联', checkedAt }
      : state === 'banned' ? { state: 'ineligible', detail: '示例账号无法关联项目', checkedAt } : null,
    lastAuthStats: state === 'unknown' ? null : { totalMs: 7_254, browserRequests: 11, nodeCalls: [] },
    ...(account.key === 'aurora' || account.key === 'alex' ? {
      requestProbe: { ok: true, status: 200, ms: 840, checkedAt, detail: '样例请求已通过' },
      quota: {
        ok: true, checkedAt, detail: '样例额度同步完成', groups: [{ name: 'Gemini', buckets: [
          { id: 'demo-hourly', window: '小时额度', remainingPct: 75, resetTime: new Date(checkedAt + 63 * minute).toISOString() },
          { id: 'demo-weekly', window: '每周额度', remainingPct: 42, resetTime: new Date(checkedAt + 3 * day).toISOString() }
        ] }], models: [{ modelId: 'gemini-example', remainingPct: 75 }]
      }
    } : {})
  };
}

function accountIdentity(key, role) {
  const email = `${role === 'standalone' ? 'independent' : role}.${key}@${domain}`;
  return { key, email, id: idForEmail(email), role };
}

function otherIdentity([key, label, status, inviteState = 'none', shell], role, parentKey = '') {
  return { ...accountIdentity(key, role), label, status, inviteState, shell, parentKey };
}

async function importGroup(accounts, defaults, importedBy) {
  const text = accounts.map(account => `${account.email}----demo-placeholder----recovery@${domain}----${totpExample}`).join('\n');
  assert.equal((await importAccounts(text, defaults, { importedBy })).added, accounts.length);
}

export async function seedDemoAccounts(now, { admin, operator }) {
  const masters = masterRows.map(([key, label, status, family, payments, subscription]) => ({
    ...accountIdentity(key, 'master'), label, status, family, payments, subscription
  }));
  const children = [];
  const standalone = standaloneRows.map(row => otherIdentity(row, 'standalone'));
  await importGroup(masters, { role: 'master' }, admin.id);
  for (const [parentKey, rows] of Object.entries(childGroups)) {
    const group = rows.map(row => otherIdentity(row, 'child', parentKey));
    const parentEmail = masters.find(master => master.key === parentKey)?.email || '';
    await importGroup(group, { role: 'child', parentEmail }, operator.id);
    children.push(...group);
  }
  await importGroup(standalone, { role: 'standalone' });

  const accounts = [...masters, ...children, ...standalone];
  for (const [index, account] of accounts.entries()) {
    const { role, status, key, label } = account;
    const statusAt = now - (index % 17 + 4) * minute;
    const loggedIn = status === 'logged_in';
    const checked = !['pending', 'launching', 'running'].includes(status);
    const statusDetail = statusDetails[status];
    const stats = {
      loginOk: loggedIn ? 1 + index % 8 : 0,
      loginFail: checked && !loggedIn ? 1 + index % 3 : 0,
      familySent: role === 'master' ? children.filter(child => child.parentKey === key && ['sent', 'joined'].includes(child.inviteState)).length : 0,
      paymentsClosed: account.payments === 'closed_or_none' ? 1 : 0
    };
    const screen = role !== 'child' || !checked ? null : {
      state: status === 'dead' ? 'dead' : loggedIn ? 'ok' : 'unknown',
      reason: status === 'dead' ? 'captcha' : '', detail: statusDetail, checkedAt: statusAt
    };
    const inspect = account.family ? {
      checkedAt: statusAt,
      family: familyInspection(account.family, key, children, statusAt),
      payments: { state: account.payments, detail: paymentDetails[account.payments], checkedAt: statusAt },
      subscription: subscriptionInspection(account.subscription, now, statusAt)
    } : null;

    await patchAccount(account.id, {
      label, status, statusDetail, statusAt, stats, screen, inspect,
      inviteState: account.inviteState || 'none',
      createdAt: now - (12 + (index % 7)) * day - (accounts.length - index) * minute,
      lastLoginAt: loggedIn ? statusAt - 7 * minute : 0,
      lastCheckAt: checked ? statusAt : 0,
      agy: cloudInspection(account, statusAt),
      history: checked ? [{ ts: now - (65 + index % 19) * minute, action: 'verify', ok: loggedIn, state: status, detail: statusDetail }] : [],
      ...(['fjord', 'lark', 'sol'].includes(key) ? { password: '', totp: '', recovery: '' } : {}),
      ...(key === 'aurora' ? {
        familyKicks: [{ name: 'Morgan', email: `former.morgan@${domain}`, memberId: '804207', method: 'protocol', at: now - 4 * day }],
        push: {
          matrixrouter: { ok: true, remoteId: 'demo-remote-101', at: now - 31 * minute },
          bykey: { ok: false, error: '样例目标暂不可用', at: now - 16 * minute }
        }
      } : {})
    });
  }
  return { masters, children, standalone };
}

export async function seedDemoArchive(now) {
  const external = [accountIdentity('handoff', 'child'), accountIdentity('delivery', 'standalone')];
  const deleted = [accountIdentity('removed', 'child'), accountIdentity('obsolete', 'standalone')];
  for (const [index, account] of [...external, ...deleted].entries()) {
    const isExternal = external.includes(account);
    const at = now - (index + 1) * day;
    await importGroup([account], { role: account.role });
    await patchAccount(account.id, isExternal
      ? { label: '演示 · 已交付', status: 'logged_in', external: true, externalAt: at, externalBy: 'export' }
      : { label: '演示 · 可恢复', status: 'logged_out', deleted: true, deletedAt: at });
  }
}
