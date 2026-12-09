import test from 'node:test';
import assert from 'node:assert/strict';
import { formatLocalDateTime, parseLocalDateTime, incidentRange } from '../public/incidentTime.js';

test('quick ranges and date formatting use the local timezone', () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const now = new Date('2026-12-09T16:52:31.000Z');
    assert.equal(formatLocalDateTime(now), '2026-12-09T08:52');
    assert.deepEqual(incidentRange('day', now), { from: '2026-12-08T08:52', to: '2026-12-09T08:52' });
    assert.deepEqual(incidentRange('hour', now), { from: '2026-12-09T07:52', to: '2026-12-09T08:52' });
    assert.deepEqual(incidentRange('today', now), { from: '2026-12-09T00:00', to: '2026-12-09T08:52' });
    assert.deepEqual(incidentRange('week', now), { from: '2026-12-02T08:52', to: '2026-12-09T08:52' });
    assert.deepEqual(incidentRange('month', now), { from: '2026-11-09T08:52', to: '2026-12-09T08:52' });
    assert.equal(parseLocalDateTime('2026-12-08T14:47').toISOString(), '2026-12-08T22:47:00.000Z');
    assert.equal(parseLocalDateTime('2026-03-08T02:30'), null, 'nonexistent DST times are rejected');
    assert.equal(parseLocalDateTime('2026-02-30T12:00'), null);
    assert.equal(parseLocalDateTime(''), null);
    assert.equal(incidentRange('unknown', now), null);
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});
