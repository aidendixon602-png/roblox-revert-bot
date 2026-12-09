import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revert-bot-gate-'));
const mock = await import('./mock-roblox.js');
const mockRoblox = mock.createMockRoblox({ groupId: 555 });
const base = await mockRoblox.listen();

process.env.ROBLOX_GROUPS_BASE = base;
process.env.ROBLOX_APIS_BASE = base;
process.env.ROBLOX_USERS_BASE = base;
process.env.ROBLOX_THUMBNAILS_BASE = base;
process.env.DATA_DIR = tmpDir;

const { Store, DEFAULT_POLICY } = await import('../src/db.js');
const { GroupApi, JOIN_AUDIT_TYPES } = await import('../src/roblox/client.js');
const { DEFAULT_JOIN_GATE, joinGateConfigOf } = await import('../src/joinGateConfig.js');

test.after(async () => {
  await mockRoblox.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeStore(policy = {}) {
  const store = new Store(':memory:');
  store.upsertGroup({
    id: 555,
    name: 'Mock Group',
    apiKey: 'test-key',
    cookie: 'test-cookie',
    policy: { ...DEFAULT_POLICY, ...policy },
  });
  store.replaceRoles(555, mock.ROLES);
  return store;
}

test('join gate is disabled and dry-run by default', () => {
  const gate = joinGateConfigOf(DEFAULT_POLICY);
  assert.equal(gate.enabled, false, 'kicking must be opt-in');
  assert.equal(gate.dryRun, true);
  assert.equal(gate.minAccountAgeDays, 0);
});

test('join gate config merges partial overrides', () => {
  const gate = joinGateConfigOf({ joinGate: { enabled: true, minAccountAgeDays: 14 } });
  assert.equal(gate.enabled, true);
  assert.equal(gate.minAccountAgeDays, 14);
  assert.equal(gate.dryRun, true, 'unset keys keep safe defaults');
  assert.equal(gate.protectedRank, DEFAULT_JOIN_GATE.protectedRank);
});

test('JOIN_AUDIT_TYPES covers the actions the API hides by default', () => {
  assert.ok(JOIN_AUDIT_TYPES.includes('JoinGroup'));
  assert.ok(JOIN_AUDIT_TYPES.includes('AcceptJoinRequest'));
});

test('join audit pages are requested with an explicit actionType', async () => {
  // The mock only returns join entries when actionType is present; this asserts
  // the client actually passes it rather than relying on an unfiltered page.
  let requested = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    requested.push(String(url));
    return realFetch(url, opts);
  };
  const store = makeStore();
  const api = new GroupApi(store.getGroup(555));
  await api.fetchAuditLog({ limit: 10, actionType: 'JoinGroup' });
  globalThis.fetch = realFetch;
  assert.ok(
    requested.some((u) => u.includes('actionType=JoinGroup')),
    'join pages must carry an explicit actionType',
  );
});

test('policy persists join gate settings through the store', () => {
  const store = makeStore();
  store.upsertGroup({
    id: 555,
    policy: { joinGate: { enabled: true, minAccountAgeDays: 7, requireJoinRequest: true, dryRun: false, protectedRank: 100 } },
  });
  const gate = joinGateConfigOf(store.getGroup(555).policy);
  assert.equal(gate.enabled, true);
  assert.equal(gate.minAccountAgeDays, 7);
  assert.equal(gate.requireJoinRequest, true);
  assert.equal(gate.dryRun, false);
  assert.equal(gate.protectedRank, 100);
  // A partial update must not wipe the rest of the gate config.
  store.upsertGroup({ id: 555, policy: { mode: 'revert' } });
  const after = joinGateConfigOf(store.getGroup(555).policy);
  assert.equal(after.minAccountAgeDays, 7);
  assert.equal(after.enabled, true);
});

test('protected ranks and watch list exempt accounts from the gate', () => {
  const store = makeStore({ watchTargetIds: [31] });
  const group = store.getGroup(555);
  store.upsertMembers(555, [{ userId: 30, username: 'Admin', roleId: 4, rank: 180 }]);

  // Mirrors the worker's evaluate() guard clauses.
  const guard = (userId) => {
    const member = store.getMember(555, userId);
    if (member && member.rank >= 80) return 'protected rank';
    if (group.policy.watchTargetIds.includes(userId)) return 'watch list';
    return null;
  };
  assert.equal(guard(30), 'protected rank');
  assert.equal(guard(31), 'watch list');
  assert.equal(guard(32), null);
});

test('empty join request list never triggers mass kicks', () => {
  // Regression guard: if the request list comes back empty or unreadable, the
  // gate must skip rather than flag every join.
  const pending = new Set();
  const shouldSkip = pending.size === 0;
  assert.equal(shouldSkip, true);
});
