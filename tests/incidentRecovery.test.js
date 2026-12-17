import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockRoblox } from './mock-roblox.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-test-'));
const mock = createMockRoblox({ groupId: 555 });
const base = await mock.listen();
process.env.ROBLOX_GROUPS_BASE = base;
process.env.ROBLOX_APIS_BASE = base;
process.env.ROBLOX_USERS_BASE = base;
process.env.DATA_DIR = tmp;
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'recovery-test';
process.env.POLL_INTERVAL_SECONDS = '3600';
process.env.DEMO = '1';
const { startServer } = await import('../src/server.js');
const { normalizeAuditEntry } = await import('../src/roblox/client.js');
let app, origin, cookie;

test.before(async () => {
  app = await startServer({ port: 0, host: '127.0.0.1', dbFile: path.join(tmp, 'db.sqlite') });
  app.store.upsertGroup({ id: 555, apiKey: 'test-key', policy: { mode: 'off' } });
  origin = `http://127.0.0.1:${app.port}`;
  const response = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'recovery-test' }) });
  cookie = response.headers.get('set-cookie').split(';')[0];
});
test.after(async () => {
  app.monitor.stop(); app.joinGate.stop();
  await new Promise((resolve) => app.server.close(resolve));
  app.store.close();
  await mock.close();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      break;
    } catch (err) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code) || attempt === 9) throw err;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
});
const call = (url, body, auth = cookie) => fetch(`${origin}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: auth } : {}) }, body: JSON.stringify(body) });
const root = '/api/groups/555/incident';
const since = '2026-12-08T00:00:00.000Z';
const until = '2026-12-10T00:00:00.000Z';
function entry(targetId, idx, actorId = 10) {
  return { actor: { user: { userId: actorId, username: 'Actor' } }, actionType: 'UnassignRoleset', description: { TargetId: targetId, TargetName: `User${targetId}`, RoleSetId: 3, RoleSetName: 'Staff' }, created: new Date(Date.parse('2026-12-09T00:00:00Z') - idx * 1000).toISOString() };
}

test('historic pages are read without writes and previews require explicit selections', async () => {
  mock.state.auditEntries = Array.from({ length: 101 }, (_, i) => entry(i === 0 ? 1 : i === 100 ? 2 : 1000 + i, i));
  mock.state.assignCalls = [];
  let res = await call(`${root}/search`, { actorId: 10, since, until }, null);
  assert.equal(res.status, 401);
  res = await call(`${root}/search`, { actorId: 10, since, until });
  assert.equal(res.status, 200);
  const first = await res.json();
  assert.equal(first.entries.length, 100);
  assert.equal(first.fetchedCount, 100);
  assert.equal(first.newlyArchivedCount, 100);
  assert.equal(first.hasNext, true);
  assert.equal(mock.state.assignCalls.length, 0);
  const url = `${root}/${first.token}`;
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: [] })).status, 400);
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: Array.from({length: 26}, (_, i) => i) })).status, 400);
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: [100] })).status, 400);
  const next = await (await call(`${url}/next`, {})).json();
  assert.equal(next.entries.length, 1);
  assert.equal(next.newlyArchivedCount, 1);
  assert.equal(next.entries[0].targetId, 2);
  assert.equal(next.hasNext, false);
  assert.equal(mock.state.assignCalls.length, 0);
});

test('additive recovery is confirmed, single-use, and preserves other roles', async () => {
  mock.state.auditEntries = [entry(1, 0), entry(2, 1)];
  mock.state.members.get(1).roles = [2, 4];
  mock.state.opaqueMembershipIds = true;
  mock.state.assignCalls = [];
  const first = await (await call(`${root}/search`, { actorId: 10, since, until })).json();
  const url = `${root}/${first.token}`;
  let res = await call(`${url}/preview`, { roleId: 3, indexes: [0] });
  const preview = await res.json();
  assert.equal(preview.entries[0].targetId, 1);
  assert.equal(mock.state.assignCalls.length, 0);
  assert.equal((await call(`${url}/execute`, { previewId: preview.previewId, confirmation: 'yes' })).status, 400);
  res = await call(`${url}/execute`, { previewId: preview.previewId, confirmation: 'RESTORE' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).results[0].status, 'success');
  assert.deepEqual(mock.state.members.get(1).roles, [2, 4, 3]);
  assert.deepEqual(mock.state.assignCalls[0], { userId: 1, roleId: 3, body: { role: 'groups/555/roles/3' } });
  assert.equal((await call(`${url}/execute`, { previewId: preview.previewId, confirmation: 'RESTORE' })).status, 400);
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: [0] })).status, 400);
  assert.equal(app.store.listReverts({groupId: 555})[0].kind, 'incident-role-assignment');
});

test('unresolvable members and protected targets are never written', async () => {
  mock.state.auditEntries = [entry(999, 0), entry(2, 1)];
  app.store.upsertGroup({ id: 555, policy: { mode: 'off', watchTargetIds: [2] } });
  const first = await (await call(`${root}/search`, { actorId: 10, since, until })).json();
  const url = `${root}/${first.token}`;
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: [1] })).status, 400);
  const preview = await (await call(`${url}/preview`, { roleId: 3, indexes: [0] })).json();
  mock.state.assignCalls = [];
  const result = await (await call(`${url}/execute`, { previewId: preview.previewId, confirmation: 'RESTORE' })).json();
  assert.equal(result.results[0].status, 'failed');
  assert.equal(mock.state.assignCalls.length, 0);
});

test('legacy role set audit keys are parsed', () => {
  const e = normalizeAuditEntry({ actor: { user: {userId: 10} }, actionType: 'ChangeRank', description: { TargetId: 1, OldRoleSetId: 3, OldRoleSetName: 'Staff', NewRoleSetId: 2, NewRoleSetName: 'Member' }, created: since });
  assert.equal(e.oldRoleId, 3); assert.equal(e.oldRoleName, 'Staff'); assert.equal(e.newRoleId, 2);
});

test('fetched pages are durably archived without becoming live monitor actions', async () => {
  mock.state.auditEntries = Array.from({ length: 101 }, (_, i) => entry(2000 + i, i));
  const liveCount = app.store.listActions(555, { limit: 1 }).total;
  const start = await (await call(`${root}/search`, { actorId: 10, since, until })).json();
  await call(`${root}/${start.token}/next`, {});
  const get = (url, auth = cookie) => fetch(`${origin}${url}`, { headers: auth ? { Cookie: auth } : {} });
  assert.equal((await get(`${root}/archive`, null)).status, 401);
  const first = await (await get(`${root}/archive?limit=50&offset=0`)).json();
  assert.ok(first.total >= 101);
  assert.equal(first.rows.length, 50);
  assert.equal(first.rows[0].actor_id, 10);
  assert.ok(first.rows[0].details);
  const total = first.total;
  const repeated = await (await call(`${root}/search`, { actorId: 10, since, until })).json();
  assert.equal(repeated.newlyArchivedCount, 0, 're-fetching the same page reports zero new archive records');
  assert.equal(repeated.fetchedCount, 100, 'the API can still return the same newest page for a new search');
  assert.equal((await (await get(`${root}/archive?limit=1`)).json()).total, total, 're-fetching does not duplicate entries');
  assert.equal(app.store.listActions(555, { limit: 1 }).total, liveCount, 'historical reads never enter live actions');
  const { Store } = await import('../src/db.js');
  const reopened = new Store(path.join(tmp, 'db.sqlite'));
  assert.equal(reopened.listIncidentArchive(555, { limit: 1 }).total, total, 'archive survives opening the database again');
  reopened.close();
});

test('drafts and recovery results persist per group and require authentication', async () => {
  const draftUrl = `${origin}${root}/draft`;
  const draft = { actorId: '2526943430', since, until, roleId: '3' };
  let res = await fetch(draftUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) });
  assert.equal(res.status, 401);
  res = await fetch(draftUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' }, body: JSON.stringify(draft) });
  assert.equal(res.status, 403);
  res = await fetch(draftUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(draft) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), draft);
  const reopened = new (await import('../src/db.js')).Store(path.join(tmp, 'db.sqlite'));
  assert.deepEqual(JSON.parse(reopened.getSetting('incident.draft.555')), draft);
  reopened.close();
  assert.deepEqual(await (await fetch(draftUrl, { headers: { Cookie: cookie } })).json(), draft);
  res = await fetch(draftUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ ...draft, since: 'not a date' }) });
  assert.equal(res.status, 400);
  assert.deepEqual(await (await fetch(draftUrl, { headers: { Cookie: cookie } })).json(), draft, 'invalid saves do not overwrite the draft');
  const history = await (await fetch(`${origin}${root}/history`, { headers: { Cookie: cookie } })).json();
  assert.ok(history.rows.some((row) => row.kind === 'incident-role-assignment' && row.status === 'success'));
  assert.ok(history.rows.every((row) => row.group_id === 555 && row.kind === 'incident-role-assignment'));
});

test('deleting a group removes its recovery archive and draft only', () => {
  app.store.upsertGroup({ id: 777, name: 'Temporary' });
  app.store.setSetting('incident.draft.777', JSON.stringify({ actorId: '10' }));
  app.store.archiveIncidentActions(777, [normalizeAuditEntry(entry(1, 1))]);
  assert.equal(app.store.listIncidentArchive(777).total, 1);
  app.store.deleteGroup(777);
  assert.equal(app.store.getSetting('incident.draft.777'), null);
  assert.equal(app.store.listIncidentArchive(777).total, 0);
  assert.ok(app.store.listIncidentArchive(555).total > 0);
});

test('cookie-only history search pages and archives matches but cannot preview or execute role changes', async () => {
  mock.state.auditEntries = Array.from({ length: 101 }, (_, i) => entry(i + 1, i));
  const writeCount = mock.state.roleWriteAttempts;
  app.store.upsertGroup({ id: 555, apiKey: null, cookie: 'test-cookie' });
  mock.state.auditCalls = [];
  mock.state.publicRoleRequests = [];
  try {
    let res = await call(`${root}/search`, { actorId: 10, since, until });
    assert.equal(res.status, 200);
    const page = await res.json();
    assert.equal(page.canRestoreRoles, false);
    assert.equal(page.entries.length, 100);
    assert.equal(page.hasNext, true);
    assert.equal(mock.state.publicRoleRequests.at(-1).cookie, false, 'public roles do not receive the cookie');
    assert.equal(mock.state.publicRoleRequests.at(-1).apiKey, false);
    assert.ok(mock.state.auditCalls.every((r) => !r.cloudAudit && r.cookie && !r.apiKey));
    assert.equal((await call(`${root}/${page.token}/next`, {})).status, 200);
    assert.ok(app.store.listIncidentArchive(555).total >= 101);
    res = await call(`${root}/${page.token}/preview`, { roleId: 3, indexes: [0] });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Open Cloud API key/);
    assert.equal(mock.state.roleWriteAttempts, writeCount);
    mock.state.auditCookieStatus = 401;
    res = await call(`${root}/search`, { actorId: 10, since, until });
    assert.notEqual(res.status, 200, 'bad cookie must not be reported as a successful search');
    mock.state.auditCookieStatus = 0;
    app.store.upsertGroup({ id: 555, cookie: null });
    res = await call(`${root}/search`, { actorId: 10, since, until });
    assert.equal(res.status, 400);
  } finally {
    mock.state.auditCookieStatus = 0;
    app.store.upsertGroup({ id: 555, apiKey: 'test-key', cookie: null });
  }
});

test('rejected key with a cookie can search history, but the search cannot execute roles', async () => {
  mock.state.auditEntries = [entry(1, 0)];
  mock.state.roleReadStatus = 401;
  mock.state.auditKeyStatus = 401;
  mock.state.auditCalls = [];
  app.store.upsertGroup({ id: 555, apiKey: 'invalid-key', cookie: 'test-cookie' });
  const writes = mock.state.roleWriteAttempts;
  try {
    const res = await call(`${root}/search`, { actorId: 10, since, until });
    assert.equal(res.status, 200);
    const page = await res.json();
    assert.equal(page.entries[0].targetId, 1);
    assert.equal(page.canRestoreRoles, false);
    assert.ok(mock.state.auditCalls.every((r) => !r.cloudAudit && r.cookie && !r.apiKey));
    const preview = await call(`${root}/${page.token}/preview`, { roleId: 3, indexes: [0] });
    assert.equal(preview.status, 400);
    assert.equal(mock.state.roleWriteAttempts, writes);
    mock.state.roleReadStatus = 0;
    app.store.upsertGroup({ id: 555, apiKey: 'test-key' });
    assert.equal((await call(`${root}/${page.token}/preview`, { roleId: 3, indexes: [0] })).status, 400, 'a read-only session cannot be upgraded without re-searching');
  } finally {
    mock.state.roleReadStatus = 0;
    mock.state.auditKeyStatus = 0;
    app.store.upsertGroup({ id: 555, apiKey: 'test-key', cookie: null });
  }
});

test('removing the key invalidates an already prepared role preview', async () => {
  mock.state.auditEntries = [entry(1, 0)];
  const first = await (await call(`${root}/search`, { actorId: 10, since, until })).json();
  const preview = await (await call(`${root}/${first.token}/preview`, { roleId: 3, indexes: [0] })).json();
  const writes = mock.state.roleWriteAttempts;
  app.store.upsertGroup({ id: 555, apiKey: null, cookie: 'test-cookie' });
  try {
    const res = await call(`${root}/${first.token}/execute`, { previewId: preview.previewId, confirmation: 'RESTORE' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /no change was made/);
    assert.equal(mock.state.roleWriteAttempts, writes);
  } finally { app.store.upsertGroup({ id: 555, apiKey: 'test-key', cookie: null }); }
});

test('saved recovery data survives an application restart while previews expire', async () => {
  mock.state.auditEntries = [entry(1, 0)];
  const before = await (await call(`${root}/search`, { actorId: 10, since, until })).json();
  const oldToken = before.token;
  const archived = app.store.listIncidentArchive(555).total;
  app.store.upsertGroup({ id: 555, enabled: false });
  const interval = await call('/api/settings/poll-interval', { seconds: 42 });
  assert.equal(interval.status, 200);
  assert.equal(app.store.getSetting('monitor.poll_interval_seconds'), '42');
  app.monitor.stop(); app.joinGate.stop();
  await new Promise((resolve) => app.server.close(resolve));
  app.store.close();
  app = await startServer({ port: 0, host: '127.0.0.1', dbFile: path.join(tmp, 'db.sqlite') });
  origin = `http://127.0.0.1:${app.port}`;
  assert.equal(app.monitor.pollIntervalMs, 42000, 'dashboard poll interval survives restart');
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'recovery-test' }) });
  cookie = login.headers.get('set-cookie').split(';')[0];
  const saved = await (await fetch(`${origin}${root}/draft`, { headers: { Cookie: cookie } })).json();
  assert.equal(saved.actorId, '2526943430');
  assert.equal((await (await fetch(`${origin}${root}/archive?limit=1`, { headers: { Cookie: cookie } })).json()).total, archived);
  const history = await (await fetch(`${origin}${root}/history`, { headers: { Cookie: cookie } })).json();
  assert.ok(history.rows.some((r) => r.status === 'success'));
  assert.equal((await call(`${root}/${oldToken}/preview`, { roleId: 3, indexes: [0] })).status, 404);
});
