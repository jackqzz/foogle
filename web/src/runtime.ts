export type Runtime = {
  queued: number;
  active: number;
  activeParallel?: number;
  done: number;
  review: number;
  failed: number;
  waitingQr?: number;
  reviewingQr?: number;
};

export function runningJobs({ active, activeParallel = 0 }: Runtime) {
  return active + activeParallel;
}

export type Job = {
  id: string;
  accountId: string;
  accountEmail?: string;
  accountRole?: string;
  action: string;
  state: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
  result?: { detail?: string } | null;
  manual?: { kind?: string; parentId?: string; message: string };
  qrPhase?: 'qr-waiting' | 'qr-review';
  qrDetail?: string;
  params?: { chain?: { batch: string; steps: string[]; step: number }; auto?: boolean };
};

export type Log = { ts: number; level: string; msg: string };
export type Connection = 'connecting' | 'connected' | 'reconnecting';
type Change = 'account' | 'accounts' | 'job' | 'jobs' | 'log';

export function taskPhase(job: Pick<Job, 'state' | 'manual' | 'qrPhase'>) {
  if (job.state !== 'running') return job.state;
  return job.manual ? 'manual' : job.qrPhase || job.state;
}

export function manualAnswerPath(job: Pick<Job, 'id' | 'state' | 'manual'>) {
  if (job.state !== 'running' || !job.manual?.parentId) return null;
  return `/api/accounts/${encodeURIComponent(job.manual.parentId)}/container-jobs/${encodeURIComponent(job.id)}/answer`;
}

export function manualTaskView(job: Pick<Job, 'id' | 'state' | 'manual'>) {
  if (job.state !== 'running' || !job.manual) return null;
  return { message: job.manual.message, answerPath: manualAnswerPath(job) };
}

export function watchEvents(stream: EventTarget & { close: () => void }, handlers: {
  connection: (state: Connection) => void;
  change: (name: Change) => void;
}) {
  const listeners: [string, EventListener][] = [
    ['open', () => handlers.connection('connected')],
    ['error', () => handlers.connection('reconnecting')],
    ['account', () => handlers.change('account')],
    ['accounts', () => handlers.change('accounts')],
    ['job', () => handlers.change('job')],
    ['jobs', () => handlers.change('jobs')],
    ['log', () => handlers.change('log')]
  ];
  listeners.forEach(([name, listener]) => stream.addEventListener(name, listener));
  return () => {
    listeners.forEach(([name, listener]) => stream.removeEventListener(name, listener));
    stream.close();
  };
}
