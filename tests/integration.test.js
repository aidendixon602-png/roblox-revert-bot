// End-to-end test: mock Roblox API + real monitor + revert engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revert-bot-e2e-'));
const mock = await import('./mock-roblox.js');

const mockRoblox = mock.createMockRoblox({ groupId: 555 });
const baseUrl = await mockRoblox.listen();

// These must be set before src/config.js is first evaluated, so every module
// that touches config is imported dynamically below.
process.env.ROBLOX_GROUPS_BASE = baseUrl;
process.env.ROBLOX_APIS_BASE = baseUrl;
process.env.ROBLOX_USERS_BASE = baseUrl;
process.env.ROBLOX_THUMBNAILS_BASE = baseUrl;
process.env.DATA_DIR = tmpDir;
process.env.DEMO = '1';

const { Store, DEFAULT_POLICY } = await import('../src/db.js');
const { Monitor } = await import('../src/monitor.js');
const { RevertEngine } = await import('../src/revert.js');
const { GroupApi } = await import('../src/roblox/client.js');

test.after(async () => {
  await mockRoblox.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function auditEntry({ actionType, actorId, actorName, targetId, targetName, oldRole, newRole, minutesAgo = 0 }) {
  const oldRoleObj = mock.ROLES.find((r) => r.name === oldRole);
  const newRoleObj = mock.ROLES.find((r) => r.name === newRole);
  return {
    actor: { user: { userId: actorId, username: actorName } },
    actionType,
    description: {
      TargetId: targetId,
      TargetName: targetName,
      ...(oldRoleObj ? { OldRoleId: oldRoleObj.id, OldRoleName: oldRoleObj.name } : {}),
      ...(newRoleObj ? { NewRoleId: newRoleObj.id, NewRoleName: newRoleObj.name } : {}),
    },
    created: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  };
}

function makeStore() {
  const store = new Store(':memory:');
  store.upsertGroup({
    id: 555,
    name: 'Mock Group',
    apiKey: 'test-api-key',
    policy: { ...DEFAULT_POLICY, mode: 'alert' },
  });
  const group = store.getGroup(555);
  group.roles = store.listRoles(555).map((r) => ({ ...r, id: r.role_id }));
  return { store, group };
}

test('config picked up mock base urls', async () => {
  const { config } = await import('../src/config.js');
  assert.equal(config.baseUrls.groups, baseUrl, 'ROBLOX_GROUPS_BASE must be honoured');
});

test('audit log parsing normalises Roblox payloads', async () => {
  const { normalizeAuditEntry } = await import('../src/roblox/client.js');
  const normalized = normalizeAuditEntry(
    auditEntry({
      actionType: 'ChangeRank',
      actorId: 10,
      actorName: 'CompromisedMod',
      targetId: 42,
      targetName: 'Alt',
      oldRole: 'Guest',
      newRole: 'Admin',
    }),
  );
  assert.equal(normalized.actionType, 'ChangeRank');
  assert.equal(normalized.actorId, 10);
  assert.equal(normalized.actorName, 'CompromisedMod');
  assert.equal(normalized.targetId, 42);
  assert.equal(normalized.targetName, 'Alt');
  assert.equal(normalized.oldRoleName, 'Guest');
  assert.equal(normalized.newRoleName, 'Admin');
  assert.match(normalized.description, /Guest → Admin/);
});

test('monitor polls, detects and alerts on a raid', async () => {
  const { store } = makeStore();
  const group = store.getGroup(555);
  store.upsertGroup({ id: 555, policy: { mode: 'alert', massRankThreshold: 2, protectedRank: 200 } });

  mockRoblox.state.auditEntries = [
    auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'CompromisedMod', targetId: 42, targetName: 'Alt1', oldRole: 'Guest', newRole: 'Admin' }),
    auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'CompromisedMod', targetId: 43, targetName: 'Alt2', oldRole: 'Guest', newRole: 'Admin', minutesAgo: 1 }),
    auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'CompromisedMod', targetId: 44, targetName: 'Alt3', oldRole: 'Guest', newRole: 'Admin', minutesAgo: 2 }),
  ];

  const monitor = new Monitor({ store });
  await monitor.pollGroup(store.getGroup(555));

  const { rows } = store.listActions(555, { limit: 50 });
  assert.equal(rows.length, 3, 'all three audit entries stored');
  assert.ok(rows.every((r) => r.flagged === 1), 'all raid actions flagged');

  const alerts = store.listAlerts({ groupId: 555, limit: 50 });
  assert.ok(alerts.some((a) => a.kind === 'mass-rank'), 'mass-rank alert raised');
  assert.ok(alerts.some((a) => a.severity === 'critical'), 'critical severity present');
  monitor.stop();
});

