// Operator-reviewed, additive role recovery. Audit pages are kept separate
// from the monitor so importing history can never trigger auto-remediation.
import { randomToken } from './util.js';
import { GroupApi } from './roblox/client.js';
import { HttpError } from './http/router.js';

const TTL = 15 * 60_000;
const BATCH = 25;
const MAX_SESSIONS = 30;
const positiveId = (x) => Number.isSafeInteger(Number(x)) && Number(x) > 0;

export class IncidentRecovery {
  constructor(store) { this.store = store; this.sessions = new Map(); }
  prune() {
    for (const [key, value] of this.sessions) if (value.expires < Date.now()) this.sessions.delete(key);
  }
  get(token, groupId, owner) {
    this.prune();
    const s = this.sessions.get(token);
    if (!s || s.groupId !== groupId || s.owner !== owner) throw new HttpError(404, 'Recovery session expired; search again');
    return s;
  }
  async search(group, owner, { actorId, since, until }) {
    if (!positiveId(actorId)) throw new HttpError(400, 'Enter the actor’s numeric Roblox user ID');
    const from = Date.parse(since), to = Date.parse(until);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw new HttpError(400, 'Enter a valid start and end time');
    if (!group.apiKey && !group.cookie) throw new HttpError(400, 'Audit history requires an Open Cloud API key or Roblox cookie. OAuth authorization alone does not authenticate this legacy audit endpoint.');
    this.prune();
    if (this.sessions.size >= MAX_SESSIONS) throw new HttpError(429, 'Too many recovery sessions; try again later');
    const s = { groupId: group.id, owner, actorId: Number(actorId), from, to, expires: Date.now() + TTL, cursor: null, entries: [], processed: new Set() };
    const { roles, usedPublicFallback } = await new GroupApi(group, { store: this.store }).getReadableRoles();
    if (!roles.length) throw new HttpError(400, 'Could not retrieve group roles');
    s.readOnly = usedPublicFallback || (!group.apiKey && !group.oauthRefreshToken && !group.oauthAccessToken);
    s.useCookieForAudit = usedPublicFallback;
    if (!usedPublicFallback) this.store.replaceRoles(group.id, roles);
    const page = await this.loadPage(group, s);
    const token = randomToken(24);
    this.sessions.set(token, s);
    return { token, canRestoreRoles: !s.readOnly, roles: roles.map(({ id, name, rank }) => ({ id, name, rank })), ...page };
  }
  async loadPage(group, s) {
    if (s.busy) throw new HttpError(409, 'Recovery is already running');
    s.busy = true;
    try {
      const auditGroup = s.useCookieForAudit ? { ...group, apiKey: null } : group;
      const page = await new GroupApi(auditGroup, { store: this.store }).fetchAuditLog({ limit: 100, cursor: s.cursor, userId: s.actorId, sortOrder: 'Desc' });
      // Never infer target users from display names, or trust server-side actor filtering alone.
      s.entries = page.entries.filter((e) => {
        const actualTime = Date.parse(e.raw?.created ?? e.raw?.Created ?? e.raw?.createdAt);
        return e.actorId === s.actorId && Number.isFinite(actualTime) && actualTime >= s.from && actualTime <= s.to;
      });
      // Persist only the matched entries. They are read-only history, not actions to execute.
      this.store.archiveIncidentActions(group.id, s.entries);
      s.cursor = page.next;
      s.preview = null;
      s.expires = Date.now() + TTL;
      return { entries: s.entries.map((e, index) => ({ index, targetId: e.targetId, targetName: e.targetName, actorId: e.actorId, actionType: e.actionType, description: e.description, details: e.raw?.description ?? null, createdAt: e.createdAt, processed: s.processed.has(`${e.targetId}`) })), hasNext: Boolean(s.cursor) };
    } finally { s.busy = false; }
  }
  async next(group, owner, token) {
    const s = this.get(token, group.id, owner);
    if (!s.cursor) throw new HttpError(400, 'No more pages');
    return this.loadPage(group, s);
  }
  preview(group, owner, token, { indexes, roleId }) {
    const s = this.get(token, group.id, owner);
    if (s.busy) throw new HttpError(409, 'Recovery is already running');
    if (s.readOnly || (!group.apiKey && !group.oauthRefreshToken && !group.oauthAccessToken)) throw new HttpError(400, 'Add a valid Open Cloud API key or OAuth authorization and search again to preview additive role recovery; cookie-only searches are read-only');
    if (!Array.isArray(indexes) || !indexes.length || indexes.length > BATCH || new Set(indexes).size !== indexes.length || indexes.some((i) => !Number.isInteger(i) || i < 0 || i >= s.entries.length)) throw new HttpError(400, `Select 1–${BATCH} entries from this page`);
    const role = this.store.listRoles(group.id).find((r) => r.role_id === Number(roleId));
    if (!role || role.rank <= 1 || role.rank >= 255) throw new HttpError(400, 'Choose an assignable role');
    const selected = indexes.map((i) => s.entries[i]);
    if (selected.some((e) => !positiveId(e.targetId) || s.processed.has(`${e.targetId}`) || group.policy.watchTargetIds.map(Number).includes(Number(e.targetId)))) throw new HttpError(400, 'A selected target is missing, protected, or already processed');
    if (new Set(selected.map((e) => e.targetId)).size !== selected.length) throw new HttpError(400, 'Select only one entry per target');
    const previewId = randomToken(24);
    s.preview = { id: previewId, roleId: role.role_id, roleName: role.name, entries: selected, expires: Date.now() + 5 * 60_000 };
    return { previewId, role: { id: role.role_id, name: role.name }, entries: selected.map((e) => ({ targetId: e.targetId, targetName: e.targetName, actionType: e.actionType, description: e.description, details: e.raw?.description ?? null, createdAt: e.createdAt })) };
  }
  async execute(group, owner, token, { previewId, confirmation }) {
    const s = this.get(token, group.id, owner);
    if (s.busy) throw new HttpError(409, 'Recovery is already running');
    if (s.readOnly || (!group.apiKey && !group.oauthRefreshToken && !group.oauthAccessToken)) { s.preview = null; throw new HttpError(400, 'Add an Open Cloud API key or OAuth authorization to restore roles; no change was made'); }
    const plan = s.preview;
    if (!plan || plan.id !== previewId || plan.expires < Date.now() || confirmation !== 'RESTORE') throw new HttpError(400, 'Preview expired or confirmation missing');
    s.preview = null; // single-use, even if a request is repeated
    s.busy = true;
    const results = [];
    try {
      const api = new GroupApi(group, { store: this.store });
      const currentRoles = await api.getRoles();
      if (!currentRoles.some((r) => r.id === plan.roleId && r.name === plan.roleName && r.rank > 1 && r.rank < 255)) throw new HttpError(409, 'Role changed or disappeared; search and review again');
      // Look up each selected user by filter; never guess membership IDs.
      const memberships = await api.findMemberships(plan.entries.map((e) => e.targetId));
      for (const e of plan.entries) {
        let result;
        try {
          if (group.policy.watchTargetIds.map(Number).includes(Number(e.targetId))) throw new Error('Target is protected');
          const membership = memberships.get(Number(e.targetId));
          if (!membership) throw new Error('Membership not found in the filtered lookup; no change made');
          await api.assignRole(membership, plan.roleId);
          result = { targetId: e.targetId, targetName: e.targetName, status: 'success', message: `Assigned ${plan.roleName}` };
          s.processed.add(`${e.targetId}`);
        } catch (err) {
          result = { targetId: e.targetId, targetName: e.targetName, status: 'failed', message: `${err.message}. If the request timed out, verify on Roblox before retrying.` };
        }
        this.store.addRevert({ groupId: group.id, actionId: null, kind: 'incident-role-assignment', targetUserId: e.targetId, targetName: e.targetName, toRole: plan.roleName, status: result.status, message: `${result.message} (audit: ${e.actionType}, ${e.createdAt}, actor ${s.actorId})`, automated: false });
        results.push(result);
      }
      return { results };
    } finally { s.busy = false; }
  }
}
