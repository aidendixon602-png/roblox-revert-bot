// HTTP API tests against the mock Roblox backend (writes included).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revert-bot-routes-'));
const mock = await import('./mock-roblox.js');
const mockRoblox = mock.createMockRoblox({ groupId: 555 });
const base = await mockRoblox.listen();

process.env.ROBLOX_GROUPS_BASE = base;
process.env.ROBLOX_APIS_BASE = base;
process.env.ROBLOX_USERS_BASE = base;
process.env.ROBLOX_THUMBNAILS_BASE = base;
process.env.DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'route-test-pass';
process.env.ADMIN_USER = 'admin';
process.env.POLL_INTERVAL_SECONDS = '3600';
process.env.DEMO = '1';

const { startServer } = await import('../src/server.js');

let ctx;
let origin;
let cookie;

test.before(async () => {
  ctx = await startServer({ port: 0, host: '127.0.0.1', dbFile: path.join(tmpDir, 'routes.db') });
  origin = `http://127.0.0.1:${ctx.port}`;
  const res = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'route-test-pass' }),
  });
  cookie = res.headers.get('set-cookie').split(';')[0];

  // Seed a group pointing at the mock backend.
  ctx.store.upsertGroup({ id: 555, name: 'Mock Group', apiKey: 'test-key', cookie: 'test-cookie', policy: { mode: 'alert' } });
  ctx.store.replaceRoles(555, mock.ROLES);
});

