// Reviewed additive/removal role operations shared by dashboard and bot API.
import { createHash } from 'node:crypto';
import { GroupApi, resolveUser } from './roblox/client.js';
import { HttpError } from './http/router.js';
import { randomToken } from './util.js';

const TTL = 5 * 60_000;
const MAX_PLANS = 100;
const MAX_USERS = 25;
const credentialFingerprint = (group) => createHash('sha256').update(JSON.stringify({ apiKey: group.apiKey ?? null, oauthRefreshToken: group.oauthRefreshToken ?? null, oauthAccessToken: group.oauthAccessToken ?? null })).digest('hex');

function parseUser(raw) {
  if (typeof raw === 'object' && raw !== null) raw = raw.userId ?? raw.username;
  if ((typeof raw === 'number' || typeof raw === 'string') && /^\d+$/.test(String(raw).trim())) {
    const id = Number(raw);
    if (Number.isSafeInteger(id) && id > 0) return { userId: id };
  }
  if (typeof raw === 'string' && /^[A-Za-z0-9_]{3,20}$/.test(raw.trim())) return { username: raw.trim() };
  return null;
}

export class RoleOperations {
  constructor(store) { this.store = store; this.plans = new Map(); }
  prune() { for (const [key, plan] of this.plans) if (plan.expires < Date.now()) this.plans.delete(key); }

  async preview(group, owner, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'A JSON object is required');
    const { operation, users, roleId } = body;
    if (!group.apiKey && !group.oauthRefreshToken && !group.oauthAccessToken) throw new HttpError(400, 'An Open Cloud API key or OAuth authorization is required');
    if (!['add', 'remove'].includes(operation)) throw new HttpError(400, 'operation must be add or remove');
    if (!Array.isArray(users) || !users.length || users.length > MAX_USERS) throw new HttpError(400, `Provide 1–${MAX_USERS} users`);
    if (!Number.isSafeInteger(Number(roleId)) || Number(roleId) <= 0) throw new HttpError(400, 'A numeric roleId is required');
    this.prune();
    if (this.plans.size >= MAX_PLANS) throw new HttpError(429, 'Too many pending previews; try again later');
    const api = new GroupApi(group, { store: this.store });
    const roles = await api.getRoles();
    const role = roles.find((r) => r.id === Number(roleId));
    if (!role || role.rank <= 1 || role.rank >= 255) throw new HttpError(400, 'Role not found or not assignable');
    const seen = new Set();
    const rows = [];
    for (const input of users) {
      const entry = parseUser(input);
      if (!entry) { rows.push({ input, ready: false, reason: 'Invalid user ID or username' }); continue; }
      try {
        const user = await resolveUser(entry);
        if (!user || !Number.isSafeInteger(Number(user.userId)) || Number(user.userId) <= 0) throw new Error('User not found');
        const id = Number(user.userId);
        if (seen.has(id)) throw new Error('Duplicate user');
        seen.add(id);
        if (group.policy.watchTargetIds.map(Number).includes(id)) throw new Error('User is on the watch list');
        const membership = await api.findMembership(id);
        if (!membership) throw new Error('Membership not found');
        rows.push({ userId: id, username: user.username ?? null, ready: true });
      } catch (err) { rows.push({ input: entry.username ?? entry.userId, ready: false, reason: err.message }); }
    }
    const ready = rows.filter((r) => r.ready);
    if (!ready.length) return { previewId: null, operation, role: { id: role.id, name: role.name, rank: role.rank }, entries: rows, expiresAt: null };
    const previewId = randomToken(24);
    const expires = Date.now() + TTL;
    this.plans.set(previewId, { owner, groupId: group.id, keyHash: credentialFingerprint(group), operation, role: { id: role.id, name: role.name, rank: role.rank }, entries: ready, expires });
    return { previewId, operation, role: { id: role.id, name: role.name, rank: role.rank }, entries: rows, expiresAt: new Date(expires).toISOString() };
  }

  async execute(group, owner, body, { approved = false } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'A JSON object is required');
    this.prune();
    const plan = this.plans.get(body.previewId);
    if (!plan || plan.owner !== owner || plan.groupId !== group.id || body.confirmation !== 'APPLY') throw new HttpError(400, 'Preview expired, invalid, or confirmation missing');
    if (plan.entries.length > 1 && !approved) {
      throw new HttpError(403, 'Bulk role changes require a second administrator approval. Submit the operation to the approval queue.');
    }
    this.plans.delete(body.previewId); // consume before any asynchronous work
    if ((!group.apiKey && !group.oauthRefreshToken && !group.oauthAccessToken) || credentialFingerprint(group) !== plan.keyHash) throw new HttpError(409, 'Credentials changed; create a new preview');
    const api = new GroupApi(group);
    const roles = await api.getRoles();
    if (!roles.some((r) => r.id === plan.role.id && r.name === plan.role.name && r.rank === plan.role.rank && r.rank > 1 && r.rank < 255)) {
      throw new HttpError(409, 'Role changed or disappeared; create a new preview');
    }
    const results = [];
    for (const entry of plan.entries) {
      let status, message;
      try {
        const current = this.store.getGroup(group.id);
        if (!current || credentialFingerprint(current) !== credentialFingerprint(group)) throw new Error('Group or credentials changed');
        if (current.policy.watchTargetIds.map(Number).includes(entry.userId)) throw new Error('User is on the watch list');
        const membership = await api.findMembership(entry.userId);
        if (!membership) throw new Error('Membership not found');
        try {
          await api.changeRole(membership, plan.role.id, plan.operation);
        } catch (err) {
          // Roblox might have applied a write even if the response was lost.
          if (!err.status || err.status >= 500) err.outcomeUnknown = true;
          throw err;
        }
        status = 'success'; message = `Role ${plan.operation === 'add' ? 'added' : 'removed'}`;
      } catch (err) {
        status = err.outcomeUnknown ? 'unknown' : 'failed';
        message = err.outcomeUnknown ? `${err.message}. Verify on Roblox before retrying.` : err.message;
      }
      this.store.addRevert({ groupId: group.id, kind: `role-${plan.operation}`, targetUserId: entry.userId, targetName: entry.username, toRole: plan.operation === 'add' ? plan.role.name : null, fromRole: plan.operation === 'remove' ? plan.role.name : null, status, message, automated: false });
      results.push({ userId: entry.userId, username: entry.username, status, message });
    }
    return { operation: plan.operation, role: plan.role, results };
  }
}
