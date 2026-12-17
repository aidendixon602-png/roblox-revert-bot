// REST API for the dashboard + bot integrations.
import { createHash } from 'node:crypto';
import { Router, HttpError, readJsonBody, sendJson, sendText } from './router.js';
import {
  login,
  logout,
  setSessionCookie,
  clearSessionCookie,
  getSession,
  requireAuth,
  requireOwner,
  revokeAccountSessions,
  csrfGuard,
  changePassword,
  ensureApiToken,
  apiTokenMatches,
} from './auth.js';
import { GroupApi, resolveUser, getUserThumbnails, getGroupIcon } from '../roblox/client.js';
import { DEFAULT_POLICY } from '../db.js';
import { RevertEngine } from '../revert.js';
import { maybeNotify } from '../notify.js';
import { toCsv, parseDuration, safeJsonParse, randomToken, hashPassword } from '../util.js';
import { logger } from '../logger.js';
import { joinGateConfigOf } from '../joinGateConfig.js';
import { IncidentRecovery } from '../incidentRecovery.js';
import { RoleOperations } from '../roleOperations.js';

const RANK_ACTIONS = ['ChangeRank', 'RemoveMember', 'BanMember', 'AcceptJoinRequest', 'DeclineJoinRequest', 'JoinGroup', 'LeaveGroup', 'BanMember', 'UnbanMember'];

