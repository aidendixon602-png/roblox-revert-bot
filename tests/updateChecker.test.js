import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { UpdateChecker } from '../src/updateChecker.js';

test('release checker identifies a newer stable release', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ tag_name: 'v99.0.0', html_url: 'https://github.com/aidendixon602-png/roblox-revert-bot/releases/tag/v99.0.0' }),
  });
  try {
    const checker = new UpdateChecker();
    const status = await checker.runNow();
    assert.equal(status.updateAvailable, true);
    assert.equal(status.latestVersion, '99.0.0');
    assert.equal(status.error, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('release checker handles repositories without a published stable release', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    const checker = new UpdateChecker();
    const status = await checker.runNow();
    assert.equal(status.updateAvailable, false);
    assert.equal(status.latestVersion, null);
    assert.equal(status.error, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('release checker reports temporary GitHub failures without crashing', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  try {
    const checker = new UpdateChecker();
    const status = await checker.runNow();
    assert.match(status.error, /HTTP 503/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('update and connection maintenance modules pass Node syntax validation', () => {
  for (const file of [
    'scripts/update.js',
    'src/updateChecker.js',
    'src/monitor.js',
    'src/roblox/client.js',
    'src/incidentRecovery.js',
    'src/http/routes.js',
    'src/server.js',
  ]) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, file + ': ' + (result.stderr || result.stdout));
  }
});
