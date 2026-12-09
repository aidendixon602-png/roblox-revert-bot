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
  app.store.close(); await mock.close(); fs.rmSync(tmp, { recursive: true, force: true });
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
  assert.equal(first.hasNext, true);
  assert.equal(mock.state.assignCalls.length, 0);
  const url = `${root}/${first.token}`;
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: [] })).status, 400);
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: Array.from({length: 26}, (_, i) => i) })).status, 400);
  assert.equal((await call(`${url}/preview`, { roleId: 3, indexes: [100] })).status, 400);
  const next = await (await call(`${url}/next`, {})).json();
  assert.equal(next.entries.length, 1);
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