export function buildRoutes({ store, monitor, joinGate, backupScheduler = null, memberSyncScheduler = null, config }) {
  const r = new Router();
  const reverter = new RevertEngine({ store, logger });
  const incident = new IncidentRecovery(store);
  const roleOperations = new RoleOperations(store);

  const authenticated = async (ctx, next) => {
    ctx.store = store;
    return requireAuth(ctx, next);
  };
  const ownerOnly = async (ctx, next) => {
    ctx.store = store;
    return requireOwner(ctx, next);
  };

  const freshGroup = (id) => {
    const group = store.getGroup(id);
    if (!group) throw new HttpError(404, 'Group not configured');
    group.roles = store.listRoles(group.id).map((row) => ({ ...row, id: row.role_id }));
    return group;
  };

  // ---- health (public, for uptime checks) ----
  r.get('/api/health', async (ctx) => {
    sendJson(ctx.res, 200, {
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      groups: store.listGroups().length,
      lastMonitorRun: monitor.lastRun,
      demo: config.demo,
    });
  });

  // ---- auth ----
  r.post('/api/login', csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const ip = ctx.req.socket.remoteAddress ?? 'unknown';
    const { token, user } = login(store, body.username, body.password, ip);
    setSessionCookie(ctx.res, token);
    sendJson(ctx.res, 200, { ok: true, user });
  });

  r.post('/api/logout', async (ctx) => {
    const session = getSession(ctx.req, store);
    if (session) logout(session.token);
    clearSessionCookie(ctx.res);
    sendJson(ctx.res, 200, { ok: true });
  });

  // ---- scoped bot API token administration ----
  r.get('/api/admin/api-tokens', authenticated, ownerOnly, async (ctx) => {
    sendJson(ctx.res, 200, { tokens: store.listApiTokens() });
  });

  r.post('/api/admin/api-tokens', authenticated, ownerOnly, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const name = String(body.name ?? '').trim();
    if (name.length < 2 || name.length > 48) throw new HttpError(400, 'Token name must be 2–48 characters');
    if (!Array.isArray(body.groupIds) || !body.groupIds.length || body.groupIds.length > 50) {
      throw new HttpError(400, 'Select 1–50 configured groups');
    }
    const groupIds = [...new Set(body.groupIds.map(Number))];
    if (groupIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new HttpError(400, 'Group IDs must be positive integers');
    const knownGroups = new Set(store.listGroups().map((group) => group.id));
    if (groupIds.some((id) => !knownGroups.has(id))) throw new HttpError(400, 'Every allowed group must already be configured');
    if (!Array.isArray(body.scopes) || !body.scopes.length || body.scopes.some((scope) => !['read', 'write'].includes(scope))) {
      throw new HttpError(400, 'Choose read and/or write scopes');
    }
    const scopes = [...new Set(body.scopes)];
    const expiresInDays = Number(body.expiresInDays ?? 90);
    if (!Number.isInteger(expiresInDays) || expiresInDays < 0 || expiresInDays > 365) {
      throw new HttpError(400, 'Expiration must be 0 (never) or 1–365 days');
    }
    const secret = 'rbx_' + randomToken(28);
    const expiresAt = expiresInDays === 0 ? null : new Date(Date.now() + expiresInDays * 86_400_000).toISOString();
    const apiToken = store.createApiToken({
      name,
      token: secret,
      scopes,
      groupIds,
      createdBy: ctx.session.user.id,
      createdByUsername: ctx.session.user.username,
      expiresAt,
    });
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'api_token.created',
      targetId: apiToken.id,
      targetUsername: apiToken.name,
      detail: 'Groups: ' + groupIds.join(', ') + '; scopes: ' + scopes.join(', '),
    });
    // The secret is returned exactly once. Only its hash is retained in SQLite.
    sendJson(ctx.res, 201, { apiToken, token: secret });
  });

  r.post('/api/admin/api-tokens/:id/revoke', authenticated, ownerOnly, csrfGuard, async (ctx) => {
    const id = Number(ctx.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid token ID');
    const existing = store.getApiTokenMetadata(id);
    if (!existing) throw new HttpError(404, 'API token not found');
    if (existing.revoked_at) throw new HttpError(409, 'API token is already revoked');
    const revoked = store.revokeApiToken(id);
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'api_token.revoked',
      targetId: id,
      targetUsername: existing.name,
    });
    sendJson(ctx.res, 200, { apiToken: revoked });
  });

  // ---- dashboard account administration ----
  r.get('/api/admin/users', authenticated, ownerOnly, async (ctx) => {
    sendJson(ctx.res, 200, { users: store.listAccounts() });
  });

  r.post('/api/admin/users', authenticated, ownerOnly, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const username = String(body.username ?? '').trim();
    const password = String(body.password ?? '');
    const role = String(body.role ?? 'auditor');
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) throw new HttpError(400, 'Username must be 3–32 characters using letters, numbers, dots, underscores, or hyphens');
    if (password.length < 12) throw new HttpError(400, 'Temporary password must be at least 12 characters');
    if (!['administrator', 'moderator', 'auditor'].includes(role)) throw new HttpError(400, 'Choose Administrator, Moderator, or Auditor');
    if (store.getAccountForLogin(username)) throw new HttpError(409, 'That username is already in use');
    const account = store.createAccount({ username, passwordHash: hashPassword(password), role, active: true });
    store.recordAccessEvent({ actorId: ctx.session.user.id, actorUsername: ctx.session.user.username, action: 'account.created', targetId: account.id, targetUsername: account.username, detail: 'Role: ' + role });
    sendJson(ctx.res, 201, { account });
  });

  r.patch('/api/admin/users/:id', authenticated, ownerOnly, csrfGuard, async (ctx) => {
    const id = Number(ctx.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid account ID');
    const current = store.getAccountForAuth(id);
    if (!current) throw new HttpError(404, 'Account not found');
    if (current.role === 'owner') throw new HttpError(400, 'The Owner account must be managed through its own profile and password settings');
    const body = await readJsonBody(ctx.req);
    const patch = {};
    if (body.role !== undefined) {
      if (!['administrator', 'moderator', 'auditor'].includes(body.role)) throw new HttpError(400, 'Invalid account role');
      patch.role = body.role;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') throw new HttpError(400, 'active must be true or false');
      patch.active = body.active;
    }
    if (body.username !== undefined) {
      const username = String(body.username).trim();
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) throw new HttpError(400, 'Invalid username');
      const duplicate = store.getAccountForLogin(username);
      if (duplicate && duplicate.id !== id) throw new HttpError(409, 'That username is already in use');
      patch.username = username;
    }
    if (body.password !== undefined) {
      const password = String(body.password);
      if (password.length < 12) throw new HttpError(400, 'New password must be at least 12 characters');
      patch.passwordHash = hashPassword(password);
    }
    if (body.active === false && current.active && current.id === ctx.session.user.id) throw new HttpError(400, 'You cannot deactivate your own account');
    const updated = store.updateAccount(id, patch);
    if (patch.passwordHash !== undefined || patch.active === false) revokeAccountSessions(id);
    const changed = Object.keys(patch).filter((key) => key !== 'passwordHash');
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: body.active === false ? 'account.deactivated' : 'account.updated',
      targetId: id,
      targetUsername: updated?.username ?? current.username,
      detail: changed.length ? 'Updated: ' + changed.join(', ') : (patch.passwordHash ? 'Password reset' : 'No fields changed'),
    });
    sendJson(ctx.res, 200, { account: updated });
  });

  r.get('/api/admin/access-log', authenticated, ownerOnly, async (ctx) => {
    sendJson(ctx.res, 200, { events: store.listAccessEvents(ctx.query.get('limit') ?? 50) });
  });

  r.get('/api/me', async (ctx) => {
    const session = getSession(ctx.req, store);
    sendJson(ctx.res, 200, { authenticated: Boolean(session), user: session?.user ?? null });
  });

  r.post('/api/password', authenticated, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    changePassword(store, ctx.session.user.id, body.currentPassword, body.newPassword);
    clearSessionCookie(ctx.res);
    sendJson(ctx.res, 200, { ok: true });
  });

  // ---- overview ----
  r.get('/api/overview', authenticated, async (ctx) => {
    const groups = store.listGroups();
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const rows = groups.map((group) => {
      const alerts = store.listAlerts({ groupId: group.id, limit: 5, acknowledged: 0 });
      return {
        id: group.id,
        name: group.name,
        iconUrl: group.iconUrl,
        enabled: group.enabled,
        mode: group.policy.mode,
        lastPolledAt: group.lastPolledAt,
        lastError: group.lastError,
        memberCount: store.countMembers(group.id),
        actions24h: store.countActionsSince(group.id, since),
        openAlerts: alerts.length,
        topAlerts: alerts,
      };
    });
    sendJson(ctx.res, 200, {
      groups: rows,
      recentAlerts: store.listAlerts({ limit: 20 }),
      recentReverts: store.listReverts({ limit: 20 }),
      monitor: {
        lastRun: monitor.lastRun,
        intervalSeconds: Math.round(monitor.pollIntervalMs / 1000),
        alertsSinceStart: monitor.alertsSinceStart,
      },
    });
  });

  // ---- two-person approval queue ----
  r.get('/api/approvals', authenticated, async (ctx) => {
    const rows = store.listApprovals({
      groupId: ctx.query.get('groupId') || undefined,
      status: ctx.query.get('status') || undefined,
      limit: ctx.query.get('limit') ?? 100,
    });
    sendJson(ctx.res, 200, {
      approvals: rows.map((approval) => {
        const group = store.getGroup(approval.group_id);
        return { ...approval, group_name: group?.name ?? null };
      }),
    });
  });

  r.post('/api/groups/:id/approvals', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    const operation = String(body.operation ?? '');
    if (!['add', 'remove', 'kick', 'rank'].includes(operation)) throw new HttpError(400, 'Operation must be add, remove, kick, or rank');
    const maxUsers = operation === 'kick' ? 50 : operation === 'rank' ? 100 : 25;
    if (!Array.isArray(body.users) || !body.users.length || body.users.length > maxUsers) throw new HttpError(400, 'Provide 1–' + maxUsers + ' users');
    let payload;
    let preview;
    if (operation === 'add' || operation === 'remove') {
      const roleId = Number(body.roleId);
      if (!Number.isSafeInteger(roleId) || roleId <= 0) throw new HttpError(400, 'A valid role ID is required');
      const rolePreview = await roleOperations.preview(group, 'approval-request:' + ctx.session.user.id + ':' + randomToken(8), { operation, roleId, users: body.users });
      const ready = rolePreview.entries.filter((entry) => entry.ready);
      if (!ready.length) throw new HttpError(422, 'No eligible members were found in the preview');
      payload = { operation, roleId, users: ready.map((entry) => entry.userId) };
      preview = { role: rolePreview.role, entries: rolePreview.entries };
    } else if (operation === 'rank') {
      if (!group.apiKey) throw new HttpError(400, 'A valid Open Cloud API key is required for approved bulk set-rank operations');
      const roleId = Number(body.roleId);
      if (!Number.isSafeInteger(roleId) || roleId <= 0) throw new HttpError(400, 'A valid role ID is required');
      const api = new GroupApi(group, { store });
      const role = (await api.getRoles()).find((item) => item.id === roleId);
      if (!role || role.rank <= 1 || role.rank >= 255) throw new HttpError(400, 'Role not found or not assignable');
      const seen = new Set();
      const entries = [];
      for (const input of body.users) {
        const entry = normalizeUserInput(input);
        if (!entry) { entries.push({ input, ready: false, reason: 'Invalid user ID or username' }); continue; }
        try {
          const user = await resolveUser(entry);
          if (!user || !Number.isSafeInteger(Number(user.userId)) || Number(user.userId) <= 0) throw new Error('User not found');
          const userId = Number(user.userId);
          if (seen.has(userId)) throw new Error('Duplicate user');
          seen.add(userId);
          if (group.policy.watchTargetIds.map(Number).includes(userId)) throw new Error('User is on the watch list');
          const membership = await api.findMembership(userId);
          if (!membership) throw new Error('Membership not found');
          entries.push({ userId, username: user.username ?? null, ready: true });
        } catch (err) { entries.push({ input: entry.username ?? entry.userId, ready: false, reason: err.message }); }
      }
      const ready = entries.filter((entry) => entry.ready);
      if (!ready.length) throw new HttpError(422, 'No eligible members were found in the preview');
      payload = { operation: 'rank', roleId, users: ready.map((entry) => entry.userId) };
      preview = {
        role: { id: role.id, name: role.name, rank: role.rank },
        entries,
        warning: 'Set-rank can replace a member’s other group roles. Verify that this is intentional before approving.',
        replacesOtherRoles: true,
      };
    } else {
      if (!group.cookie) throw new HttpError(400, 'A Roblox cookie with group kick permission is required for kick requests');
      const seen = new Set();
      const entries = [];
      for (const input of body.users) {
        const entry = normalizeUserInput(input);
        if (!entry) { entries.push({ input, ready: false, reason: 'Invalid user ID or username' }); continue; }
        try {
          const user = await resolveUser(entry);
          if (!user || !Number.isSafeInteger(Number(user.userId)) || Number(user.userId) <= 0) throw new Error('User not found');
          const userId = Number(user.userId);
          if (seen.has(userId)) throw new Error('Duplicate user');
          seen.add(userId);
          if (group.policy.watchTargetIds.map(Number).includes(userId)) throw new Error('User is on the watch list');
          entries.push({ userId, username: user.username ?? null, ready: true });
        } catch (err) { entries.push({ input: entry.username ?? entry.userId, ready: false, reason: err.message }); }
      }
      const ready = entries.filter((entry) => entry.ready);
      if (!ready.length) throw new HttpError(422, 'No eligible members were found in the preview');
      payload = { operation: 'kick', users: ready.map((entry) => entry.userId) };
      preview = { entries };
    }
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const approval = store.createApproval({
      groupId: group.id,
      operation,
      payload,
      preview,
      requesterId: ctx.session.user.id,
      requesterUsername: ctx.session.user.username,
      expiresAt,
    });
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'approval.requested',
      targetId: approval.id,
      detail: operation + ' request for ' + payload.users.length + ' member(s) in group ' + group.id,
    });
    sendJson(ctx.res, 201, { approval: { ...approval, group_name: group.name ?? null } });
  });

  r.post('/api/approvals/:id/approve', authenticated, csrfGuard, async (ctx) => {
    const id = Number(ctx.params.id);
    const approval = store.getApproval(id);
    if (!approval) throw new HttpError(404, 'Approval request not found');
    if (approval.status !== 'pending') throw new HttpError(409, 'This approval request is no longer pending');
    if (Date.parse(approval.expires_at) <= Date.now()) {
      store.updateApproval(id, { status: 'expired', decidedAt: new Date().toISOString() });
      throw new HttpError(409, 'This approval request has expired');
    }
    if (approval.requester_id === ctx.session.user.id) throw new HttpError(403, 'A different administrator must approve this request');
    const group = freshGroup(approval.group_id);
    const body = await readJsonBody(ctx.req);
    if (!store.claimApproval(id, { approverId: ctx.session.user.id, approverUsername: ctx.session.user.username })) {
      throw new HttpError(409, 'Another administrator is already processing this request, or it is no longer pending.');
    }
    const approvalOwner = 'approval:' + approval.id;
    try {
    let result;
    let preview = approval.preview;
    if (approval.operation === 'add' || approval.operation === 'remove') {
      const currentPreview = await roleOperations.preview(group, approvalOwner, approval.payload);
      const originalRole = approval.preview?.role;
      const sameRole = originalRole && currentPreview.role && Number(originalRole.id) === Number(currentPreview.role.id) && originalRole.name === currentPreview.role.name && Number(originalRole.rank) === Number(currentPreview.role.rank);
      const allReady = sameRole && currentPreview.previewId && currentPreview.entries.length === approval.payload.users.length && currentPreview.entries.every((entry) => entry.ready);
      if (!allReady) {
        store.updateApproval(id, { status: 'stale', preview: currentPreview });
        throw new HttpError(409, 'One or more members or role details changed. The request is stale and must be submitted again.', { preview: currentPreview });
      }
      result = await roleOperations.execute(group, approvalOwner, { previewId: currentPreview.previewId, confirmation: 'APPLY' }, { approved: true });
      preview = currentPreview;
    } else if (approval.operation === 'rank') {
      if (!group.apiKey) throw new HttpError(409, 'The Open Cloud API key is no longer configured');
      const api = new GroupApi(group, { store });
      const role = (await api.getRoles()).find((item) => item.id === Number(approval.payload.roleId));
      const originalRole = approval.preview?.role;
      if (!role || role.rank <= 1 || role.rank >= 255 || !originalRole || originalRole.name !== role.name || Number(originalRole.rank) !== Number(role.rank)) {
        store.updateApproval(id, { status: 'stale' });
        throw new HttpError(409, 'The selected role changed or is no longer assignable. Submit a new request.');
      }
      const entries = [];
      for (const userId of approval.payload.users) {
        try {
          if (group.policy.watchTargetIds.map(Number).includes(Number(userId))) throw new Error('User is on the watch list');
          const user = await resolveUser({ userId });
          if (!user) throw new Error('User not found');
          const membership = await api.findMembership(userId);
          if (!membership) throw new Error('Membership not found');
          entries.push({ userId, username: user.username ?? null, ready: true, membership });
        } catch (err) {
          entries.push({ userId, ready: false, reason: err.message });
        }
      }
      if (entries.some((entry) => !entry.ready)) {
        store.updateApproval(id, {
          status: 'stale',
          preview: {
            role: { id: role.id, name: role.name, rank: role.rank },
            entries: entries.map(({ membership, ...entry }) => entry),
            warning: 'Set-rank can replace a member’s other group roles.',
            replacesOtherRoles: true,
          },
        });
        throw new HttpError(409, 'One or more members are no longer eligible. The request is stale and must be submitted again.');
      }
      const results = [];
      for (const entry of entries) {
        let status = 'failed';
        let message = '';
        try {
          try {
            await api.setRank(entry.userId, role, { membership: entry.membership });
          } catch (err) {
            if (!err.status || err.status >= 500) err.outcomeUnknown = true;
            throw err;
          }
          status = 'success';
          message = 'Set rank to ' + role.name;
          store.upsertMembers(group.id, [{
            userId: entry.userId,
            username: entry.username,
            roleId: role.id,
            roleName: role.name,
            rank: role.rank,
          }]);
        } catch (err) {
          status = err.outcomeUnknown ? 'unknown' : 'failed';
          message = status === 'unknown' ? err.message + '. Verify on Roblox before retrying.' : err.message;
        }
        store.addRevert({
          groupId: group.id,
          kind: 'approval-set-rank',
          targetUserId: entry.userId,
          targetName: entry.username,
          toRole: role.name,
          status,
          message: message + ' (approved request #' + id + '; other roles may have been replaced)',
          automated: false,
        });
        results.push({ userId: entry.userId, username: entry.username, status, message });
      }
      result = { operation: 'rank', role: { id: role.id, name: role.name, rank: role.rank }, results };
      preview = {
        role: { id: role.id, name: role.name, rank: role.rank },
        entries: entries.map(({ membership, ...entry }) => entry),
        warning: 'Set-rank can replace a member’s other group roles.',
        replacesOtherRoles: true,
      };
    } else if (approval.operation === 'kick') {
      if (!group.cookie) throw new HttpError(409, 'The group kick credential is no longer configured');
      const api = new GroupApi(group, { store, forceCredentialCheck: true });
      const results = [];
      for (const userId of approval.payload.users) {
        try {
          if (group.policy.watchTargetIds.map(Number).includes(Number(userId))) throw new Error('User is on the watch list');
          const user = await resolveUser({ userId });
          if (!user) throw new Error('User not found');
          try {
            await api.kick(userId);
          } catch (err) {
            if (!err.status || err.status >= 500) err.outcomeUnknown = true;
            throw err;
          }
          store.removeMember(group.id, userId);
          store.addRevert({ groupId: group.id, kind: 'approval-kick', targetUserId: userId, targetName: user.username, status: 'success', message: 'Kicked after approval #' + id, automated: false });
          results.push({ userId, username: user.username, status: 'success', message: 'Member removed' });
        } catch (err) {
          const status = err.outcomeUnknown ? 'unknown' : 'failed';
          results.push({ userId, status, message: status === 'unknown' ? err.message + '. Verify on Roblox before retrying.' : err.message });
          store.addRevert({ groupId: group.id, kind: 'approval-kick', targetUserId: userId, status, message: err.message, automated: false });
        }
      }
      result = { operation: 'kick', results };
    }
    const statuses = result.results.map((entry) => entry.status ?? (entry.ok ? 'success' : 'failed'));
    const status = statuses.every((value) => value === 'success') ? 'completed'
      : statuses.some((value) => value === 'unknown') ? 'unknown'
      : statuses.some((value) => value === 'success') ? 'partially_completed' : 'failed';
    const updated = store.updateApproval(id, {
      status,
      approverId: ctx.session.user.id,
      approverUsername: ctx.session.user.username,
      decisionNote: String(body.note ?? '').slice(0, 500) || null,
      result,
      preview,
      decidedAt: new Date().toISOString(),
    });
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'approval.' + status,
      targetId: id,
      detail: approval.operation + ' in group ' + group.id,
    });
    sendJson(ctx.res, 200, { approval: updated, result });
    } catch (err) {
      const current = store.getApproval(id);
      if (current?.status === 'processing') {
        const note = 'Execution could not be confirmed. Verify every affected member on Roblox before retrying. ' + String(err.message ?? 'Unknown error').slice(0, 350);
        store.updateApproval(id, {
          status: 'unknown',
          approverId: ctx.session.user.id,
          approverUsername: ctx.session.user.username,
          decisionNote: note,
          result: { status: 'unknown', verificationRequired: true, error: String(err.message ?? 'Unknown error') },
          decidedAt: new Date().toISOString(),
        });
        store.recordAccessEvent({
          actorId: ctx.session.user.id,
          actorUsername: ctx.session.user.username,
          action: 'approval.unknown',
          targetId: id,
          detail: approval.operation + ' in group ' + group.id,
        });
      }
      throw err;
    }
  });

  r.post('/api/approvals/:id/reject', authenticated, csrfGuard, async (ctx) => {
    const id = Number(ctx.params.id);
    const approval = store.getApproval(id);
    if (!approval) throw new HttpError(404, 'Approval request not found');
    if (approval.status !== 'pending') throw new HttpError(409, 'This approval request is no longer pending');
    if (Date.parse(approval.expires_at) <= Date.now()) {
      store.updateApproval(id, { status: 'expired', decidedAt: new Date().toISOString() });
      throw new HttpError(409, 'This approval request has expired');
    }
    if (approval.requester_id === ctx.session.user.id) throw new HttpError(403, 'A different administrator must review this request');
    const body = await readJsonBody(ctx.req);
    const note = String(body.note ?? '').trim();
    if (note.length > 500) throw new HttpError(400, 'Decision note must be 500 characters or fewer');
    const updated = store.updateApproval(id, {
      status: 'rejected',
      approverId: ctx.session.user.id,
      approverUsername: ctx.session.user.username,
      decisionNote: note || null,
      decidedAt: new Date().toISOString(),
    });
    store.recordAccessEvent({ actorId: ctx.session.user.id, actorUsername: ctx.session.user.username, action: 'approval.rejected', targetId: id, detail: note || approval.operation });
    sendJson(ctx.res, 200, { approval: updated });
  });

  r.post('/api/approvals/:id/cancel', authenticated, csrfGuard, async (ctx) => {
    const id = Number(ctx.params.id);
    const approval = store.getApproval(id);
    if (!approval) throw new HttpError(404, 'Approval request not found');
    if (approval.requester_id !== ctx.session.user.id) throw new HttpError(403, 'Only the requester can cancel this request');
    if (approval.status !== 'pending') throw new HttpError(409, 'This approval request is no longer pending');
    if (Date.parse(approval.expires_at) <= Date.now()) {
      store.updateApproval(id, { status: 'expired', decidedAt: new Date().toISOString() });
      throw new HttpError(409, 'This approval request has expired');
    }
    const updated = store.updateApproval(id, { status: 'cancelled', decidedAt: new Date().toISOString() });
    store.recordAccessEvent({ actorId: ctx.session.user.id, actorUsername: ctx.session.user.username, action: 'approval.cancelled', targetId: id });
    sendJson(ctx.res, 200, { approval: updated });
  });

  // ---- incident center ----
  r.get('/api/incidents', authenticated, async (ctx) => {
    const result = store.listIncidents({
      groupId: ctx.query.get('groupId') || undefined,
      status: ctx.query.get('status') || undefined,
      severity: ctx.query.get('severity') || undefined,
      actorId: ctx.query.get('actorId') || undefined,
      targetId: ctx.query.get('targetId') || undefined,
      limit: ctx.query.get('limit') ?? 100,
      offset: ctx.query.get('offset') ?? 0,
    });
    sendJson(ctx.res, 200, {
      ...result,
      incidents: result.rows.map((incident) => {
        const group = store.getGroup(incident.group_id);
        return { ...incident, group_name: group?.name ?? null };
      }),
    });
  });

  r.get('/api/incidents/:id', authenticated, async (ctx) => {
    const incidentId = Number(ctx.params.id);
    if (!Number.isSafeInteger(incidentId) || incidentId <= 0) throw new HttpError(400, 'Invalid incident ID');
    const incident = store.getIncident(incidentId);
    if (!incident) throw new HttpError(404, 'Incident not found');
    const group = store.getGroup(incident.group_id);
    sendJson(ctx.res, 200, {
      incident: { ...incident, group_name: group?.name ?? null },
      events: store.listIncidentEvents(incidentId),
    });
  });

  r.patch('/api/incidents/:id', authenticated, csrfGuard, async (ctx) => {
    const incidentId = Number(ctx.params.id);
    const current = store.getIncident(incidentId);
    if (!current) throw new HttpError(404, 'Incident not found');
    const body = await readJsonBody(ctx.req);
    const patch = {};
    if (body.status !== undefined) {
      if (!['open', 'investigating', 'contained', 'resolved', 'false_positive'].includes(body.status)) throw new HttpError(400, 'Invalid incident status');
      patch.status = body.status;
    }
    if (body.assignedTo !== undefined) {
      if (body.assignedTo === null) {
        patch.assignedTo = null;
        patch.assignedUsername = null;
      } else {
        const assignee = store.getAccountForAuth(body.assignedTo);
        if (!assignee || !assignee.active) throw new HttpError(400, 'Assignee account is unavailable');
        patch.assignedTo = assignee.id;
        patch.assignedUsername = assignee.username;
      }
    }
    if (body.resolution !== undefined) {
      const resolution = String(body.resolution).trim();
      if (resolution.length > 2000) throw new HttpError(400, 'Resolution must be 2,000 characters or fewer');
      patch.resolution = resolution || null;
    }
    if (!Object.keys(patch).length) throw new HttpError(400, 'No supported incident fields provided');
    const updated = store.updateIncident(incidentId, patch);
    store.addIncidentEvent({
      incidentId,
      eventType: 'status_changed',
      actorId: ctx.session.user.id,
      detail: 'Incident updated by ' + ctx.session.user.username + ': ' + Object.keys(patch).join(', '),
    });
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'incident.updated',
      targetId: incidentId,
      targetUsername: null,
      detail: 'Status: ' + (updated.status ?? current.status),
    });
    sendJson(ctx.res, 200, { incident: updated });
  });

  r.post('/api/incidents/:id/notes', authenticated, csrfGuard, async (ctx) => {
    const incidentId = Number(ctx.params.id);
    if (!store.getIncident(incidentId)) throw new HttpError(404, 'Incident not found');
    const body = await readJsonBody(ctx.req);
    const note = String(body.note ?? '').trim();
    if (!note || note.length > 2000) throw new HttpError(400, 'Note must contain 1–2,000 characters');
    store.addIncidentEvent({
      incidentId,
      eventType: 'note',
      actorId: ctx.session.user.id,
      detail: ctx.session.user.username + ': ' + note,
    });
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'incident.note_added',
      targetId: incidentId,
      detail: note.slice(0, 240),
    });
    sendJson(ctx.res, 201, { ok: true, events: store.listIncidentEvents(incidentId) });
  });

  // ---- groups ----
  r.get('/api/groups', authenticated, async (ctx) => {
    sendJson(
      ctx.res,
      200,
      store.listGroups().map((g) => ({
        ...g,
        apiKey: g.apiKey ? '••••••••' : null,
        cookie: g.cookie ? '••••••••' : null,
        oauthRefreshToken: g.oauthRefreshToken ? '••••••••' : null,
        oauthAccessToken: undefined,
        memberCount: store.countMembers(g.id),
      })),
    );
  });

  r.post('/api/groups', authenticated, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const groupId = Number(body.groupId ?? body.id);
    if (!Number.isInteger(groupId) || groupId <= 0) throw new HttpError(400, 'A numeric Roblox group id is required');
    const existing = store.getGroup(groupId);
    if (existing) throw new HttpError(409, 'That group is already configured');
    const group = store.upsertGroup({
      id: groupId,
      name: body.name ?? null,
      apiKey: body.apiKey ?? null,
      cookie: body.cookie ?? null,
      oauthRefreshToken: body.oauthRefreshToken ?? null,
      webhookUrl: body.webhookUrl ?? null,
      policy: body.policy ?? {},
    });
    // Probe the group so the dashboard shows a name/icon right away.
    try {
      const info = await new GroupApi(group, { store }).getGroupInfo();
      const icon = await getGroupIcon(groupId).catch(() => null);
      store.updateGroupState(groupId, { name: info?.name ?? null, iconUrl: icon });
    } catch (err) {
      logger.warn(`Could not fetch info for group ${groupId}: ${err.message}`);
    }
    sendJson(ctx.res, 201, { ...store.getGroup(groupId), apiKey: undefined, cookie: undefined });
  });

  r.get('/api/groups/:id', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, {
      ...group,
      apiKey: group.apiKey ? '••••••••' : null,
      cookie: group.cookie ? '••••••••' : null,
      oauthRefreshToken: group.oauthRefreshToken ? '••••••••' : null,
      oauthAccessToken: undefined,
      hasApiKey: Boolean(group.apiKey),
      hasCookie: Boolean(group.cookie),
      hasOAuth: Boolean(group.oauthRefreshToken),
      memberCount: store.countMembers(group.id),
      roleList: group.roles.sort((a, b) => b.rank - a.rank),
      recovery: store.listRecovery(group.id),
      joinRequests: null,
    });
  });

  r.patch('/api/groups/:id', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    const patch = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.webhookUrl !== undefined) patch.webhookUrl = body.webhookUrl || null;
    if (body.apiKey !== undefined && body.apiKey !== '••••••••') patch.apiKey = body.apiKey || null;
    if (body.cookie !== undefined && body.cookie !== '••••••••') patch.cookie = body.cookie || null;
    if (body.oauthRefreshToken !== undefined && body.oauthRefreshToken !== '••••••••') {
      patch.oauthRefreshToken = body.oauthRefreshToken || null;
      patch.oauthAccessToken = null;
      patch.oauthAccessExpiresAt = null;
    }
    if (body.policy) patch.policy = sanitizePolicy(body.policy);
    const credentialsChanged = ['apiKey', 'cookie', 'oauthRefreshToken'].some((key) => Object.hasOwn(patch, key));
    const updated = store.upsertGroup({ id: group.id, ...patch });
    if (credentialsChanged) {
      store.abortMemberSync(group.id);
      store.updateGroupState(group.id, {
        apiKeyStatus: Object.hasOwn(patch, 'apiKey') ? (patch.apiKey ? 'unknown' : 'not_configured') : group.apiKeyStatus,
        cookieStatus: Object.hasOwn(patch, 'cookie') ? (patch.cookie ? 'unknown' : 'not_configured') : group.cookieStatus,
        oauthStatus: Object.hasOwn(patch, 'oauthRefreshToken') ? (patch.oauthRefreshToken ? 'configured' : 'not_configured') : group.oauthStatus,
        authStatus: 'unknown',
        authDetail: 'Credentials changed. Roblox authentication will be checked on the next poll.',
        connectionStatus: 'unknown',
        connectionDetail: 'Credentials changed; waiting for the next connection check.',
        lastError: null,
        pollFailureCount: 0,
        nextPollAt: null,
        lastAuthCheckedAt: null,
      });
    }
    sendJson(ctx.res, 200, { ...updated, apiKey: updated.apiKey ? '••••••••' : null, cookie: updated.cookie ? '••••••••' : null, oauthRefreshToken: updated.oauthRefreshToken ? '••••••••' : null, oauthAccessToken: undefined });
  });

  r.delete('/api/groups/:id', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    store.deleteGroup(group.id);
    sendJson(ctx.res, 200, { ok: true });
  });

  r.post('/api/groups/:id/test', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const api = new GroupApi(group);
    const results = [];
    const check = async (label, fn) => {
      try {
        const value = await fn();
        results.push({ label, ok: true, detail: value });
      } catch (err) {
        results.push({ label, ok: false, detail: err.message });
      }
    };
    await check('Group info (public)', async () => (await api.getGroupInfo())?.name ?? 'ok');
    await check('Roles', async () => {
      const result = await api.getReadableRoles();
      return `${result.roles.length} roles${result.usedPublicFallback ? ' (public fallback; private roles may be missing)' : ''}`;
    });
    await check('Audit log', async () => `${(await api.fetchAuditLog({ limit: 10 })).entries.length} entries`);
    await check('Member list', async () => `${(await api.listMembersPage()).members.length} sampled`);
    if (group.apiKey) await check('Open Cloud key', async () => ((await api.countCloudMemberships(1)) ? 'reachable' : 'reachable'));
    else results.push({ label: 'Open Cloud key', ok: null, detail: 'Not configured; additive role recovery requires a key' });
    sendJson(ctx.res, 200, { results, canWrite: api.canWriteCloud || api.canCookie });
  });

  r.post('/api/groups/:id/sync', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const api = new GroupApi(group, { store });
    const { roles, usedPublicFallback } = await api.getReadableRoles();
    if (!Array.isArray(roles) || !roles.length) throw new HttpError(502, 'Roblox returned no roles; no cache or snapshot was changed');

    let cursor = null;
    let count = 0;
    const snapshotMembers = [];
    const maxPages = Math.max(1, Math.min(100, Math.trunc(Number(ctx.query.get('pages')) || 20)));
    for (let page = 0; page < maxPages; page += 1) {
      const result = await api.listMembersPage(cursor);
      if (!Array.isArray(result?.members)) throw new HttpError(502, 'Roblox returned an incomplete member page; no cache or snapshot was changed');
      const enriched = result.members.map((member) => {
        const role = roles.find((item) => item.id === member.roleId);
        return { ...member, rank: role?.rank ?? member.rank, roleName: role?.name ?? member.roleName };
      });
      snapshotMembers.push(...enriched);
      count += enriched.length;
      cursor = result.next || null;
      if (!cursor) break;
    }

    // Commit only after every requested page has been fetched successfully.
    // A page-limit result is still saved as an explicitly partial snapshot,
    // but it does not replace the live member or role caches.
    const complete = !cursor;
    if (complete) {
      if (!usedPublicFallback) store.replaceRoles(group.id, roles);
      store.upsertMembers(group.id, snapshotMembers);
    }
    const snapshot = store.createGroupSnapshot({
      groupId: group.id,
      source: 'member-sync',
      complete,
      roleCoverage: 'member-list-role-field',
      members: snapshotMembers,
      roles,
      note: !complete
        ? 'Partial snapshot only. Member-list pagination remains; the live member cache was not modified.'
        : usedPublicFallback
          ? 'Snapshot captured with public-role fallback; private roles may be omitted.'
          : 'Stores the member-list role field. It does not enumerate every role on multi-role memberships.',
    });
    const now = new Date().toISOString();
    store.updateGroupState(group.id, {
      lastSyncStatus: complete ? 'complete' : 'partial',
      lastSyncDetail: complete ? `Captured ${count} member record(s) from ${maxPages} or fewer page(s).` : `Captured ${count} member record(s); more pages remain. Live member cache was not modified.`,
      lastFullSyncAt: complete ? now : undefined,
      lastMemberSyncAt: complete ? now : undefined,
    });
    sendJson(ctx.res, 200, {
      ok: true,
      roles: roles.length,
      members: count,
      complete,
      memberCacheUpdated: complete,
      readOnlyFallback: usedPublicFallback,
      snapshotId: snapshot.id,
      snapshotComplete: snapshot.complete,
    });
  });

  // ---- group snapshots ----
  r.get('/api/groups/:id/snapshots', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const snapshots = store.listGroupSnapshots(group.id, ctx.query.get('limit') ?? 50);
    sendJson(ctx.res, 200, { snapshots });
  });

  r.get('/api/groups/:id/snapshots/compare', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const fromId = Number(ctx.query.get('from'));
    const toId = Number(ctx.query.get('to'));
    if (!Number.isSafeInteger(fromId) || fromId <= 0 || !Number.isSafeInteger(toId) || toId <= 0) {
      throw new HttpError(400, 'Provide valid from and to snapshot IDs');
    }
    const comparison = store.compareGroupSnapshots(group.id, fromId, toId);
    if (!comparison) throw new HttpError(404, 'One or both snapshots were not found for this group');
    sendJson(ctx.res, 200, comparison);
  });

  r.get('/api/groups/:id/snapshots/:snapshotId', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const snapshot = store.getGroupSnapshot(ctx.params.snapshotId);
    if (!snapshot || snapshot.snapshot.group_id !== group.id) throw new HttpError(404, 'Snapshot not found');
    sendJson(ctx.res, 200, snapshot);
  });

  // ---- roles ----
  r.get('/api/groups/:id/roles', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, store.listRoles(group.id));
  });

  // ---- members ----
  r.get('/api/groups/:id/members', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const { rows, total } = store.listMembers(group.id, {
      search: ctx.query.get('search'),
      rank: ctx.query.get('rank'),
      limit: ctx.query.get('limit') ?? 100,
      offset: ctx.query.get('offset') ?? 0,
    });
    const thumbs = await getUserThumbnails(rows.map((row) => row.user_id)).catch(() => ({}));
    sendJson(ctx.res, 200, {
      total,
      members: rows.map((row) => ({
        userId: row.user_id,
        username: row.username,
        displayName: row.display_name,
        roleId: row.role_id,
        roleName: row.role_name,
        rank: row.rank,
        thumb: thumbs[row.user_id] ?? null,
        lastSyncedAt: row.last_synced_at,
      })),
    });
  });

  // Open Cloud can return all visible roles, unlike the legacy member cache.
  const readMemberRoles = async (group, userId) => {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid user ID');
    if (!group.apiKey && !group.oauthRefreshToken && !group.oauthAccessToken) throw new HttpError(400, 'An Open Cloud API key or OAuth authorization is required');
    const member = await new GroupApi(group, { store }).findMembership(id);
    if (!member) throw new HttpError(404, 'Membership not found');
    const parse = (value) => {
      const match = new RegExp(`^groups/${group.id}/roles/(\\d+)$`).exec(String(value ?? ''));
      if (!match) return null;
      const roleId = Number(match[1]);
      const cached = group.roles.find((r) => r.id === roleId);
      return { id: roleId, name: cached?.name ?? null, rank: cached?.rank ?? null };
    };
    return {
      userId: id,
      highestRole: parse(member.role),
      roles: Array.isArray(member.roles) ? member.roles.map(parse).filter(Boolean) : [],
      rolesListReturned: Array.isArray(member.roles),
    };
  };
  r.get('/api/groups/:id/members/:userId/roles', authenticated, async (ctx) => {
    sendJson(ctx.res, 200, await readMemberRoles(freshGroup(ctx.params.id), ctx.params.userId));
  });

  // ---- staff activity ----
  r.get('/api/groups/:id/staff-activity', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const days = Math.max(1, Math.min(365, Math.trunc(Number(ctx.query.get('days')) || 30)));
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const staff = store.listStaffActivity(group.id, { since, limit: 100 });
    const totals = staff.reduce((sum, row) => ({
      actions: sum.actions + Number(row.total_actions || 0),
      rankChanges: sum.rankChanges + Number(row.rank_changes || 0),
      removals: sum.removals + Number(row.removals || 0),
      flagged: sum.flagged + Number(row.flagged_actions || 0),
    }), { actions: 0, rankChanges: 0, removals: 0, flagged: 0 });
    sendJson(ctx.res, 200, { groupId: group.id, days, since, staff, totals });
  });

  // ---- audit log ----
  r.get('/api/groups/:id/audit', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const filters = {
      actionType: ctx.query.get('actionType') || undefined,
      actorId: ctx.query.get('actorId') || undefined,
      targetId: ctx.query.get('targetId') || undefined,
      flagged: ctx.query.get('flagged') ?? undefined,
      search: ctx.query.get('search') || undefined,
      revertStatus: ctx.query.get('revertStatus') || undefined,
      limit: ctx.query.get('limit') ?? 50,
      offset: ctx.query.get('offset') ?? 0,
    };
    if (ctx.query.get('days')) {
      filters.since = new Date(Date.now() - Number(ctx.query.get('days')) * 86_400_000).toISOString();
    }
    const { rows, total } = store.listActions(group.id, filters);
    sendJson(ctx.res, 200, { total, actions: rows });
  });

  r.get('/api/groups/:id/audit/export', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const { rows } = store.listActions(group.id, { limit: 500, ...readFilters(ctx) });
    const columns = [
      'id',
      'created_at',
      'action_type',
      'actor_id',
      'actor_name',
      'target_id',
      'target_name',
      'old_role_name',
      'new_role_name',
      'description',
      'flagged',
      'flag_reason',
      'revert_status',
    ];
    sendText(ctx.res, 200, toCsv(rows, columns), 'text/csv; charset=utf-8', {
      'Content-Disposition': `attachment; filename="audit-group-${group.id}.csv"`,
    });
  });

  r.post('/api/groups/:id/audit/pull', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const result = await monitor.pollGroup(group);
    const { total } = store.listActions(group.id, { limit: 1 });
    sendJson(ctx.res, 200, { ok: true, total, readOnlyFallback: result?.readOnlyFallback ?? false });
  });

  // Persist harmless form values per group; never persist executable previews.
  r.get('/api/groups/:id/incident/draft', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, safeJsonParse(store.getSetting(`incident.draft.${group.id}`), null));
  });
  r.put('/api/groups/:id/incident/draft', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'A JSON object is required');
    const optionalId = (value) => {
      if (value === null || value === undefined || value === '') return '';
      const text = String(value);
      if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) throw new HttpError(400, 'Invalid user or role ID');
      return text;
    };
    const optionalDate = (value) => {
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) throw new HttpError(400, 'Invalid UTC date');
      const normalized = new Date(value).toISOString();
      if (normalized.slice(0, 19) !== value.slice(0, 19)) throw new HttpError(400, 'Invalid UTC date');
      return normalized;
    };
    const draft = { actorId: optionalId(body.actorId), since: optionalDate(body.since), until: optionalDate(body.until), roleId: optionalId(body.roleId) };
    store.setSetting(`incident.draft.${group.id}`, JSON.stringify(draft));
    sendJson(ctx.res, 200, draft);
  });
  r.get('/api/groups/:id/incident/archive', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, store.listIncidentArchive(group.id, { offset: ctx.query.get('offset'), limit: ctx.query.get('limit') }));
  });
  r.get('/api/groups/:id/incident/history', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, store.listRevertsPage({ groupId: group.id, kind: 'incident-role-assignment', limit: ctx.query.get('limit'), offset: ctx.query.get('offset') }));
  });

  // Historical recovery is isolated from the live monitor; fetching does not trigger automation.
  r.post('/api/groups/:id/incident/search', authenticated, csrfGuard, async (ctx) => {
    sendJson(ctx.res, 200, await incident.search(freshGroup(ctx.params.id), ctx.session.token, await readJsonBody(ctx.req)));
  });
  r.post('/api/groups/:id/incident/:token/next', authenticated, csrfGuard, async (ctx) => {
    sendJson(ctx.res, 200, await incident.next(freshGroup(ctx.params.id), ctx.session.token, ctx.params.token));
  });
  r.post('/api/groups/:id/incident/:token/preview', authenticated, csrfGuard, async (ctx) => {
    sendJson(ctx.res, 200, incident.preview(freshGroup(ctx.params.id), ctx.session.token, ctx.params.token, await readJsonBody(ctx.req)));
  });
  r.post('/api/groups/:id/incident/:token/execute', authenticated, csrfGuard, async (ctx) => {
    sendJson(ctx.res, 200, await incident.execute(freshGroup(ctx.params.id), ctx.session.token, ctx.params.token, await readJsonBody(ctx.req)));
  });

  // ---- reverts ----
  r.post('/api/groups/:id/audit/:actionId/revert', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const action = store.getAction(ctx.params.actionId);
    if (!action || action.group_id !== group.id) throw new HttpError(404, 'Action not found');
    const body = await readJsonBody(ctx.req);
    const result = await reverter.revertAction({ group, action, automated: false, dryRun: body.dryRun });
    sendJson(ctx.res, result.ok ? 200 : 422, result);
  });

  r.post('/api/groups/:id/revert-actor', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    if (!body.actorId) throw new HttpError(400, 'actorId is required');
    const ms = parseDuration(body.window ?? '30m') ?? 30 * 60_000;
    const results = await reverter.revertActorBurst({
      group,
      actorId: Number(body.actorId),
      sinceIso: new Date(Date.now() - ms).toISOString(),
      automated: false,
    });
    sendJson(ctx.res, 200, { results, reverted: results.filter((x) => x.ok).length });
  });

  r.post('/api/groups/:id/panic', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    const ms = parseDuration(body.window ?? '15m') ?? 15 * 60_000;
    const sinceIso = new Date(Date.now() - ms).toISOString();
    const results = await reverter.revertRecent({ group, sinceIso, automated: false });
    store.addAlert({
      groupId: group.id,
      severity: 'warning',
      kind: 'panic',
      title: `Panic revert run over the last ${Math.round(ms / 60000)} min`,
      detail: `${results.filter((x) => x.ok).length}/${results.length} action(s) reverted.`,
    });
    sendJson(ctx.res, 200, { results, reverted: results.filter((x) => x.ok).length });
  });

  r.get('/api/groups/:id/reverts', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, store.listReverts({ groupId: group.id, limit: ctx.query.get('limit') ?? 100 }));
  });

  r.get('/api/groups/:id/recovery', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, store.listRecovery(group.id, ctx.query.get('status') ?? 'pending'));
  });

  r.post('/api/groups/:id/recovery/:recoveryId/restore', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const entries = store.listRecovery(group.id, 'pending');
    const entry = entries.find((row) => String(row.id) === String(ctx.params.recoveryId));
    if (!entry) throw new HttpError(404, 'Recovery entry not found');
    const action = entry.action_id ? store.getAction(entry.action_id) : null;
    if (!action) throw new HttpError(400, 'The original action no longer exists');
    const result = await reverter.restoreMember({ group, action, automated: false });
    sendJson(ctx.res, result.ok ? 200 : 422, result);
  });

  r.post('/api/groups/:id/recovery/:recoveryId/dismiss', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    store.resolveRecovery(Number(ctx.params.recoveryId), 'dismissed');
    sendJson(ctx.res, 200, { ok: true });
  });

  // Multi-role operations require a preview before a live change.
  r.post('/api/groups/:id/role-operations/preview', authenticated, csrfGuard, async (ctx) => {
    sendJson(ctx.res, 200, await roleOperations.preview(freshGroup(ctx.params.id), `session:${ctx.session.token}`, await readJsonBody(ctx.req)));
  });
  r.post('/api/groups/:id/role-operations/execute', authenticated, csrfGuard, async (ctx) => {
    sendJson(ctx.res, 200, await roleOperations.execute(freshGroup(ctx.params.id), `session:${ctx.session.token}`, await readJsonBody(ctx.req)));
  });

  // ---- ranking ----
  r.post('/api/groups/:id/rank', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    const role = resolveRole(group, body);
    if (!role) throw new HttpError(400, 'Provide roleId, rank or role name');
    const users = Array.isArray(body.users) ? body.users : [];
    if (!users.length) throw new HttpError(400, 'Provide at least one user (userId or username)');
    if (users.length > 1) throw new HttpError(403, 'Bulk set-rank requires a second administrator approval. Submit the operation to the Approvals queue.');
    const api = new GroupApi(group);
    const results = [];
    for (const raw of users.slice(0, 100)) {
      const entry = normalizeUserInput(raw);
      if (!entry) {
        results.push({ input: raw, ok: false, error: 'Invalid user entry (need a numeric userId or a username)' });
        continue;
      }
      try {
        const user = await resolveUser(entry);
        if (!user) throw new Error('User not found');
        if (group.policy.watchTargetIds.map(Number).includes(Number(user.userId)) && !body.force) {
          throw new Error('User is on the watch list. Pass force to override.');
        }
        const membership = await api.findMembership(user.userId).catch(() => null);
        await api.setRank(user.userId, role, { membership });
        store.upsertMembers(group.id, [
          { userId: user.userId, username: user.username, displayName: user.displayName, roleId: role.id, roleName: role.name, rank: role.rank },
        ]);
        results.push({ ...user, ok: true, role: role.name });
      } catch (err) {
        results.push({ ...entry, ok: false, error: err.message });
      }
    }
    sendJson(ctx.res, 200, { results, role: { id: role.id, name: role.name, rank: role.rank } });
  });

  r.post('/api/groups/:id/kick', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const body = await readJsonBody(ctx.req);
    const api = new GroupApi(group);
    const users = (Array.isArray(body.users) ? body.users : [body.userId]).filter((u) => u !== undefined && u !== null);
    if (users.length > 1) throw new HttpError(403, 'Bulk kicks require a second administrator approval. Submit the operation to the approval queue.');
    const results = [];
    for (const raw of users.slice(0, 50)) {
      const entry = normalizeUserInput(raw);
      if (!entry) {
        results.push({ input: raw, ok: false, error: 'Invalid user entry' });
        continue;
      }
      try {
        const user = await resolveUser(entry);
        if (!user) throw new Error('User not found');
        await api.kick(user.userId);
        store.removeMember(group.id, user.userId);
        results.push({ ...user, ok: true });
      } catch (err) {
        results.push({ ...entry, ok: false, error: err.message });
      }
    }
    sendJson(ctx.res, 200, { results });
  });

  // ---- join gate ----
  r.get('/api/groups/:id/join-gate', authenticated, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, {
      config: joinGateConfigOf(group.policy),
      lastResult: joinGate?.lastResults.get(group.id) ?? null,
      recent: store.listAlerts({ groupId: group.id, limit: 25 }).filter((a) => String(a.kind).startsWith('join-gate')),
    });
  });

  r.post('/api/groups/:id/join-gate/run', authenticated, csrfGuard, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    joinGate?.runNow(group.id);
    sendJson(ctx.res, 202, { ok: true, message: 'Join gate pass queued' });
  });

  // ---- alerts ----
  r.get('/api/alerts', authenticated, async (ctx) => {
    sendJson(
      ctx.res,
      200,
      store.listAlerts({
        groupId: ctx.query.get('groupId') || undefined,
        limit: ctx.query.get('limit') ?? 100,
        severity: ctx.query.get('severity') || undefined,
        acknowledged: ctx.query.get('acknowledged') ?? undefined,
      }),
    );
  });

  r.post('/api/alerts/:id/ack', authenticated, csrfGuard, async (ctx) => {
    store.acknowledgeAlert(Number(ctx.params.id));
    sendJson(ctx.res, 200, { ok: true });
  });

  r.post('/api/alerts/ack-all', authenticated, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    store.acknowledgeAllAlerts(body.groupId);
    sendJson(ctx.res, 200, { ok: true });
  });

  // ---- database backups ----
  r.get('/api/backups', authenticated, ownerOnly, async (ctx) => {
    sendJson(ctx.res, 200, { backups: store.listBackups(), schedule: backupScheduler?.status?.() ?? null });
  });

  r.post('/api/backups', authenticated, ownerOnly, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const retention = Math.max(1, Math.min(100, Math.trunc(Number(body.retention) || 10)));
    const backup = store.createBackup({ retention });
    store.recordAccessEvent({
      actorId: ctx.session.user.id,
      actorUsername: ctx.session.user.username,
      action: 'database.backup_created',
      detail: backup.name + ' (' + backup.sizeBytes + ' bytes)',
    });
    sendJson(ctx.res, 201, { backup, backups: store.listBackups() });
  });

  // ---- diagnostics ----
  r.get('/api/diagnostics', authenticated, async (ctx) => {
    const db = store.getDatabaseDiagnostics();
    const intervalSeconds = Math.max(10, Number(monitor.pollIntervalMs) / 1000 || 20);
    const now = Date.now();
    const groups = store.listGroups().map((group) => {
      const lastPolledAt = group.lastPolledAt ?? null;
      const ageSeconds = lastPolledAt ? Math.max(0, Math.round((now - Date.parse(lastPolledAt)) / 1000)) : null;
      const status = !group.enabled ? 'disabled'
        : group.authStatus === 'manual_required' ? 'auth_required'
        : group.connectionStatus === 'degraded' ? 'degraded'
        : group.connectionStatus === 'retrying' ? 'retrying'
        : group.lastError ? 'error'
        : !lastPolledAt ? 'waiting'
        : ageSeconds > intervalSeconds * 10 ? 'stale'
        : group.connectionStatus === 'limited' ? 'limited'
        : 'healthy';
      return {
        id: group.id,
        name: group.name,
        enabled: group.enabled,
        status,
        protectionMode: group.policy.mode,
        lastPolledAt,
        ageSeconds,
        lastError: group.lastError,
        authStatus: group.authStatus,
        authDetail: group.authDetail,
        apiKeyStatus: group.apiKeyStatus,
        cookieStatus: group.cookieStatus,
        oauthStatus: group.oauthStatus,
        connectionStatus: group.connectionStatus,
        connectionDetail: group.connectionDetail,
        lastSuccessfulAuditAt: group.lastSuccessfulAuditAt,
        lastSyncStatus: group.lastSyncStatus,
        lastSyncDetail: group.lastSyncDetail,
        lastSuccessfulAuditAt: group.lastSuccessfulAuditAt,
        lastFullSyncAt: group.lastFullSyncAt,
        lastFullSyncAt: group.lastFullSyncAt,
        nextPollAt: group.nextPollAt,
        pollFailureCount: group.pollFailureCount,
        hasOAuth: Boolean(group.oauthRefreshToken),
        hasApiKey: Boolean(group.apiKey),
        hasCookie: Boolean(group.cookie),
      };
    });
    sendJson(ctx.res, 200, {
      generatedAt: new Date().toISOString(),
      monitor: {
        running: Boolean(monitor.running),
        lastRun: monitor.lastRun,
        intervalSeconds,
        actionsSinceStart: monitor.actionsSinceStart,
        alertsSinceStart: monitor.alertsSinceStart,
      },
      database: db,
      credentialEncryption: {
        configured: Boolean(process.env.CREDENTIAL_ENCRYPTION_KEY),
        algorithm: 'AES-256-GCM',
      },
      backupScheduler: backupScheduler?.status?.() ?? null,
      memberSyncScheduler: memberSyncScheduler?.status?.() ?? null,
      groups,
    });
  });

  // ---- settings / tokens ----
  r.get('/api/settings', authenticated, async (ctx) => {
    sendJson(ctx.res, 200, {
      apiToken: ctx.session.user.role === 'owner' ? ensureApiToken(store) : null,
      pollIntervalSeconds: Math.round(monitor.pollIntervalMs / 1000),
      passwordFromEnvironment: Boolean(config.adminPassword),
      defaults: DEFAULT_POLICY,
    });
  });

  r.post('/api/settings/token/rotate', authenticated, ownerOnly, csrfGuard, async (ctx) => {
    const token = `rb_${randomToken(24)}`;
    store.setSetting('api.token', token);
    sendJson(ctx.res, 200, { apiToken: token });
  });

  r.post('/api/settings/test-webhook', authenticated, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const group = freshGroup(body.groupId);
    const result = await maybeNotify({
      group: { ...group, webhookUrl: body.webhookUrl ?? group.webhookUrl, policy: { notifyWebhook: true } },
      alert: { severity: 'info', title: 'Revert Bot test notification', detail: 'If you can read this, the webhook works.' },
      logger,
    });
    sendJson(ctx.res, result.ok ? 200 : 422, result);
  });

  r.post('/api/settings/poll-interval', authenticated, csrfGuard, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const seconds = Number(body.seconds);
    if (!Number.isFinite(seconds) || seconds < 10) throw new HttpError(400, 'Interval must be at least 10 seconds');
    const interval = Math.round(seconds);
    store.setSetting('monitor.poll_interval_seconds', interval);
    monitor.start(interval);
    sendJson(ctx.res, 200, { ok: true, intervalSeconds: Math.round(monitor.pollIntervalMs / 1000) });
  });

  // ---- public bot API (bearer token) ----
  const botAuth = async (ctx, next) => {
    const header = ctx.req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : ctx.req.headers['x-api-token'];
    const scoped = store.getApiTokenBySecret(token);
    if (scoped) {
      if (scoped.revoked_at) throw new HttpError(401, 'API token has been revoked');
      if (scoped.expires_at && Date.parse(scoped.expires_at) <= Date.now()) throw new HttpError(401, 'API token has expired');
      const requiredScope = ['GET', 'HEAD'].includes(ctx.method) ? 'read' : 'write';
      if (!scoped.scopes.includes(requiredScope)) throw new HttpError(403, 'API token is missing the ' + requiredScope + ' scope');
      const groupMatch = /^\/api\/bot\/groups\/(\d+)(?:\/|$)/.exec(ctx.pathname);
      if (groupMatch && !scoped.groupIds.includes(Number(groupMatch[1]))) {
        throw new HttpError(403, 'API token is not authorized for this group');
      }
      ctx.apiToken = { id: scoped.id, name: scoped.name, scopes: scoped.scopes, groupIds: scoped.groupIds };
      ctx.roleOwner = 'api-token:' + scoped.id;
      store.touchApiToken(scoped.id);
      return next();
    }
    if (!apiTokenMatches(store, token)) throw new HttpError(401, 'Invalid API token');
    ctx.apiToken = null; // Legacy unrestricted token; retained for existing integrations.
    ctx.roleOwner = 'legacy-bot:' + createHash('sha256').update(String(token)).digest('hex');
    return next();
  };

  r.get('/api/bot/groups', botAuth, async (ctx) => {
    const allowed = ctx.apiToken ? store.listGroups().filter((group) => ctx.apiToken.groupIds.includes(group.id)) : store.listGroups();
    sendJson(ctx.res, 200, allowed.map((g) => ({ id: g.id, name: g.name, mode: g.policy.mode })));
  });

  r.get('/api/bot/groups/:id/members/:userId/roles', botAuth, async (ctx) => {
    sendJson(ctx.res, 200, await readMemberRoles(freshGroup(ctx.params.id), ctx.params.userId));
  });
  r.get('/api/bot/groups/:id/roles', botAuth, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    sendJson(ctx.res, 200, group.roles.map(({ id, name, rank }) => ({ id, name, rank })));
  });
  r.get('/api/bot/groups/:id/audit', botAuth, async (ctx) => {
    const group = freshGroup(ctx.params.id);
    const limit = Math.min(100, Math.max(1, Number(ctx.query.get('limit')) || 50));
    const offset = Math.min(10000, Math.max(0, Number(ctx.query.get('offset')) || 0));
    const { rows, total } = store.listActions(group.id, { limit: Math.floor(limit), offset: Math.floor(offset), actorId: ctx.query.get('actorId') || undefined, actionType: ctx.query.get('actionType') || undefined });
    // Return only the curated columns, never raw payloads or credentials.
    sendJson(ctx.res, 200, { total, actions: rows.map(({ id, action_type, actor_id, actor_name, target_id, target_name, old_role_name, new_role_name, description, created_at, revert_status }) => ({ id, action_type, actor_id, actor_name, target_id, target_name, old_role_name, new_role_name, description, created_at, revert_status })) });
  });
  r.post('/api/bot/groups/:id/role-operations/preview', botAuth, async (ctx) => {
    sendJson(ctx.res, 200, await roleOperations.preview(freshGroup(ctx.params.id), ctx.roleOwner, await readJsonBody(ctx.req)));
  });
  r.post('/api/bot/groups/:id/role-operations/execute', botAuth, async (ctx) => {
    sendJson(ctx.res, 200, await roleOperations.execute(freshGroup(ctx.params.id), ctx.roleOwner, await readJsonBody(ctx.req)));
  });

  r.post('/api/bot/rank', botAuth, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const group = freshGroup(body.groupId);
    if (ctx.apiToken && !ctx.apiToken.groupIds.includes(group.id)) throw new HttpError(403, 'API token is not authorized for this group');
    const role = resolveRole(group, body);
    if (!role) throw new HttpError(400, 'Unknown role');
    const user = await resolveUser({ userId: body.userId, username: body.username });
    if (!user) throw new HttpError(404, 'User not found');
    if (group.policy.watchTargetIds.map(Number).includes(Number(user.userId))) throw new HttpError(403, 'User is on the watch list');
    const api = new GroupApi(group);
    const membership = await api.findMembership(user.userId).catch(() => null);
    await api.setRank(user.userId, role, { membership });
    store.upsertMembers(group.id, [{ userId: user.userId, username: user.username, roleId: role.id, roleName: role.name, rank: role.rank }]);
    sendJson(ctx.res, 200, { ok: true, user, role: role.name });
  });

  return r;
}

