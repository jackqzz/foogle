export type AccountKind = 'masters' | 'children'
export type AccountRole = 'master' | 'child' | 'standalone'

export const statusLabels = {
  pending: '待处理',
  launching: '启动中',
  running: '执行中',
  logged_in: '已登录',
  session_unconfirmed: '登录待核对',
  otp_required: '需二次验证码',
  sms_required: '需短信验证',
  needs_verification: '需人工验证',
  qr_challenge: '需二维码验证',
  no_account: '账号不存在',
  unknown: '未知',
  captcha: '人机验证',
  bad_password: '密码错误',
  blocked: '被风控拦截',
  suspended: '账号被停用',
  logged_out: '未登录',
  closed: '已关闭',
  dead: '死号',
  error: '出错'
} as const

const verificationStatuses = new Set<string>([
  'dead', 'captcha', 'qr_challenge', 'needs_verification', 'sms_required',
  'blocked', 'suspended', 'bad_password', 'no_account'
])

export const accountStatusFilters = {
  ...statusLabels,
  agy_banned: '反重力已封',
  agy_clean: '反重力未封',
  agy_unauthorized: '反重力授权失效',
  agy_unchecked: '反重力未测'
} as const

export type AccountStatusFilter = keyof typeof accountStatusFilters

export interface AccountEvidence {
  state?: string
  reason?: string
  detail?: string
  checkedAt?: number
}

export interface Subscription extends AccountEvidence {
  items?: { name: string; renew?: string; note?: string }[]
}

export interface FamilyMember {
  name: string
  email?: string
  href?: string
}

export interface FamilyInvitation {
  id?: string
  name?: string
  email?: string
}

export interface AgyRequestProbe extends AccountEvidence {
  ok?: boolean
  status?: number
  ms?: number
  error?: string
}

export interface AgyQuota {
  ok?: boolean
  checkedAt?: number
  detail?: string
  groups?: {
    name: string
    buckets: {
      id?: string
      window?: string
      remainingPct?: number | null
      resetTime?: string
      resetInMs?: number | null
    }[]
  }[]
  models?: { modelId: string; remainingPct?: number | null; resetTime?: string }[]
}

export interface AccountRosterMember {
  id: string
  parentId: string
  email: string
  inviteState?: string
  dead?: boolean
  lastLoginAt?: number
  shellState?: string
}

export interface AccountHistory {
  ts?: number
  action?: string
  type?: string
  state?: string
  ok?: boolean
  detail?: string
  msg?: string
}

export interface AccountProxyInfo {
  ok?: boolean
  exitIp?: string
  country?: string
  ms?: number | null
  error?: string
}

export interface Account {
  id: string
  email: string
  role: AccountRole
  label?: string
  channelUserId?: string
  channelId?: string
  importedBy?: string
  importedAt?: number
  deleted?: boolean
  external?: boolean
  status?: string
  statusLabel?: string
  statusDetail?: string
  statusAt?: number
  lastLoginAt?: number
  lastCheckAt?: number
  hasPassword?: boolean
  hasTotp?: boolean
  password?: string
  recovery?: string
  totp?: string
  live?: boolean
  liveKind?: string
  hasQr?: boolean
  createdAt?: number
  proxy?: string
  proxyMasked?: string
  proxyInfo?: AccountProxyInfo | null
  fingerprint?: {
    platform?: string
    screen?: string
    cores?: number | null
    memory?: string | number
    gpu?: string
    timezone?: string
    locale?: string
  }
  timezone?: string
  locale?: string
  stats?: { loginOk?: number; loginFail?: number; familySent?: number; paymentsClosed?: number }
  history?: AccountHistory[]
  parentId?: string
  parentEmail?: string
  poolContainerId?: string
  poolContainerName?: string
  slots?: { used?: number }
  inviteState?: string
  screen?: AccountEvidence | null
  inspect?: {
    family?: AccountEvidence & {
      sharing?: string
      memberCount?: number
      full?: boolean
      members?: string[]
      memberRefs?: FamilyMember[]
      invitations?: FamilyInvitation[]
      domVerified?: boolean
    }
    payments?: AccountEvidence
    subscription?: Subscription
  } | null
  agy?: AccountEvidence & {
    refreshToken?: string | boolean
    authorizedAt?: number
    unlockedForFamily?: boolean
    unlock?: (AccountEvidence & { project?: string }) | null
    shell?: AccountEvidence | null
    requestProbe?: AgyRequestProbe | null
    quota?: AgyQuota | null
    lastAuthStats?: { totalMs?: number; browserRequests?: number; nodeCalls?: unknown[] } | null
  } | null
  push?: Record<string, { ok: boolean; remoteId?: string; providerId?: string; error?: string; note?: string; at?: number }> | null
  familyKicks?: { email?: string; name?: string; memberId?: string; at?: number; method?: string }[]
  containerChildren?: AccountRosterMember[]
  childrenProfileId?: string
  childrenProfileName?: string
}