test.after(async () => {
  ctx.monitor.stop();
  await new Promise((resolve) => ctx.server.close(resolve));
  ctx.store.close();
  await mockRoblox.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function api(pathname, { method = 'GET', body } = {}) {
  return fetch(`${origin}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
}

test('sync pulls roles and members into the cache', async () => {
  const res = await api('/api/groups/555/sync', { method: 'POST', body: { pages: 1 } });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.roles >= 5);
  assert.ok(data.members >= 1);
  assert.ok(data.snapshotId);
  assert.equal(typeof data.snapshotComplete, 'boolean');

  const snapshots = await (await api('/api/groups/555/snapshots')).json();
  assert.ok(snapshots.snapshots.some((snapshot) => snapshot.id === data.snapshotId));

  const members = await (await api('/api/groups/555/members')).json();
  assert.ok(members.total >= 1);
  assert.ok(members.members.every((m) => typeof m.userId === 'number'));
});

test('clearing the invalid key enables public roles, cookie audits and alert-only monitoring', async () => {
  mockRoblox.state.roleReadStatus = 401;
  mockRoblox.state.auditEntries = [{ actor: { user: { userId: 10, username: 'Actor' } }, actionType: 'ChangeRank', description: { TargetId: 2 }, created: new Date().toISOString() }];
  ctx.store.upsertGroup({ id: 555, policy: { mode: 'revert', dryRun: false } });
  try {
    const fallbackSync = await api('/api/groups/555/sync', { method: 'POST', body: {} });
    assert.equal(fallbackSync.status, 200);
    assert.equal((await fallbackSync.json()).readOnlyFallback, true);
    assert.equal(ctx.store.getGroup(555).apiKey, 'test-key', 'fallback never deletes credentials');
    const denied = await fetch(`${origin}/api/groups/555`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' }, body: JSON.stringify({ apiKey: null, policy: { mode: 'alert' } }) });
    assert.equal(denied.status, 403);
    assert.equal(ctx.store.getGroup(555).apiKey, 'test-key');
    let res = await api('/api/groups/555', { method: 'PATCH', body: { apiKey: null, policy: { mode: 'alert' } } });
    assert.equal(res.status, 200);
    assert.equal(ctx.store.getGroup(555).apiKey, null);
    assert.equal(ctx.store.getGroup(555).cookie, 'test-cookie');
    assert.equal(ctx.store.getGroup(555).policy.mode, 'alert');
    res = await api('/api/groups/555/sync', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    const checks = await (await api('/api/groups/555/test', { method: 'POST', body: {} })).json();
    assert.equal(checks.results.find((r) => r.label === 'Roles').ok, true);
    assert.equal(checks.results.find((r) => r.label === 'Audit log').ok, true);
    assert.equal(checks.results.find((r) => r.label === 'Open Cloud key').ok, null);
    mockRoblox.state.auditCalls = [];
    const beforeWrites = mockRoblox.state.rankCalls.length;
    await ctx.monitor.pollGroup(ctx.store.getGroup(555));
    assert.ok(mockRoblox.state.auditCalls.every((r) => !r.cloudAudit && r.cookie && !r.apiKey));
    assert.equal(mockRoblox.state.rankCalls.length, beforeWrites);
    assert.ok(ctx.store.listActions(555).total > 0);
  } finally {
    mockRoblox.state.roleReadStatus = 0;
    mockRoblox.state.auditEntries = [];
    ctx.store.upsertGroup({ id: 555, apiKey: 'test-key', policy: { mode: 'alert', dryRun: false } });
  }
});

test('rank changes a single member through the mock API', async () => {
  mockRoblox.state.rankCalls = [];
  const res = await api('/api/groups/555/rank', {
    method: 'POST',
    body: { users: [{ userId: 1 }], rank: 80 },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.results[0].ok, true);
  assert.equal(data.role.name, 'Staff');
  assert.deepEqual(mockRoblox.state.rankCalls.at(-1), { userId: 1, roleId: 3 });
});

test('bulk set-rank cannot bypass the approval queue', async () => {
  const res = await api('/api/groups/555/rank', {
    method: 'POST',
    body: { users: [{ userId: 2 }, 'not a valid username!!'], rank: 5 },
  });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.match(data.error, /second administrator approval/i);
});

test('rank rejects an unknown role', async () => {
  const res = await api('/api/groups/555/rank', { method: 'POST', body: { users: [{ userId: 1 }], rank: 999 } });
  assert.equal(res.status, 400);
});

test('kick calls the legacy endpoint with the stored cookie', async () => {
  mockRoblox.state.kickCalls = [];
  const res = await api('/api/groups/555/kick', { method: 'POST', body: { users: [2] } });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.results[0].ok, true);
  assert.deepEqual(mockRoblox.state.kickCalls.at(-1), { userId: 2 });
});

test('audit entries can be reverted by id', async () => {
  mockRoblox.state.members.set(42, { userId: 42, roleId: 4 });
  ctx.store.insertAction(555, {
    actionType: 'ChangeRank',
    actorId: 10,
    actorName: 'CompromisedMod',
    targetId: 42,
    targetName: 'Alt',
    oldRoleId: 1,
    oldRoleName: 'Guest',
    newRoleId: 4,
    newRoleName: 'Admin',
    createdAt: new Date().toISOString(),
  });
  const { rows } = ctx.store.listActions(555, { limit: 1 });
  const actionId = rows[0].id;
  mockRoblox.state.rankCalls = [];

  const res = await api(`/api/groups/555/audit/${actionId}/revert`, { method: 'POST', body: {} });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.deepEqual(mockRoblox.state.rankCalls.at(-1), { userId: 42, roleId: 1 });

  const audited = await (await api('/api/groups/555/audit?limit=1')).json();
  assert.equal(audited.actions[0].revert_status, 'reverted');
});

test('panic revert undoes a whole window', async () => {
  mockRoblox.state.members.set(77, { userId: 77, roleId: 4 });
  ctx.store.insertAction(555, {
    actionType: 'ChangeRank',
    actorId: 66,
    actorName: 'RaidLeader',
    targetId: 77,
    targetName: 'Alt2',
    oldRoleId: 2,
    oldRoleName: 'Member',
    newRoleId: 4,
    newRoleName: 'Admin',
    createdAt: new Date().toISOString(),
  });
  mockRoblox.state.rankCalls = [];
  const res = await api('/api/groups/555/panic', { method: 'POST', body: { window: '15m' } });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.reverted >= 1);
  assert.ok(mockRoblox.state.rankCalls.length >= 1);
});

test('audit CSV export returns a download', async () => {
  const res = await api('/api/groups/555/audit/export');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment/);
  const csv = await res.text();
  assert.match(csv.split('\n')[0], /action_type/);
});

test('test endpoint reports credential status', async () => {
  const res = await api('/api/groups/555/test', { method: 'POST', body: {} });
  assert.equal(res.status, 200);
  const data = await res.json();
  const labels = data.results.map((r) => r.label);
  assert.ok(labels.includes('Group info (public)'));
  assert.ok(labels.includes('Audit log'));
  assert.equal(data.canWrite, true);
});

test('unknown group id returns 404', async () => {
  const res = await api('/api/groups/999999/audit');
  assert.equal(res.status, 404);
});

test('reverting a non-existent action returns 404', async () => {
  const res = await api('/api/groups/555/audit/99999/revert', { method: 'POST', body: {} });
  assert.equal(res.status, 404);
});


test('incident center persists detections, notes and status changes', async () => {
  const incident = ctx.store.upsertIncident({
    groupId: 555,
    incidentKey: 'test-incident:9001',
    severity: 'warning',
    title: 'Test suspicious activity',
    detail: 'A mock audit event was flagged.',
    actorId: 9001,
    targetId: 9002,
  });
  assert.ok(incident.id);
  const repeated = ctx.store.upsertIncident({
    groupId: 555,
    incidentKey: 'test-incident:9001',
    severity: 'critical',
    title: 'Test suspicious activity escalated',
    detail: 'A second event was correlated.',
    actorId: 9001,
    targetId: 9002,
  });
  assert.equal(repeated.id, incident.id);
  assert.equal(repeated.severity, 'critical');

  const list = await api('/api/incidents?groupId=555');
  assert.equal(list.status, 200);
  const listed = (await list.json()).incidents.find((row) => row.id === incident.id);
  assert.ok(listed);

  const note = await api('/api/incidents/' + incident.id + '/notes', {
    method: 'POST',
    body: { note: 'Reviewed the audit evidence.' },
  });
  assert.equal(note.status, 201);

  const update = await api('/api/incidents/' + incident.id, {
    method: 'PATCH',
    body: { status: 'investigating', resolution: 'Investigation opened.' },
  });
  assert.equal(update.status, 200);

  const detail = await (await api('/api/incidents/' + incident.id)).json();
  assert.equal(detail.incident.status, 'investigating');
  assert.equal(detail.incident.resolution, 'Investigation opened.');
  assert.ok(detail.events.some((event) => event.event_type === 'note'));
  assert.ok(detail.events.some((event) => event.event_type === 'status_changed'));
});

test('staff activity endpoint reports counts from recorded audit entries', async () => {
  ctx.store.insertAction(555, {
    actionType: 'ChangeRank',
    actorId: 777,
    actorName: 'MockStaff',
    targetId: 888,
    targetName: 'MockTarget',
    createdAt: new Date().toISOString(),
  });
  const res = await api('/api/groups/555/staff-activity?days=30');
  assert.equal(res.status, 200);
  const data = await res.json();
  const row = data.staff.find((actor) => actor.actor_id === 777);
  assert.ok(row);
  assert.ok(row.rank_changes >= 1);
});


test('group snapshots compare added, removed, and visible-role changes', async () => {
  const before = ctx.store.createGroupSnapshot({
    groupId: 555,
    complete: true,
    roles: [{ id: 2, name: 'Member', rank: 10 }, { id: 3, name: 'Officer', rank: 20 }, { id: 4, name: 'Admin', rank: 30 }],
    members: [
      { userId: 101, username: 'Retained', roleId: 2, roleName: 'Member', rank: 10 },
      { userId: 102, username: 'Departed', roleId: 3, roleName: 'Officer', rank: 20 },
    ],
  });
  const after = ctx.store.createGroupSnapshot({
    groupId: 555,
    complete: true,
    roles: [{ id: 2, name: 'Member', rank: 10 }, { id: 3, name: 'Officer', rank: 20 }, { id: 4, name: 'Admin', rank: 30 }],
    members: [
      { userId: 101, username: 'Retained', roleId: 4, roleName: 'Admin', rank: 30 },
      { userId: 103, username: 'NewMember', roleId: 2, roleName: 'Member', rank: 10 },
    ],
  });

  const response = await api('/api/groups/555/snapshots/compare?from=' + before.id + '&to=' + after.id);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.totals, { added: 1, removed: 1, changed: 1, unchanged: 0 });
  assert.equal(result.added[0].userId, 103);
  assert.equal(result.removed[0].userId, 102);
  assert.equal(result.changed[0].userId, 101);
  assert.equal(result.changed[0].after.roleName, 'Admin');
});

test('snapshot comparison detects role metadata changes even when role ID is unchanged', () => {
  const before = ctx.store.createGroupSnapshot({
    groupId: 555,
    complete: true,
    members: [{ userId: 201, username: 'RoleRename', roleId: 2, roleName: 'Member', rank: 10 }],
  });
  const after = ctx.store.createGroupSnapshot({
    groupId: 555,
    complete: true,
    members: [{ userId: 201, username: 'RoleRename', roleId: 2, roleName: 'Senior Member', rank: 15 }],
  });
  const result = ctx.store.compareGroupSnapshots(555, before.id, after.id);
  assert.equal(result.totals.changed, 1);
  assert.equal(result.changed[0].before.roleName, 'Member');
  assert.equal(result.changed[0].after.roleName, 'Senior Member');
});


test('member profile returns visible multi-role assignments and marks omitted roles', async () => {
  const members = await (await api('/api/groups/555/members')).json();
  const userId = members.members[0].userId;
  const full = await api('/api/groups/555/members/' + userId + '/roles');
  assert.equal(full.status, 200);
  const fullData = await full.json();
  assert.equal(fullData.userId, userId);
  assert.equal(fullData.rolesListReturned, true);
  assert.ok(Array.isArray(fullData.roles));

  mockRoblox.state.omitMembershipRoles = true;
  try {
    const omitted = await api('/api/groups/555/members/' + userId + '/roles');
    assert.equal(omitted.status, 200);
    const omittedData = await omitted.json();
    assert.equal(omittedData.rolesListReturned, false);
    assert.ok(Array.isArray(omittedData.roles));
  } finally {
    mockRoblox.state.omitMembershipRoles = false;
  }
});


test('credential test uses cookie fallback only after an authentication rejection', async () => {
  mockRoblox.state.roleReadStatus = 401;
  mockRoblox.state.auditKeyStatus = 401;
  mockRoblox.state.auditCookieStatus = 0;
  try {
    const response = await api('/api/groups/555/test', { method: 'POST', body: {} });
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.results.find((row) => row.label === 'Roles').ok, true);
    assert.equal(data.results.find((row) => row.label === 'Audit log').ok, true);
    assert.ok(mockRoblox.state.auditCalls.some((call) => call.cookie && !call.apiKey));
  } finally {
    mockRoblox.state.roleReadStatus = 0;
    mockRoblox.state.auditKeyStatus = 0;
    mockRoblox.state.auditCookieStatus = 0;
  }
});

test('audit API outages do not silently fall back to a different credential', async () => {
  mockRoblox.state.auditKeyStatus = 503;
  mockRoblox.state.auditCalls = [];
  try {
    const response = await api('/api/groups/555/test', { method: 'POST', body: {} });
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.results.find((row) => row.label === 'Audit log').ok, false);
    assert.ok(mockRoblox.state.auditCalls.length >= 1);
    assert.ok(mockRoblox.state.auditCalls.every((call) => call.apiKey && !call.cookie), 'retry attempts remain on the same credential');
  } finally {
    mockRoblox.state.auditKeyStatus = 0;
  }
});


test('monitor pauses on rejected credentials and never imports a failed audit batch', async () => {
  mockRoblox.state.auditEntries = [{
    actor: { user: { userId: 10, username: 'Actor' } },
    actionType: 'ChangeRank',
    description: { TargetId: 2, TargetName: 'Member' },
    created: new Date().toISOString(),
  }];
  mockRoblox.state.auditKeyStatus = 401;
  mockRoblox.state.auditCookieStatus = 401;
  const before = ctx.store.listActions(555, { limit: 1 }).total;
  try {
    await ctx.monitor.tick();
    const health = ctx.monitor.getConnectionStatus(555);
    assert.equal(health.status, 'reauth_required');
    assert.equal(health.manualActionRequired, true);
    assert.ok(health.retryInSeconds > 14 * 60);
    assert.equal(ctx.store.listActions(555, { limit: 1 }).total, before);
    const calls = mockRoblox.state.auditCalls.length;
    await ctx.monitor.tick();
    assert.equal(mockRoblox.state.auditCalls.length, calls, 'authentication cooldown prevents repeated requests');
    assert.equal(ctx.store.listActions(555, { limit: 1 }).total, before);
  } finally {
    mockRoblox.state.auditKeyStatus = 0;
    mockRoblox.state.auditCookieStatus = 0;
  }
});
