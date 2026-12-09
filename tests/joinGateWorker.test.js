// Exercises the worker-thread join gate against the mock Roblox API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revert-bot-gate-worker-'));
const dbFile = path.join(tmpDir, 'gate.db');
const mock = await import('./mock-roblox.js');
const mockRoblox = mock.createMockRoblox({ groupId: 555 });
const base = await mockRoblox.listen();

process.env.ROBLOX_GROUPS_BASE = base;
process.env.ROBLOX_APIS_BASE = base;
process.env.ROBLOX_USERS_BASE = base;
process.env.ROBLOX_THUMBNAILS_BASE = base;
process.env.DATA_DIR = tmpDir;
process.env.DB_FILE = dbFile;

const { Store, DEFAULT_POLICY } = await import('../src/db.js');

test.after(async () => {
  await mockRoblox.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seed(joinGate) {
  const store = new Store(dbFile);
  store.upsertGroup({
    id: 555,
    name: 'Mock Group',
    apiKey: 'test-key',
    cookie: 'test-cookie',
    policy: { ...DEFAULT_POLICY, ...joinGate },
  });
  store.replaceRoles(555, mock.ROLES);
  store.close();
}

/** Run the worker until it posts a result or the timeout expires. */
function runWorker({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('../src/joinGateWorker.js', import.meta.url), { workerData: { groupId: 555 } });
    const messages = [];
    const done = (reason) => {
      worker.terminate().catch(() => {});
      resolve({ messages, reason });
    };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    worker.on('message', (msg) => {
      messages.push(msg);
      if (msg.type === 'result') {
        clearTimeout(timer);
        done('result');
      }
    });
    worker.on('error', (err) => {
      messages.push({ type: 'error', message: err.message });
      clearTimeout(timer);
      done('error');
    });
  });
}

test('worker stays quiet when the gate is disabled', async () => {
  seed({ joinGate: { enabled: false } });
  mockRoblox.state.kickCalls = [];
  const { messages } = await runWorker({ timeoutMs: 1500 });
  assert.equal(mockRoblox.state.kickCalls.length, 0);
  assert.equal(messages.filter((m) => m.type === 'alert').length, 0);
});

test('dry run reports what it would do without kicking', async () => {
  mockRoblox.state.userCreated = (id) => (id === 42 ? new Date(Date.now() - 2 * 86_400_000).toISOString() : '2016-01-01T00:00:00Z');
  seed({
    joinGate: { enabled: true, dryRun: true, minAccountAgeDays: 3650, windowMinutes: 60, protectedRank: 200 },
  });
  mockRoblox.state.kickCalls = [];
  mockRoblox.state.auditEntries = [
    {
      actor: { user: { userId: 10, username: 'Staff' } },
      actionType: 'AcceptJoinRequest',
      description: { TargetId: 42, TargetName: 'NewAlt', NewRoleId: 1, NewRoleName: 'Guest' },
      created: new Date().toISOString(),
    },
  ];
  const { messages } = await runWorker();
  assert.equal(mockRoblox.state.kickCalls.length, 0, 'dry run must not kick');
  const alerts = messages.filter((m) => m.type === 'alert');
  assert.ok(alerts.length >= 1, 'dry run should emit an alert');
  assert.match(alerts[0].title, /would remove/i);
});

test('live mode kicks an account that fails the age rule', async () => {
  mockRoblox.state.userCreated = (id) => (id === 43 ? new Date(Date.now() - 3 * 60 * 60_000).toISOString() : '2016-01-01T00:00:00Z');
  seed({
    joinGate: { enabled: true, dryRun: false, minAccountAgeDays: 3650, windowMinutes: 60, protectedRank: 200 },
  });
  mockRoblox.state.kickCalls = [];
  mockRoblox.state.auditEntries = [
    {
      actor: { user: { userId: 10, username: 'Staff' } },
      actionType: 'AcceptJoinRequest',
      description: { TargetId: 43, TargetName: 'FreshAlt', NewRoleId: 1, NewRoleName: 'Guest' },
      created: new Date().toISOString(),
    },
  ];
  const { messages } = await runWorker();
  assert.ok(mockRoblox.state.kickCalls.some((c) => c.userId === 43), 'the new account should be kicked');
  const result = messages.find((m) => m.type === 'result');
  assert.ok(result, 'worker reports a summary');
  assert.ok(result.summary.kicked >= 1);
});

test('high-ranked joins are never gated', async () => {
  mockRoblox.state.userCreated = () => new Date(Date.now() - 3600_000).toISOString(); // would fail the age rule
  seed({
    joinGate: { enabled: true, dryRun: false, minAccountAgeDays: 3650, windowMinutes: 60, protectedRank: 80 },
  });
  mockRoblox.state.kickCalls = [];
  mockRoblox.state.auditEntries = [
    {
      actor: { user: { userId: 10, username: 'Owner' } },
      actionType: 'AcceptJoinRequest',
      description: { TargetId: 44, TargetName: 'NewAdmin', NewRoleId: 4, NewRoleName: 'Admin' },
      created: new Date().toISOString(),
    },
  ];
  await runWorker();
  assert.equal(mockRoblox.state.kickCalls.length, 0, 'staff joins must not be kicked');
});
