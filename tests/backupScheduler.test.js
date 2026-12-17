import test from 'node:test';
import assert from 'node:assert/strict';
import { BackupScheduler } from '../src/backupScheduler.js';

test('backup scheduler stays disabled when interval is zero', () => {
  const scheduler = new BackupScheduler({ store: { createBackup() { throw new Error('must not run'); } }, intervalHours: 0 });
  assert.equal(scheduler.start(), false);
  assert.equal(scheduler.status().enabled, false);
  scheduler.stop();
});

test('backup scheduler runs a verified backup and reports its status', async () => {
  let calls = 0;
  const scheduler = new BackupScheduler({
    store: {
      createBackup({ retention }) {
        calls += 1;
        assert.equal(retention, 7);
        return { name: 'revert-bot-test.db', createdAt: '2026-12-16T12:00:00.000Z', integrity: 'ok' };
      },
    },
    intervalHours: 24,
    retention: 7,
  });
  const result = await scheduler.runNow();
  assert.equal(result.ok, true);
  assert.equal(calls, 1);
  assert.equal(scheduler.status().enabled, true);
  assert.equal(scheduler.status().lastRun, '2026-12-16T12:00:00.000Z');
});

test('backup scheduler captures and reports failures without crashing the process', async () => {
  const scheduler = new BackupScheduler({
    store: { createBackup() { throw new Error('disk is full'); } },
    intervalHours: 24,
  });
  const result = await scheduler.runNow();
  assert.equal(result.ok, false);
  assert.match(result.error, /disk is full/);
  assert.match(scheduler.status().lastError, /disk is full/);
});