test('role refresh failures report the real cause and halt polling until roles are available', async () => {
  const { store } = makeStore();
  const monitor = new Monitor({ store });
  mockRoblox.state.auditEntries = [auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'Actor', targetId: 42, targetName: 'Member', oldRole: 'Member', newRole: 'Admin' })];
  store.replaceRoles(555, mock.ROLES);
  mockRoblox.state.roleReadStatus = 401;
  try {
    await monitor.tick();
    assert.match(store.getGroup(555).lastError, /Role refresh failed: Invalid API Key \(HTTP 401\)/);
    assert.equal(store.listActions(555).total, 0, 'neither stale roles nor audit entries are processed');
    assert.equal(store.listRoles(555).length, mock.ROLES.length, 'cached roles remain intact');
    assert.equal(mockRoblox.state.roleWriteAttempts, 0);
    mockRoblox.state.roleReadStatus = 0;
    monitor.resetGroupConnection(555);
    mockRoblox.state.emptyRoles = true;
    await monitor.tick();
    assert.match(store.getGroup(555).lastError, /Roblox returned no roles/);
    assert.equal(store.listActions(555).total, 0);
    mockRoblox.state.emptyRoles = false;
    monitor.resetGroupConnection(555);
    await monitor.tick();
    assert.equal(store.getGroup(555).lastError, null);
    assert.equal(store.listActions(555).total, 1, 'polling resumes when role refresh succeeds');
  } finally {
    mockRoblox.state.roleReadStatus = 0;
    mockRoblox.state.emptyRoles = false;
    monitor.stop();
    store.close();
  }
});

test('invalid key with an audit cookie falls back to reads without automatic reverts', async () => {
  const { store } = makeStore();
  store.upsertGroup({ id: 555, cookie: 'test-cookie', policy: { mode: 'revert', dryRun: false, protectedRank: 200 } });
  store.replaceRoles(555, [...mock.ROLES, { id: 9999, name: 'Previously cached private role', rank: 100 }]);
  const monitor = new Monitor({ store });
  mockRoblox.state.auditEntries = [auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'Actor', targetId: 42, targetName: 'Member', oldRole: 'Member', newRole: 'Admin' })];
  mockRoblox.state.roleReadStatus = 401;
  mockRoblox.state.auditKeyStatus = 401;
  mockRoblox.state.auditCalls = [];
  mockRoblox.state.rankCalls = [];
  try {
    await monitor.tick();
    assert.ok(mockRoblox.state.auditCalls.length > 0);
    assert.ok(mockRoblox.state.auditCalls.every((call) => !call.cloudAudit && call.cookie && !call.apiKey), 'fallback audit pages use only the cookie');
    assert.equal(store.listActions(555).total, 1);
    assert.match(store.getGroup(555).lastError, /auto-reverts paused/);
    assert.equal(store.getGroup(555).policy.mode, 'revert', 'saved policy is not silently changed');
    assert.ok(store.listRoles(555).some((r) => r.role_id === 9999), 'private role cache is not replaced by public data');
    assert.equal(mockRoblox.state.rankCalls.length, 0, 'no automatic rank write');
    assert.equal(store.listReverts({ groupId: 555 }).length, 0);
    mockRoblox.state.emptyRoles = true;
    await monitor.tick();
    assert.match(store.getGroup(555).lastError, /Roblox returned no roles/);
    assert.equal(mockRoblox.state.rankCalls.length, 0);
    mockRoblox.state.emptyRoles = false;
    monitor.resetGroupConnection(555);
    mockRoblox.state.roleReadStatus = 403;
    await monitor.tick();
    assert.match(store.getGroup(555).lastError, /auto-reverts paused/);
    mockRoblox.state.auditCookieStatus = 401;
    monitor.resetGroupConnection(555);
    await monitor.tick();
    assert.match(store.getGroup(555).lastError, /Invalid cookie/);
    assert.equal(mockRoblox.state.rankCalls.length, 0);
  } finally {
    mockRoblox.state.auditCookieStatus = 0;
    mockRoblox.state.auditKeyStatus = 0;
    mockRoblox.state.roleReadStatus = 0;
    mockRoblox.state.emptyRoles = false;
    monitor.stop(); store.close();
  }
});

