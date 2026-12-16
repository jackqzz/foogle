import type { PushProxyMode } from './pushModel';

/** 导入流水线可选动作（顺序固定——登录是一切后续的前置） */
export const PIPELINE_STEPS = ['login', 'agauth', 'gcpunlock'] as const;
export type PipelineStep = (typeof PIPELINE_STEPS)[number];
export const PIPELINE_STEP_LABELS: Record<PipelineStep, string> = {
  login: '登录',
  agauth: '反重力授权',
  gcpunlock: 'GCP 解锁',
};

export type AutomationConfig = {
  autoImport?: { enabled?: boolean; scope?: string; steps?: string[]; gcpAuto?: boolean };
  autoAssign?: { enabled?: boolean; perMaster?: number; pushTarget?: string };
  autoPush?: { enabled?: boolean; intervalMin?: number; target?: string; proxyMode?: PushProxyMode };
  autoProbe?: { enabled?: boolean; intervalMin?: number; autoClean?: boolean };
  autoUnlock?: { enabled?: boolean; intervalMin?: number };
};

type LastRun = { lastAt: number; error?: string };

export type AutomationMeta = {
  autoProbe?: LastRun & { queued: number; directDeleted: number; kicked: number };
  autoAssign?: LastRun & { masters: number; assigned: number; skipped: number };
  autoPush?: LastRun & { pushed: number; duplicated: number; failed: number; skipped: number; quotaBlocked?: number };
  autoUnlock?: LastRun & { queued: number; skipped: number };
};

export function automationFields({ autoImport, autoAssign, autoPush, autoProbe, autoUnlock }: AutomationConfig) {
  return {
    autoImport: {
      enabled: Boolean(autoImport?.enabled),
      scope: autoImport?.scope === 'children' ? 'children' : 'all',
      steps: Array.isArray(autoImport?.steps) && autoImport.steps.length
        ? autoImport.steps.filter((s): s is PipelineStep => PIPELINE_STEPS.includes(s as PipelineStep))
        : [...PIPELINE_STEPS],
      gcpAuto: autoImport?.gcpAuto === true,
    },
    autoAssign: {
      enabled: Boolean(autoAssign?.enabled),
      perMaster: String(autoAssign?.perMaster ?? 1),
    },
    autoPush: {
      enabled: autoPush?.enabled !== false,
      intervalMin: String(autoPush?.intervalMin ?? 1),
      target: autoPush?.target || autoAssign?.pushTarget || 'all',
      proxyMode: autoPush?.proxyMode === 'pool' || autoPush?.proxyMode === 'none' ? autoPush.proxyMode : 'keep',
    },
    autoProbe: {
      enabled: autoProbe?.enabled !== false,
      intervalMin: String(autoProbe?.intervalMin ?? 60),
      autoClean: autoProbe?.autoClean !== false,
    },
    autoUnlock: {
      enabled: autoUnlock?.enabled !== false,
      intervalMin: String(autoUnlock?.intervalMin ?? 1),
    },
  };
}

export type AutomationFields = ReturnType<typeof automationFields>;
export type AutomationGroup = keyof AutomationFields;

const numericFields = {
  autoImport: {},
  autoAssign: { perMaster: [1, 5, 1] },
  autoPush: { intervalMin: [1, 1440, 1] },
  autoProbe: { intervalMin: [5, Infinity, 60] },
  autoUnlock: { intervalMin: [1, 1440, 1] },
} as const;

export function automationPatch<K extends AutomationGroup>(group: K, changes: Partial<AutomationFields[K]>): AutomationConfig {
  const limits: Record<string, readonly [number, number, number]> = numericFields[group];
  const fields = Object.entries(changes).map(([field, value]) => {
    const range = limits[field];
    if (!range) return [field, value];
    const [min, max, fallback] = range;
    const parsed = Number(value);
    const amount = Number.isFinite(parsed) && parsed !== 0 ? parsed : fallback;
    return [field, Math.min(max, Math.max(min, amount))];
  });
  return { [group]: Object.fromEntries(fields) };
}

export function activeImportJobs(jobs: { state: string; params?: { chain?: { batch: string } } }[]) {
  return jobs.filter((job) => (job.state === 'queued' || job.state === 'running') &&
    job.params?.chain?.batch?.startsWith('imp')).length;
}