export type RemovalTarget = Pick<Account, 'id' | 'email' | 'inviteState'>

interface MasterGroup {
  master: Account
  children: Account[]
}

export interface AccountSnapshot {
  tree?: ((Account & { children?: Account[] }) | (MasterGroup & { slots?: Account['slots'] }))[]
  standalone?: Account[]
  accounts?: Account[]
}

export interface AccountIndex {
  accounts: Account[]
  byId: Map<string, Account>
  masters: MasterGroup[]
}

export function buildAccountIndex(snapshot?: AccountSnapshot): AccountIndex {
  const byId = new Map<string, Account>()
  const masters: MasterGroup[] = []

  for (const group of snapshot?.tree ?? []) {
    const { children = [], ...entry } = group
    const master = 'master' in entry ? { ...entry.master, slots: entry.slots ?? entry.master.slots } : entry
    byId.set(master.id, master)
    masters.push({ master, children })
    for (const child of children) byId.set(child.id, child)
  }
  for (const account of [...(snapshot?.standalone ?? []), ...(snapshot?.accounts ?? [])]) {
    if (!byId.has(account.id)) byId.set(account.id, account)
  }
  const accounts = [...byId.values()]

  if (!snapshot?.tree) {
    const childrenByParent = new Map<string, Account[]>()
    for (const account of accounts) {
      if (!account.parentId || account.role !== 'child') continue
      const children = childrenByParent.get(account.parentId) ?? []
      children.push(account)
      childrenByParent.set(account.parentId, children)
    }
    const flatMasters = accounts
      .filter((account) => account.role === 'master')
      .map((master) => ({ master, children: childrenByParent.get(master.id) ?? [] }))
    flatMasters.sort((a, b) => (b.master.slots?.used ?? b.children.length) - (a.master.slots?.used ?? a.children.length)
      || a.master.email.localeCompare(b.master.email))
    masters.push(...flatMasters)
  }

  return { accounts, byId, masters }
}

export function isMarkedDead(account: Account): boolean {
  return account.status === 'dead' || account.screen?.state === 'dead'
}

export function isDeadOrVerification(account: Account): boolean {
  return isMarkedDead(account) || verificationStatuses.has(account.status ?? '')
}

export function hasNoSubscription(subscription?: Subscription): boolean {
  return subscription?.state === 'none'
    || (subscription?.state === 'active' && Array.isArray(subscription.items) && subscription.items.length === 0)
}

function hiddenMaster(account: Account, showDead?: boolean): boolean {
  return (!showDead && isMarkedDead(account))
    || account.agy?.state === 'banned'
    || hasNoSubscription(account.inspect?.subscription)
}

export interface AccountFilters {
  search?: string
  status?: AccountStatusFilter
  parentId?: string
  poolId?: string
  importedBy?: string
  role?: 'child' | 'standalone'
  deadOnly?: boolean
  showDead?: boolean
  hideDead: boolean
  hideNoSub: boolean
}