test('polling is idempotent (no duplicate rows)', async () => {
  const { store } = makeStore();
  mockRoblox.state.auditEntries = [
    auditEntry({ actionType: 'ChangeRank', actorId: 2, actorName: 'Staff', targetId: 42, targetName: 'Alt1', oldRole: 'Member', newRole: 'Staff' }),
  ];
  const monitor = new Monitor({ store });
  await monitor.pollGroup(store.getGroup(555));
  await monitor.pollGroup(store.getGroup(555));
  const { rows } = store.listActions(555, { limit: 50 });
  assert.equal(rows.length, 1);
  monitor.stop();
});

test('auto-revert mode restores the previous rank', async () => {
  mockRoblox.state.members.set(42, { userId: 42, roleId: 4 });
  const { store } = makeStore();
  store.upsertGroup({
    id: 555,
    policy: { mode: 'revert', massRankThreshold: 99, rankJumpThreshold: 2, protectedRank: 200, autoRevertRanks: true },
  });
  mockRoblox.state.rankCalls = [];
  mockRoblox.state.auditEntries = [
    auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'CompromisedMod', targetId: 42, targetName: 'Alt1', oldRole: 'Guest', newRole: 'Admin' }),
  ];

  const monitor = new Monitor({ store });
  await monitor.pollGroup(store.getGroup(555));

  assert.ok(mockRoblox.state.rankCalls.length >= 1, 'a rank write was issued');
  const revertCall = mockRoblox.state.rankCalls.at(-1);
  assert.equal(revertCall.userId, 42);
  assert.equal(revertCall.roleId, 1, 'restored to Guest (role 1)');

  const reverts = store.listReverts({ groupId: 555 });
  assert.ok(reverts.some((r) => r.status === 'success' && r.automated === 1));
  const action = store.listActions(555, { limit: 1 }).rows[0];
  assert.equal(action.revert_status, 'reverted');
  monitor.stop();
});

test('dry run never writes to Roblox', async () => {
  const { store } = makeStore();
  store.upsertGroup({ id: 555, policy: { mode: 'revert', dryRun: true, rankJumpThreshold: 2, massRankThreshold: 99 } });
  mockRoblox.state.rankCalls = [];
  mockRoblox.state.auditEntries = [
    auditEntry({ actionType: 'ChangeRank', actorId: 10, actorName: 'CompromisedMod', targetId: 42, targetName: 'Alt1', oldRole: 'Guest', newRole: 'Admin' }),
  ];
  const monitor = new Monitor({ store });
  await monitor.pollGroup(store.getGroup(555));
  assert.equal(mockRoblox.state.rankCalls.length, 0, 'dry run must not call the rank endpoint');
  const reverts = store.listReverts({ groupId: 555 });
  assert.ok(reverts.some((r) => r.status === 'dry-run'));
  monitor.stop();
});

test('revertEngine restores a kicked member into the recovery queue', async () => {
  const { store, group: g } = makeStore();
  store.upsertGroup({ id: 555, policy: { mode: 'revert' } });
  const group = store.getGroup(555);
  group.roles = store.listRoles(555).map((r) => ({ ...r, id: r.role_id }));
  store.insertAction(555, {
    actionType: 'RemoveMember',
    actorId: 10,
    actorName: 'CompromisedMod',
    targetId: 1,
    targetName: 'Victim',
    oldRoleId: 2,
    oldRoleName: 'Member',
    createdAt: new Date().toISOString(),
  });
  const action = store.listActions(555, { limit: 1 }).rows[0];

  const engine = new RevertEngine({ store, logger: console });
  const result = await engine.restoreMember({ group, action, automated: false });
  // Mock accepts the join request, so this should succeed.
  assert.ok(['success', 'queued'].includes(result.status));
  const recovery = store.listRecovery(555, 'pending');
  // Either restored (no longer pending) or queued for manual handling.
  assert.ok(recovery.length <= 1);
});

test('rank via GroupApi uses Open Cloud membership id', async () => {
  const { store } = makeStore();
  const group = store.getGroup(555);
  group.roles = store.listRoles(555).map((r) => ({ ...r, id: r.role_id }));
  mockRoblox.state.rankCalls = [];
  const api = new GroupApi(group);
  const membership = await api.findMembership(1);
  assert.ok(membership, 'membership found');
  await api.setRank(1, { id: 3 }, { membership });
  assert.deepEqual(mockRoblox.state.rankCalls.at(-1), { userId: 1, roleId: 3 });
});

test('no credentials means the monitor skips polling', async () => {
  const store = new Store(':memory:');
  store.upsertGroup({ id: 555, name: 'No creds', policy: DEFAULT_POLICY });
  const monitor = new Monitor({ store });
  await monitor.pollGroup(store.getGroup(555));
  assert.equal(store.listActions(555, { limit: 5 }).rows.length, 0);
  monitor.stop();
});