function readFilters(ctx) {
  const filters = {};
  if (ctx.query.get('actionType')) filters.actionType = ctx.query.get('actionType');
  if (ctx.query.get('actorId')) filters.actorId = ctx.query.get('actorId');
  if (ctx.query.get('targetId')) filters.targetId = ctx.query.get('targetId');
  if (ctx.query.get('flagged') !== null) filters.flagged = ctx.query.get('flagged');
  if (ctx.query.get('days')) filters.since = new Date(Date.now() - Number(ctx.query.get('days')) * 86_400_000).toISOString();
  if (ctx.query.get('search')) filters.search = ctx.query.get('search');
  return filters;
}

function resolveRole(group, body) {
  const roles = group.roles ?? [];
  if (body.roleId !== undefined && body.roleId !== null) {
    return roles.find((role) => Number(role.id) === Number(body.roleId)) ?? null;
  }
  if (body.rank !== undefined && body.rank !== null) {
    return roles.find((role) => Number(role.rank) === Number(body.rank)) ?? null;
  }
  if (body.role) {
    return roles.find((role) => role.name.toLowerCase() === String(body.role).toLowerCase()) ?? null;
  }
  return null;
}

/**
 * Accepts either a bare id/username or an object. Returns null for junk so the
 * caller can report per-entry errors instead of failing the whole batch.
 */
