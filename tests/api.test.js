import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Environment must be set before config.js is evaluated, so import dynamically.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revert-bot-test-'));
process.env.ADMIN_PASSWORD = 'test-password-123';
process.env.ADMIN_USER = 'tester';
process.env.POLL_INTERVAL_SECONDS = '3600';
process.env.DATA_DIR = tmpDir;
const { startServer } = await import('../src/server.js');

let ctx;
let base;

test.before(async () => {
  ctx = await startServer({ port: 0, host: '127.0.0.1', dbFile: path.join(tmpDir, 'test.db') });
  base = `http://127.0.0.1:${ctx.port}`;
});

test.after(async () => {
  ctx.monitor.stop();
  await new Promise((resolve) => ctx.server.close(resolve));
  ctx.store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function call(pathname, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { res, data };
}

async function loginCookie() {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'test-password-123' }),
  });
  assert.equal(res.status, 200);
  const raw = res.headers.get('set-cookie');
  return raw.split(';')[0];
}

test('health endpoint is public', async () => {
  const { res, data } = await call('/api/health');
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
});

test('unauthenticated API access is rejected', async () => {
  const { res } = await call('/api/overview');
  assert.equal(res.status, 401);
});

test('login rejects bad credentials', async () => {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'wrong' }),
  });
  assert.equal(res.status, 401);
});

test('authenticated overview works after login', async () => {
  const cookie = await loginCookie();
  const { res, data } = await call('/api/overview', { cookie });
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(data.groups));
});

test('group lifecycle: create, patch policy, list, delete', async () => {
  const cookie = await loginCookie();
  const created = await call('/api/groups', {
    method: 'POST',
    body: { groupId: 12345, name: 'Offline Test Group' },
    cookie,
  });
  assert.equal(created.res.status, 201);
  assert.equal(created.data.id, 12345);

  const patched = await call('/api/groups/12345', {
    method: 'PATCH',
    body: { policy: { mode: 'revert', massRankThreshold: 4, protectedRank: 210, trustedActorIds: [1, 2] } },
    cookie,
  });
  assert.equal(patched.res.status, 200);
  assert.equal(patched.data.policy.mode, 'revert');
  assert.equal(patched.data.policy.massRankThreshold, 4);
  assert.equal(patched.data.policy.protectedRank, 210);
  assert.deepEqual(patched.data.policy.trustedActorIds, [1, 2]);
  // unspecified keys keep defaults
  assert.equal(patched.data.policy.massKickThreshold, 3);

  const detail = await call('/api/groups/12345', { cookie });
  assert.equal(detail.res.status, 200);
  assert.equal(detail.data.hasApiKey, false);

  const removed = await call('/api/groups/12345', { method: 'DELETE', cookie });
  assert.equal(removed.res.status, 200);

  const list = await call('/api/groups', { cookie });
  assert.equal(list.data.length, 0);
});

test('policy validation rejects nonsense', async () => {
  const cookie = await loginCookie();
  await call('/api/groups', { method: 'POST', body: { groupId: 777 }, cookie });
  const res = await call('/api/groups/777', { method: 'PATCH', body: { policy: { mode: 'bogus' } }, cookie });
  assert.equal(res.res.status, 400);
  await call('/api/groups/777', { method: 'DELETE', cookie });
});

