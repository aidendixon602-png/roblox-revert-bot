// Minimal leveled logger with optional JSON output.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[process.env.LOG_LEVEL ?? 'info'] ?? 20;
const json = process.env.LOG_JSON === '1';

function emit(level, message, extra) {
  if (LEVELS[level] < threshold) return;
  const time = new Date().toISOString();
  if (json) {
    console.log(JSON.stringify({ time, level, message, ...(extra ?? {}) }));
    return;
  }
  const stream = level === 'error' || level === 'warn' ? console.error : console.log;
  const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
  stream(`${time} ${level.toUpperCase().padEnd(5)} ${message}${suffix}`);
}

export const logger = {
  debug: (m, e) => emit('debug', m, e),
  info: (m, e) => emit('info', m, e),
  warn: (m, e) => emit('warn', m, e),
  error: (m, e) => emit('error', m, e),
};