function normalizeUserInput(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? { userId: raw } : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return { userId: Number(trimmed) };
    if (/^[A-Za-z0-9_]{3,20}$/.test(trimmed)) return { username: trimmed };
    return null;
  }
  if (typeof raw === 'object') {
    const id = Number(raw.userId ?? raw.id);
    if (Number.isInteger(id) && id > 0) return { userId: id };
    if (raw.username && typeof raw.username === 'string') return { username: raw.username.trim() };
  }
  return null;
}

function sanitizePolicy(input) {
  const policy = {};
  const numeric = ['windowMinutes', 'massRankThreshold', 'massKickThreshold', 'massJoinThreshold', 'rankJumpThreshold', 'protectedRank'];
  for (const key of numeric) {
    if (input[key] !== undefined && Number.isFinite(Number(input[key]))) policy[key] = Number(input[key]);
  }
  if (input.mode !== undefined) {
    if (!['off', 'alert', 'revert'].includes(input.mode)) throw new HttpError(400, 'mode must be off, alert or revert');
    policy.mode = input.mode;
  }
  for (const key of ['autoRevertRanks', 'autoRevertKicks', 'rejoinKicked', 'notifyWebhook', 'dryRun']) {
    if (input[key] !== undefined) policy[key] = Boolean(input[key]);
  }
  if (input.joinGate !== undefined) {
    const gate = {};
    const gateNumbers = ['minAccountAgeDays', 'windowMinutes', 'protectedRank'];
    for (const key of gateNumbers) {
      if (input.joinGate[key] !== undefined && Number.isFinite(Number(input.joinGate[key]))) {
        gate[key] = Math.max(0, Number(input.joinGate[key]));
      }
    }
    for (const key of ['enabled', 'requireJoinRequest', 'flagBanned', 'dryRun']) {
      if (input.joinGate[key] !== undefined) gate[key] = Boolean(input.joinGate[key]);
    }
    policy.joinGate = gate;
  }
  for (const key of ['trustedActorIds', 'watchTargetIds']) {
    if (input[key] !== undefined) {
      policy[key] = (Array.isArray(input[key]) ? input[key] : String(input[key]).split(/[,\s]+/))
        .map((v) => Number(v))
        .filter((v) => Number.isInteger(v) && v > 0);
    }
  }
  return policy;
}