export function readAccountFilters(params: URLSearchParams): Omit<AccountFilters, 'hideDead' | 'hideNoSub' | 'search'> {
  const status = params.get('status')
  const role = params.get('role')
  return {
    status: status && Object.hasOwn(accountStatusFilters, status) ? status as AccountStatusFilter : undefined,
    parentId: params.get('parent') || undefined,
    poolId: params.get('pool') || undefined,
    importedBy: params.get('importedBy') || undefined,
    role: role === 'child' || role === 'standalone' ? role : undefined,
    deadOnly: params.get('health') === 'dead',
    showDead: params.get('showDead') === '1'
  }
}

function matchesStatus(account: Account, status?: AccountStatusFilter): boolean {
  if (status === 'agy_banned') return account.agy?.state === 'banned'
  if (status === 'agy_clean') return account.agy?.state === 'clean'
  if (status === 'agy_unauthorized') return account.agy?.state === 'unauthorized'
  if (status === 'agy_unchecked') return !['banned', 'clean'].includes(account.agy?.state ?? '')
  return !status || account.status === status
}

export function visibleAccounts(index: AccountIndex, kind: AccountKind, filters: AccountFilters): Account[] {
  const { status, parentId, poolId, importedBy, role, deadOnly, hideDead, hideNoSub, showDead } = filters
  const search = filters.search?.trim().toLowerCase()
  const includeUnsubscribed = status === 'agy_banned' || status === 'dead' || deadOnly
  const includeVerification = showDead || deadOnly || (status && verificationStatuses.has(status)) || status === 'agy_banned'
  const isMasters = kind === 'masters'
  const candidates = isMasters ? index.masters.map(({ master }) => master) : index.accounts
  const visible = candidates.filter((account) => {
    if ((account.role === 'master') !== isMasters || !matchesStatus(account, status)) return false
    if (!isMasters && role && account.role !== role) return false
    if (parentId && account.parentId !== parentId) return false
    if (poolId && account.poolContainerId !== poolId) return false
    /* 归属软隔离（2026-12-14 用户裁决）：importedBy=X 命中「账号自标记=X」或
       「其父母号标记=X」——我名下母号的子号天然归我，与谁代挂无关；'all'=不过滤 */
    if (importedBy && importedBy !== 'all') {
      const own = importedBy === 'none' ? !account.importedBy : account.importedBy === importedBy;
      const viaParent = importedBy !== 'none' && account.parentId
        && index.byId.get(account.parentId)?.importedBy === importedBy;
      if (!own && !viaParent) return false;
    }
    if (deadOnly && !isMarkedDead(account)) return false

    const parent = account.parentId ? index.byId.get(account.parentId) : undefined
    const parentEmail = account.parentId ? parent?.email || account.parentEmail : undefined
    if (search && ![account.email, account.label, account.proxy, parentEmail]
      .some((value) => value?.toLowerCase().includes(search))) return false
    if (hideNoSub && !includeUnsubscribed) {
      if (isMasters && hiddenMaster(account, showDead)) return false
      if (account.role === 'child' && !search && !parentId && !poolId && parent && hiddenMaster(parent)) return false
    }
    return isMasters || !hideDead || includeVerification || !isDeadOrVerification(account)
  })
  if (!isMasters) visible.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.email.localeCompare(b.email))
  return visible
}

export function selectedRows(rows: Account[], selected: ReadonlySet<string>): Account[] {
  return rows.filter((account) => selected.has(account.id))
}

export function pullCandidates(index: AccountIndex, masterId: string) {
  return index.accounts.filter(account => account.role !== 'master').map(account => {
    const parent = account.parentId ? index.byId.get(account.parentId) : undefined
    const parentEmail = parent?.email || account.parentEmail || '其他母号'
    const hasOtherParent = Boolean(account.parentId && account.parentId !== masterId)
    const invite = account.inviteState?.toLowerCase()
    let unavailable = ''
    if (isMarkedDead(account)) unavailable = '死号'
    else if (invite === 'conflict') unavailable = '已在其他家庭'
    else if (invite === 'joined') unavailable = hasOtherParent ? `已加入 ${parentEmail} 的家庭` : '已加入家庭'
    else if (hasOtherParent && (invite === 'sent' || invite === 'pending')) unavailable = `${parentEmail} 有待处理邀请`
    else if (!account.agy?.unlockedForFamily) unavailable = '未通过 GCP 解锁复核'
    const note = account.parentId === masterId ? '本母号子号' : hasOtherParent ? `当前归属 ${parentEmail}，选中后重新关联` : '未划分'
    return { account, unavailable, note }
  }).sort((a, b) => Number(Boolean(a.unavailable)) - Number(Boolean(b.unavailable)) || a.account.email.localeCompare(b.account.email))
}

