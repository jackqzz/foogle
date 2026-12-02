import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(0);

const ring = [];
const MAX = 3000;

const COLORS = {
  info: '\x1b[36m',
  ok: '\x1b[32m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  step: '\x1b[35m',
  dim: '\x1b[90m'
};

export function log(level, msg, meta) {
  const entry = { ts: Date.now(), level, msg, meta: meta || null };
  ring.push(entry);
  if (ring.length > MAX) ring.shift();
  bus.emit('log', entry);

  const c = COLORS[level] || COLORS.info;
  const t = new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false });
  const tail = meta ? ` \x1b[90m${JSON.stringify(meta)}\x1b[0m` : '';
  const line = `\x1b[90m${t}\x1b[0m ${c}${level.toUpperCase().padEnd(4)}\x1b[0m ${msg}${tail}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
  return entry;
}

export const logger = {
  info: (m, x) => log('info', m, x),
  ok: (m, x) => log('ok', m, x),
  warn: (m, x) => log('warn', m, x),
  error: (m, x) => log('error', m, x),
  step: (m, x) => log('step', m, x),
  dim: (m, x) => log('dim', m, x)
};

export function logs(limit = 400) {
  return ring.slice(-limit);
}

export function clearLogs() {
  ring.length = 0;
}
