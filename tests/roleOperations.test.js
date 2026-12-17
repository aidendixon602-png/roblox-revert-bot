import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockRoblox, ROLES } from './mock-roblox.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'role-ops-'));
const mock = createMockRoblox({ groupId: 555 });
const base = await mock.listen();
process.env.ROBLOX_GROUPS_BASE = base;
process.env.ROBLOX_APIS_BASE = base;
process.env.ROBLOX_USERS_BASE = base;
process.env.DATA_DIR = tmp;
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'test-pass-123';
process.env.POLL_INTERVAL_SECONDS = '3600';
process.env.DEMO = '1';
const { startServer } = await import('../src/server.js');
const { GroupApi } = await import('../src/roblox/client.js');
let ctx, origin, cookie, token;
const root = '/api/groups/555/role-operations';
const botRoot = '/api/bot/groups/555/role-operations';

test.before(async () => {
  ctx = await startServer({ port: 0, host: '127.0.0.1', dbFile: path.join(tmp, 'app.db') });
  ctx.store.upsertGroup({ id: 555, apiKey: 'key', cookie: 'cookie', policy: { mode: 'alert', watchTargetIds: [] } });
  ctx.store.replaceRoles(555, ROLES);
  origin = `http://127.0.0.1:${ctx.port}`;
  const res = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  token = (await (await request('/api/settings')).json()).apiToken;
});
test.after(async () => {
  ctx.monitor.stop(); ctx.joinGate.stop();
  await new Promise((resolve) => ctx.server.close(resolve));
  ctx.store.close(); await mock.close(); fs.rmSync(tmp, { recursive: true, force: true });
});
test.beforeEach(() => {
  mock.state.members.set(1, { userId: 1, roleId: 2, roles: [2, 4] });
  mock.state.members.set(2, { userId: 2, roleId: 3, roles: [2, 3, 4] });
  mock.state.opaqueMembershipIds = true;
  mock.state.roleWriteStatus = null;
  mock.state.roleWriteAttempts = 0;
  mock.state.assignCalls = []; mock.state.unassignCalls = []; mock.state.rankCalls = [];
  ctx.store.upsertGroup({ id: 555, policy: { mode: 'alert', watchTargetIds: [] } });
});
function request(url, { body, auth = cookie, bearer, method = body ? 'POST' : 'GET', originHeader } = {}) {
  return fetch(`${origin}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: auth } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(originHeader ? { Origin: originHeader } : {}) }, body: body ? JSON.stringify(body) : undefined });
}
const preview = (url = root, body = { users: [1], roleId: 3, operation: 'add' }, opts = {}) => request(`${url}/preview`, { ...opts, body });
const execute = (url, id, opts = {}) => request(`${url}/execute`, { ...opts, body: { previewId: id, confirmation: 'APPLY' } });

test('preview makes no writes and confirmed add preserves other roles', async () => {
  const res = await preview(root, { users: [1, 999], roleId: 3, operation: 'add' });
  assert.equal(res.status, 200);
  const plan = await res.json();
  assert.equal(plan.entries[0].ready, true);
  assert.equal(plan.entries[1].ready, false);
  assert.equal(mock.state.roleWriteAttempts, 0);
  assert.equal((await request(`${root}/execute`, { body: { previewId: plan.previewId, confirmation: 'yes' } })).status, 400);
  const result = await (await execute(root, plan.previewId)).json();
  assert.deepEqual(result.results.map((r) => r.status), ['success']);
  assert.deepEqual(mock.state.members.get(1).roles, [2, 4, 3]);
  assert.equal(mock.state.assignCalls.length, 1);
  assert.equal((await execute(root, plan.previewId)).status, 400);
  assert.equal(ctx.store.listReverts({ groupId: 555 })[0].kind, 'role-add');
});

test('removing one role preserves the rest', async () => {
  const plan = await (await preview(root, { users: [2], roleId: 3, operation: 'remove' })).json();
  const result = await (await execute(root, plan.previewId)).json();
  assert.equal(result.results[0].status, 'success');
  assert.deepEqual(mock.state.members.get(2).roles, [2, 4]);
  assert.equal(mock.state.unassignCalls[0].body.role, 'groups/555/roles/3');
});

test('validation rejects unsupported operations, oversized lists, and reserved roles', async () => {
  for (const body of [
    { users: [1], roleId: 3, operation: 'replace' },
    { users: Array(26).fill(1), roleId: 3, operation: 'add' },
    { users: [1], roleId: 6, operation: 'add' },
    { users: [], roleId: 3, operation: 'add' },
  ]) assert.equal((await preview(root, body)).status, 400);
  assert.equal(mock.state.roleWriteAttempts, 0);
});

test('watch list and duplicates are skipped and protection is rechecked on execution', async () => {
  ctx.store.upsertGroup({ id: 555, policy: { watchTargetIds: [2] } });
  const plan = await (await preview(root, { users: [1, 1, 2], roleId: 3, operation: 'add' })).json();
  assert.deepEqual(plan.entries.map((e) => e.ready), [true, false, false]);
  ctx.store.upsertGroup({ id: 555, policy: { watchTargetIds: [1, 2] } });
  const result = await (await execute(root, plan.previewId)).json();
  assert.equal(result.results[0].status, 'failed');
  assert.equal(mock.state.roleWriteAttempts, 0);
});

test('changed group credentials invalidate an existing preview', async () => {
  const plan = await (await preview()).json();
  ctx.store.upsertGroup({ id: 555, apiKey: 'replacement-key' });
  const result = await execute(root, plan.previewId);
  assert.equal(result.status, 409);
  assert.equal(mock.state.roleWriteAttempts, 0);
  ctx.store.upsertGroup({ id: 555, apiKey: 'key' });
});

test('an ambiguous upstream failure is not retried and is reported as unknown', async () => {
  const plan = await (await preview()).json();
  mock.state.roleWriteStatus = 503;
  const result = await (await execute(root, plan.previewId)).json();
  assert.equal(result.results[0].status, 'unknown');
  assert.match(result.results[0].message, /verify/i);
  assert.equal(mock.state.roleWriteAttempts, 1);
});

test('session and bot preview tokens cannot be exchanged; authentication and CSRF are enforced', async () => {
  assert.equal((await preview(root, undefined, { auth: null })).status, 401);
  assert.equal((await preview(root, undefined, { originHeader: 'https://evil.example' })).status, 403);
  assert.equal((await preview(botRoot, undefined, { auth: null, bearer: 'bad' })).status, 401);
  const sessionPlan = await (await preview()).json();
  assert.equal((await execute(botRoot, sessionPlan.previewId, { auth: null, bearer: token })).status, 400);
  const botPlan = await (await preview(botRoot, undefined, { auth: null, bearer: token })).json();
  assert.equal((await execute(root, botPlan.previewId)).status, 400);
  assert.equal((await execute(botRoot, botPlan.previewId, { auth: null, bearer: token })).status, 200);
});

test('bot role and audit APIs return curated data and enforce auth', async () => {
  ctx.store.insertAction(555, { actionType: 'ChangeRank', actorId: 10, targetId: 1, createdAt: new Date().toISOString(), raw: { secret: 'never expose' } });
  assert.equal((await request('/api/bot/groups/555/roles', { auth: null })).status, 401);
  const roles = await (await request('/api/bot/groups/555/roles', { auth: null, bearer: token })).json();
  assert.ok(roles.some((r) => r.id === 3));
  const audit = await (await request('/api/bot/groups/555/audit?actorId=10&limit=1', { auth: null, bearer: token })).json();
  assert.equal(audit.actions.length, 1);
  assert.equal('raw' in audit.actions[0], false);
});

test('member role API distinguishes full role arrays from highest-role-only responses', async () => {
  const path = '/api/bot/groups/555/members/1/roles';
  assert.equal((await request(path, { auth: null })).status, 401);
  let data = await (await request(path, { auth: null, bearer: token })).json();
  assert.equal(data.rolesListReturned, true);
  assert.deepEqual(data.roles.map((r) => r.id), [2, 4]);
  assert.equal(data.highestRole.id, 2);
  mock.state.omitMembershipRoles = true;
  data = await (await request(path, { auth: null, bearer: token })).json();
  assert.equal(data.rolesListReturned, false);
  assert.deepEqual(data.roles, []);
  mock.state.omitMembershipRoles = false;
});

test('legacy ranking uses opaque membership IDs and refuses to guess missing IDs', async () => {
  const group = ctx.store.getGroup(555);
  const api = new GroupApi(group);
  const membership = await api.findMembership(1);
  assert.equal(membership.path, 'groups/555/memberships/member_1');
  await api.setRank(1, { id: 3 }, { membership });
  assert.deepEqual(mock.state.rankCalls[0], { userId: 1, roleId: 3 });
  await assert.rejects(api.setRank(999, { id: 3 }), /Membership not found/);
  assert.equal(mock.state.rankCalls.length, 1);
});

test('bot rank respects protected users and rotating token invalidates the old token', async () => {
  ctx.store.upsertGroup({ id: 555, policy: { watchTargetIds: [1] } });
  assert.equal((await request('/api/bot/rank', { auth: null, bearer: token, body: { groupId: 555, userId: 1, roleId: 3 } })).status, 403);
  const botPlan = await (await preview(botRoot, { users: [2], roleId: 3, operation: 'add' }, { auth: null, bearer: token })).json();
  const rotation = await request('/api/settings/token/rotate', { body: {} });
  assert.equal(rotation.status, 200);
  const newToken = (await rotation.json()).apiToken;
  assert.notEqual(newToken, token);
  assert.equal((await request('/api/bot/groups', { auth: null, bearer: token })).status, 401);
  assert.equal((await request('/api/bot/groups', { auth: null, bearer: newToken })).status, 200);
  assert.equal((await execute(botRoot, botPlan.previewId, { auth: null, bearer: newToken })).status, 400);
  assert.equal(mock.state.roleWriteAttempts, 0);
});


test('bulk role changes require a different administrator approval', async () => {
  const requestRes = await request('/api/groups/555/approvals', {
    body: { operation: 'add', roleId: 3, users: [1, 2] },
  });
  assert.equal(requestRes.status, 201);
  const requestData = await requestRes.json();
  const approvalId = requestData.approval.id;
  assert.equal(requestData.approval.status, 'pending');
  assert.deepEqual(requestData.approval.payload.users, [1, 2]);

  const selfApproval = await request('/api/approvals/' + approvalId + '/approve', { body: {} });
  assert.equal(selfApproval.status, 403);
  assert.equal(mock.state.assignCalls.length, 0);

  const account = await request('/api/admin/users', {
    body: { username: 'second.admin', password: 'secondary-password-123', role: 'administrator' },
  });
  assert.equal(account.status, 201);

  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'second.admin', password: 'secondary-password-123' }),
  });
  assert.equal(login.status, 200);
  const secondCookie = login.headers.get('set-cookie').split(';')[0];

  const settings = await request('/api/settings', { auth: secondCookie });
  assert.equal(settings.status, 200);
  const settingsData = await settings.json();
  assert.equal(settingsData.apiToken, null);
  const rotateToken = await request('/api/settings/token/rotate', { auth: secondCookie, body: {} });
  assert.equal(rotateToken.status, 403);

  const approved = await request('/api/approvals/' + approvalId + '/approve', {
    auth: secondCookie,
    body: { note: 'Reviewed target list.' },
  });
  assert.equal(approved.status, 200);
  const result = await approved.json();
  assert.equal(result.approval.status, 'completed');
  assert.equal(result.result.results.filter((entry) => entry.status === 'success').length, 2);
  assert.equal(mock.state.assignCalls.length, 2);

  ctx.store.upsertGroup({ id: 555, policy: { requireApprovalForBulkRoles: false } });
  const directPlan = await (await preview(root, { users: [1, 2], roleId: 3, operation: 'add' })).json();
  const directBulk = await execute(root, directPlan.previewId);
  assert.equal(directBulk.status, 403);
});


test('bulk set-rank requires a second administrator approval', async () => {
  if (!ctx.store.getAccountForLogin('second.admin')) {
    const created = await request('/api/admin/users', { body: { username: 'second.admin', password: 'secondary-password-123', role: 'administrator' } });
    assert.equal(created.status, 201);
  }
  mock.state.rankCalls = [];
  const submitted = await request('/api/groups/555/approvals', {
    body: { operation: 'rank', roleId: 3, users: [1, 2] },
  });
  assert.equal(submitted.status, 201);
  const approvalId = (await submitted.json()).approval.id;

  const selfApproval = await request('/api/approvals/' + approvalId + '/approve', { body: {} });
  assert.equal(selfApproval.status, 403);
  assert.equal(mock.state.rankCalls.length, 0);

  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'second.admin', password: 'secondary-password-123' }),
  });
  assert.equal(login.status, 200);
  const secondCookie = login.headers.get('set-cookie').split(';')[0];

  const approved = await request('/api/approvals/' + approvalId + '/approve', {
    auth: secondCookie,
    body: { note: 'Reviewed legacy set-rank replacement behavior.' },
  });
  assert.equal(approved.status, 200);
  const result = await approved.json();
  assert.equal(result.approval.status, 'completed');
  assert.equal(result.result.results.filter((entry) => entry.status === 'success').length, 2);
  assert.equal(mock.state.rankCalls.length, 2);
});

test('bulk kicks require a second administrator approval', async () => {
  if (!ctx.store.getAccountForLogin('second.admin')) {
    const created = await request('/api/admin/users', { body: { username: 'second.admin', password: 'secondary-password-123', role: 'administrator' } });
    assert.equal(created.status, 201);
  }
  const requestRes = await request('/api/groups/555/approvals', {
    body: { operation: 'kick', users: [1, 2] },
  });
  assert.equal(requestRes.status, 201);
  const approvalId = (await requestRes.json()).approval.id;

  const selfApproval = await request('/api/approvals/' + approvalId + '/approve', { body: {} });
  assert.equal(selfApproval.status, 403);
  assert.equal(mock.state.kickCalls.length, 0);

  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'second.admin', password: 'secondary-password-123' }),
  });
  assert.equal(login.status, 200);
  const secondCookie = login.headers.get('set-cookie').split(';')[0];

  const approved = await request('/api/approvals/' + approvalId + '/approve', {
    auth: secondCookie,
    body: { note: 'Kick request reviewed.' },
  });
  assert.equal(approved.status, 200);
  const result = await approved.json();
  assert.equal(result.approval.status, 'completed');
  assert.deepEqual(mock.state.kickCalls.map((entry) => entry.userId).sort(), [1, 2]);
});


test('an approval request can only be claimed once', () => {
  const approval = ctx.store.createApproval({
    groupId: 555,
    operation: 'add',
    payload: { operation: 'add', roleId: 3, users: [1, 2] },
    requesterId: 1001,
    requesterUsername: 'requester',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(ctx.store.claimApproval(approval.id, { approverId: 1002, approverUsername: 'approver-one' }), true);
  assert.equal(ctx.store.claimApproval(approval.id, { approverId: 1003, approverUsername: 'approver-two' }), false);
  assert.equal(ctx.store.getApproval(approval.id).status, 'processing');
  assert.equal(ctx.store.getApproval(approval.id).approver_username, 'approver-one');
});
