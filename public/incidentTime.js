// datetime-local inputs display the browser's local timezone, not UTC.
export function formatLocalDateTime(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

export function parseLocalDateTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const date = new Date(value);
  // Reject invalid dates and nonexistent local times during a DST jump.
  return Number.isFinite(date.getTime()) && formatLocalDateTime(date) === value ? date : null;
}

export function incidentRange(preset, now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  let from;
  if (preset === 'today') {
    from = new Date(now);
    from.setHours(0, 0, 0, 0);
  } else {
    const duration = { hour: 3600_000, day: 24 * 3600_000, week: 7 * 24 * 3600_000, month: 30 * 24 * 3600_000 }[preset];
    if (!duration) return null;
    from = new Date(now.getTime() - duration);
  }
  return { from: formatLocalDateTime(from), to: formatLocalDateTime(now) };
}