export function isRelatedChild(account: Account): boolean {
  return account.role === 'child' && Boolean(account.parentId)
}

export const batchLabels = {
  launch: '启动',
  login: '登录',
  close: '关闭',
  verify: '核对',
  payments: '关支付',
  shellunlock: 'GCP 验证',
  agauth: '授权',
  family: '邀请并加入',
  familyremove: '踢出家庭',
  familyaccept: '接受邀请'
} as const

export type BatchAction = keyof typeof batchLabels

export function batchRequest(action: BatchAction, rows: Account[], selected: ReadonlySet<string>) {
  const picked = selectedRows(rows, selected)
  const targets = action === 'family' || action === 'familyremove'
    ? picked.filter(isRelatedChild)
    : (picked.length > 0 ? picked : rows)
  const ids = targets.map(({ id }) => id)
  return ids.length ? { action, ids } : null
}

export function masterAssignment(ids: string[], parentEmail: string) {
  if (!ids.length) return null
  const set = parentEmail ? { parentEmail, role: 'child' as const } : { parentEmail: '' }
  return { ids, set }
}

export type ImportAction = 'warmup' | 'login'

export interface ImportDraft {
  kind: AccountKind
  text: string
  proxy?: string
  afterAction?: ImportAction
}

export interface ImportItem {
  line?: number
  email: string
  role?: AccountRole
  parentEmail?: string
  action?: string
}

export interface ImportIssue {
  line?: number
  email?: string
  code?: string
  reason?: string
  message?: string
}

export interface ImportResult {
  dryRun?: boolean
  added: number
  updated: number
  skipped: number
  items: ImportItem[]
  conflicts: ImportIssue[]
  errors: ImportIssue[]
  warnings: ImportIssue[]
  groups: {
    master?: { id: string; email: string; isNew?: boolean }
    children?: { id: string; email: string; isNew?: boolean }[]
  }[]
  proxyAssign?: { assigned?: number; exhausted?: string[] } | null
  importJobs?: { action: ImportAction; queued: number; skipped: number }
  autoImportJobs?: number
  autoImportBatch?: string
}

export function accountImportBody(draft: ImportDraft, dryRun: boolean) {
  const role = draft.kind === 'masters' ? 'master' : 'child'
  const proxy = draft.proxy?.trim()
  return {
    text: draft.text,
    defaults: {
      role,
      ...(proxy ? { proxy } : {})
    },
    dryRun,
    mastersOnly: role === 'master',
    ...(!dryRun ? { childStorage: 'pool', ...(draft.afterAction ? { afterAction: draft.afterAction } : {}) } : {})
  }
}

export type TextExportScope = 'all' | 'masters' | 'children' | 'standalone' | 'by_parent'

export function textExportPath(ids: string[], scope: TextExportScope, parentId?: string): string | null {
  if (!ids.length && scope === 'by_parent' && !parentId) return null
  const query = ids.length ? new URLSearchParams({ ids: ids.join(',') }) : new URLSearchParams({ scope })
  if (!ids.length && scope === 'by_parent' && parentId) query.set('parent', parentId)
  return `/api/export-text?${query}`
}

export function closeRemovedAccount(params: URLSearchParams, ids: string[]): URLSearchParams | null {
  if (!ids.includes(params.get('account') || '')) return null
  const next = new URLSearchParams(params)
  next.delete('account')
  return next
}