test('bot API requires a bearer token', async () => {
  const { res } = await call('/api/bot/groups');
  assert.equal(res.status, 401);

  const cookie = await loginCookie();
  const settings = await call('/api/settings', { cookie });
  const token = settings.data.apiToken;

  const authed = await fetch(`${base}/api/bot/groups`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(authed.status, 200);
  assert.ok(Array.isArray(await authed.json()));

  const wrong = await fetch(`${base}/api/bot/groups`, { headers: { Authorization: 'Bearer nope' } });
  assert.equal(wrong.status, 401);
});

test('csrf: cross-origin write is blocked', async () => {
  const cookie = await loginCookie();
  const res = await fetch(`${base}/api/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' },
    body: JSON.stringify({ groupId: 555 }),
  });
  assert.equal(res.status, 403);
});

test('unknown API route returns 404 JSON', async () => {
  const { res, data } = await call('/api/nope');
  assert.equal(res.status, 404);
  assert.ok(data.error);
});

test('dashboard HTML is served', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Revert Bot/);
});


test('owner can create accounts and role permissions are enforced server-side', async () => {
  const ownerCookie = await loginCookie();
  const created = await call('/api/admin/users', {
    method: 'POST',
    body: { username: 'audit.viewer', password: 'temporary-password-123', role: 'auditor' },
    cookie: ownerCookie,
  });
  assert.equal(created.res.status, 201);
  assert.equal(created.data.account.role, 'auditor');
  assert.equal(Object.hasOwn(created.data.account, 'password_hash'), false);

  const staffLogin = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'audit.viewer', password: 'temporary-password-123' }),
  });
  assert.equal(staffLogin.status, 200);
  let staffCookie = staffLogin.headers.get('set-cookie').split(';')[0];

  const overview = await call('/api/overview', { cookie: staffCookie });
  assert.equal(overview.res.status, 200);

  const settings = await call('/api/settings', { cookie: staffCookie });
  assert.equal(settings.res.status, 403);

  const diagnosticsForAuditor = await call('/api/diagnostics', { cookie: staffCookie });
  assert.equal(diagnosticsForAuditor.res.status, 403);

  const diagnosticsForOwner = await call('/api/diagnostics', { cookie: ownerCookie });
  assert.equal(diagnosticsForOwner.res.status, 200);
  assert.equal(diagnosticsForOwner.data.database.integrity, 'ok');
  assert.equal(typeof diagnosticsForOwner.data.credentialEncryption.configured, 'boolean');

  const ownerGroup = await call('/api/groups', { method: 'POST', body: { groupId: 54321, name: 'Permission Test Group' }, cookie: ownerCookie });
  assert.equal(ownerGroup.res.status, 201);
  const auditPull = await call('/api/groups/54321/audit/pull', { method: 'POST', body: {}, cookie: staffCookie });
  assert.equal(auditPull.res.status, 403);

  const createGroup = await call('/api/groups', {
    method: 'POST',
    body: { groupId: 54321, name: 'Must Not Be Created' },
    cookie: staffCookie,
  });
  assert.equal(createGroup.res.status, 403);

  const changed = await call('/api/admin/users/' + created.data.account.id, {
    method: 'PATCH',
    body: { role: 'moderator' },
    cookie: ownerCookie,
  });
  assert.equal(changed.res.status, 200);
  assert.equal(changed.data.account.role, 'moderator');

  const accessControl = await call('/api/admin/users', { cookie: staffCookie });
  assert.equal(accessControl.res.status, 403);

  const reset = await call('/api/admin/users/' + created.data.account.id, { method: 'PATCH', body: { password: 'replacement-password-456' }, cookie: ownerCookie });
  assert.equal(reset.res.status, 200);
  const revokedAfterReset = await call('/api/overview', { cookie: staffCookie });
  assert.equal(revokedAfterReset.res.status, 401);

  const newLogin = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'audit.viewer', password: 'replacement-password-456' }) });
  assert.equal(newLogin.status, 200);
  staffCookie = newLogin.headers.get('set-cookie').split(';')[0];

  const disabled = await call('/api/admin/users/' + created.data.account.id, {
    method: 'PATCH',
    body: { active: false },
    cookie: ownerCookie,
  });
  assert.equal(disabled.res.status, 200);
  assert.equal(disabled.data.account.active, false);

  const blocked = await call('/api/overview', { cookie: staffCookie });
  assert.equal(blocked.res.status, 401);

  const events = await call('/api/admin/access-log?limit=20', { cookie: ownerCookie });
  assert.equal(events.res.status, 200);
  assert.ok(events.data.events.some((event) => event.action === 'account.created'));
  assert.ok(events.data.events.some((event) => event.action === 'account.deactivated'));
});


test('Owner can create integrity-checked database backups', async () => {
  const ownerCookie = await loginCookie();
  const deniedLogin = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'test-password-123' }),
  });
  assert.equal(deniedLogin.status, 200);
  const create = await call('/api/backups', {
    method: 'POST',
    body: { retention: 5 },
    cookie: ownerCookie,
  });
  assert.equal(create.res.status, 201);
  assert.equal(create.data.backup.integrity, 'ok');
  assert.ok(create.data.backup.name.endsWith('.db'));
  assert.ok(fs.existsSync(path.join(tmpDir, 'backups', create.data.backup.name)));

  const listed = await call('/api/backups', { cookie: ownerCookie });
  assert.equal(listed.res.status, 200);
  assert.ok(listed.data.backups.some((backup) => backup.name === create.data.backup.name));
});


test('scoped API tokens enforce group and read/write permissions and can be revoked', async () => {
  const ownerCookie = await loginCookie();
  ctx.store.upsertGroup({ id: 67890, name: 'Scoped Token Group' });
  ctx.store.upsertGroup({ id: 67891, name: 'Outside Scope Group' });

  const created = await call('/api/admin/api-tokens', {
    method: 'POST',
    body: { name: 'Read-only integration', groupIds: [67890], scopes: ['read'], expiresInDays: 30 },
    cookie: ownerCookie,
  });
  assert.equal(created.res.status, 201);
  assert.ok(created.data.token.startsWith('rbx_'));
  assert.equal(created.data.apiToken.name, 'Read-only integration');
  assert.equal(Object.hasOwn(created.data.apiToken, 'token_hash'), false);

  const token = created.data.token;
  const list = await fetch(`${base}/api/bot/groups`, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(list.status, 200);
  const groups = await list.json();
  assert.deepEqual(groups.map((group) => group.id), [67890]);

  const allowedRead = await fetch(`${base}/api/bot/groups/67890/roles`, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(allowedRead.status, 200);

  const outsideGroup = await fetch(`${base}/api/bot/groups/67891/roles`, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(outsideGroup.status, 403);

  const writeDenied = await fetch(`${base}/api/bot/groups/67890/role-operations/preview`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'add', roleId: 2, users: [123] }),
  });
  assert.equal(writeDenied.status, 403);

  const listedTokens = await call('/api/admin/api-tokens', { cookie: ownerCookie });
  assert.equal(listedTokens.res.status, 200);
  assert.ok(listedTokens.data.tokens.some((row) => row.id === created.data.apiToken.id));
  assert.equal(Object.hasOwn(listedTokens.data.tokens[0], 'token_hash'), false);

  const revoked = await call('/api/admin/api-tokens/' + created.data.apiToken.id + '/revoke', {
    method: 'POST',
    body: {},
    cookie: ownerCookie,
  });
  assert.equal(revoked.res.status, 200);

  const deniedAfterRevoke = await fetch(`${base}/api/bot/groups`, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(deniedAfterRevoke.status, 401);
});
