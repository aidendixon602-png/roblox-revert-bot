// Thin, polite HTTP client for Roblox's public + Open Cloud group APIs.
//
// Auth modes:
//   * public      – no credentials, read-only group info/roles/members
//   * apiKey      – Roblox Open Cloud API key ("x-api-key"), required for
//                   group writes on apis.roblox.com and the audit log
//   * cookie      – .ROBLOSECURITY value for legacy audit and legacy actions
//                   (including kick/rejoin); additive roles require Open Cloud
import { config } from '../config.js';
import { sleep } from '../util.js';

export class RobloxError extends Error {
  constructor(message, { status, code, body, url } = {}) {
    super(message);
    this.name = 'RobloxError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.url = url;
  }
}

const PER_HOST_GAP_MS = 110;
const MAX_CONCURRENT = 4;

const hostState = new Map();
const inflight = new Set();

function throttle(host) {
  let state = hostState.get(host);
  if (!state) {
    state = { nextAt: 0, active: 0, queue: Promise.resolve() };
    hostState.set(host, state);
  }
  return state;
}

async function acquire(host) {
  const state = throttle(host);
  const run = state.queue.then(async () => {
    while (state.active >= MAX_CONCURRENT) await sleep(25);
    const wait = state.nextAt - Date.now();
    if (wait > 0) await sleep(wait);
    state.nextAt = Date.now() + PER_HOST_GAP_MS;
    state.active += 1;
  });
  state.queue = run.catch(() => {});
  await run;
  return () => {
    state.active -= 1;
  };
}

function cookieHeader(cookie) {
  const value = String(cookie).trim();
  if (!value) return '';
  // Accept either the raw token or a full ".ROBLOSECURITY=..." string.
  return value.startsWith('.ROBLOSECURITY=') ? value : `.ROBLOSECURITY=${value}`;
}

/**
 * Perform a Roblox API request with per-host throttling, retries and a
 * translation of Roblox's error bodies into readable messages.
 */
export async function request(url, options = {}) {
  const { method = 'GET', body, form, apiKey, cookie, oauthAccessToken, retries = 3, accept = 'application/json' } = options;
  const host = new URL(url).host;
  const headers = {
    Accept: accept,
    'User-Agent': config.userAgent,
  };
  if (form !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  else if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (apiKey) headers['x-api-key'] = apiKey;
  if (oauthAccessToken) headers.Authorization = 'Bearer ' + oauthAccessToken;
  if (cookie) headers.Cookie = cookieHeader(cookie);
  const payload = form !== undefined
    ? (form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString())
    : body === undefined ? undefined : JSON.stringify(body);

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const release = await acquire(host);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      release();
      lastError = new RobloxError(`Network error talking to ${host}: ${err.message}`, { url });
      if (attempt < retries) {
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw lastError;
    }
    release();

    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; }
    catch { data = text; }

    if (response.ok) return data;
    const status = response.status;
    const message = extractRobloxError(data, status);
    const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
    lastError = new RobloxError(message, { status, code: data?.code, body: data, url });
    if (!retryable || attempt === retries) throw lastError;
    const retryAfter = Number(response.headers.get('retry-after'));
    const backoff = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
    await sleep(Math.min(backoff, 15_000));
  }
  throw lastError ?? new RobloxError('Unknown Roblox error', { url });
}

function extractRobloxError(data, status) {
  if (typeof data === 'string' && data.trim()) return `${data.trim().slice(0, 300)} (HTTP ${status})`;
  if (data && typeof data === 'object') {
    const parts = [data.message, data.error, data.errorMessage, data.details || data.errors?.[0]?.message]
      .flat()
      .filter(Boolean);
    if (parts.length) {
      const code = data.code !== undefined ? ` [${data.code}]` : '';
      return `${parts.join(' — ')}${code} (HTTP ${status})`;
    }
  }
  return `Roblox returned HTTP ${status}`;
}

// ---------------------------------------------------------------------------
// Audit log parsing
// ---------------------------------------------------------------------------

const ID_KEYS = ['TargetId', 'UserId', 'TargetUserId', 'MemberId', 'userid'];
const NAME_KEYS = ['TargetName', 'UserName', 'Username', 'TargetUserName', 'MemberName'];
const OLD_ROLE_KEYS = ['OldRoleName', 'OldRoleSetName', 'PreviousRoleName', 'OldRole'];
const NEW_ROLE_KEYS = ['NewRoleName', 'NewRoleSetName', 'RoleName', 'NewRole'];
const OLD_ROLE_ID_KEYS = ['OldRoleId', 'OldRoleSetId', 'PreviousRoleId'];
const NEW_ROLE_ID_KEYS = ['NewRoleId', 'NewRoleSetId', 'RoleId'];
const JOINED_KEYS = ['TargetJoinedAt', 'JoinedAt', 'MemberJoinDate'];

function pick(desc, keys) {
  for (const key of keys) {
    if (desc[key] !== undefined && desc[key] !== null && desc[key] !== '') return desc[key];
  }
  return undefined;
}

function asId(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  const match = /(\d+)\s*$/.exec(String(value));
  return match ? Number(match[1]) : undefined;
}

export function normalizeAuditEntry(raw) {
  const actorUser = raw.actor?.user ?? raw.actor?.User ?? null;
  const actorGroup = raw.actor?.group ?? raw.actor?.Group ?? null;
  const desc = { ...(raw.description ?? {}) };
  // Older responses nest the description under "description"/"Description".
  if (raw.Description && typeof raw.Description === 'object') Object.assign(desc, raw.Description);
  const created = raw.created ?? raw.Created ?? raw.createdAt;
  const parsed = created ? new Date(created) : new Date();
  const createdAt = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();

  const targetId = asId(pick(desc, ID_KEYS)) ?? asId(raw.targetId) ?? asId(raw.TargetId);
  const targetName = pick(desc, NAME_KEYS) ?? raw.targetName ?? null;
  const oldRoleName = pick(desc, OLD_ROLE_KEYS) ?? null;
  const newRoleName = pick(desc, NEW_ROLE_KEYS) ?? null;
  const joined = pick(desc, JOINED_KEYS);

  return {
    actionType: raw.actionType ?? raw.ActionType ?? 'Unknown',
    actorId: asId(actorUser?.userId ?? actorUser?.UserId) ?? asId(raw.actorId) ?? null,
    actorName: actorUser?.username ?? actorUser?.Username ?? actorGroup?.name ?? null,
    targetId: targetId ?? null,
    targetName,
    oldRoleId: asId(pick(desc, OLD_ROLE_ID_KEYS)) ?? null,
    oldRoleName,
    newRoleId: asId(pick(desc, NEW_ROLE_ID_KEYS)) ?? null,
    newRoleName,
    joinedAt: joined ? new Date(joined).toISOString() : null,
    description: humanizeDescription(raw.description ?? desc, {
      actionType: raw.actionType,
      actorName: actorUser?.username ?? null,
      targetName,
      oldRoleName,
      newRoleName,
    }),
    createdAt,
    raw,
  };
}

const ACTION_LABELS = {
  ChangeRank: 'changed rank',
  RemoveMember: 'removed member',
  AcceptJoinRequest: 'accepted join request',
  DeclineJoinRequest: 'declined join request',
  JoinGroup: 'joined group',
  LeaveGroup: 'left group',
  BanMember: 'banned member',
  UnbanMember: 'unbanned member',
  AssignRole: 'assigned role',
  UnassignRole: 'unassigned role',
  UpdateRolesetRank: 'edited role rank',
  UpdateRolesetData: 'edited role',
  CreateRoleset: 'created role',
  DeleteRoleset: 'deleted role',
};

export function humanizeDescription(desc, ctx = {}) {
  const parts = [];
  if (ctx.oldRoleName && ctx.newRoleName) parts.push(`${ctx.oldRoleName} → ${ctx.newRoleName}`);
  else if (ctx.newRoleName) parts.push(ctx.newRoleName);
  else if (ctx.oldRoleName) parts.push(ctx.oldRoleName);
  if (desc && typeof desc === 'object') {
    for (const [key, value] of Object.entries(desc)) {
      if (typeof value === 'string' && value.length > 0 && value.length < 120 && !parts.includes(value)) {
        parts.push(`${key}: ${value}`);
      }
    }
  }
  return parts.join(' · ') || ACTION_LABELS[ctx.actionType] || '';
}

export function actionLabel(actionType) {
  return ACTION_LABELS[actionType] ?? actionType;
}

// ---------------------------------------------------------------------------
// Group API
// ---------------------------------------------------------------------------

export class GroupApi {
  constructor(group, { store = null, forceCredentialCheck = false } = {}) {
    this.groupId = Number(group.id);
    this.apiKey = group.apiKey || null;
    this.cookie = group.cookie || null;
    this.apiKeyInvalid = !forceCredentialCheck && group.apiKeyStatus === 'invalid';
    this.cookieInvalid = !forceCredentialCheck && group.cookieStatus === 'invalid';
    this.oauthAccessToken = group.oauthAccessToken || null;
    this.oauthRefreshToken = group.oauthRefreshToken || null;
    this.oauthAccessExpiresAt = group.oauthAccessExpiresAt || null;
    this.oauthStatus = group.oauthStatus || 'not_configured';
    this.store = store;
    this._oauthRefreshPromise = null;
    this.base = config.baseUrls;
  }

  get canWriteCloud() {
    return Boolean(this.apiKey || this.oauthAccessToken || this.oauthRefreshToken);
  }

  get canCookie() {
    return Boolean(this.cookie && !this.cookieInvalid);
  }

  async getOAuthAccessToken({ forceRefresh = false } = {}) {
    const expires = Date.parse(this.oauthAccessExpiresAt ?? '');
    if (!forceRefresh && this.oauthAccessToken && Number.isFinite(expires) && expires - Date.now() > 90_000) {
      return this.oauthAccessToken;
    }
    if (['manual_required', 'refresh_uncertain'].includes(this.oauthStatus)) {
      throw new RobloxError('Roblox OAuth authorization needs manual attention before it can be refreshed again.', { status: 401, code: 'oauth_manual_required' });
    }
    if (!this.oauthRefreshToken) {
      if (this.oauthAccessToken && (!Number.isFinite(expires) || expires > Date.now())) return this.oauthAccessToken;
      return null;
    }
    if (!config.robloxOAuthClientId || !config.robloxOAuthClientSecret) {
      this.markOAuthState('manual_required', 'OAuth refresh credentials are not configured. Set ROBLOX_OAUTH_CLIENT_ID and ROBLOX_OAUTH_CLIENT_SECRET.');
      throw new RobloxError('Roblox OAuth refresh requires ROBLOX_OAUTH_CLIENT_ID and ROBLOX_OAUTH_CLIENT_SECRET.', { status: 401, code: 'oauth_client_missing' });
    }
    if (this._oauthRefreshPromise) return this._oauthRefreshPromise;
    this._oauthRefreshPromise = (async () => {
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.oauthRefreshToken,
        client_id: config.robloxOAuthClientId,
        client_secret: config.robloxOAuthClientSecret,
      });
      let data;
      try {
        // Refresh tokens are single-use. Never auto-retry an ambiguous refresh request.
        data = await request(`${this.base.apis}/oauth/v1/token`, { method: 'POST', form, retries: 0 });
      } catch (err) {
        const status = err.status === 400 || err.status === 401 ? 'manual_required' : 'refresh_uncertain';
        this.markOAuthState(status, status === 'manual_required'
          ? 'Roblox rejected the refresh token. Reauthorization is required.'
          : 'OAuth refresh could not be confirmed. The single-use refresh token may have rotated; verify authorization before retrying.');
        throw err;
      }
      if (!data?.access_token || !data?.refresh_token || !Number.isFinite(Number(data.expires_in))) {
        this.markOAuthState('manual_required', 'Roblox returned an incomplete token refresh response. Reauthorization is required.');
        throw new RobloxError('Roblox OAuth refresh returned an incomplete token response.', { status: 502, code: 'oauth_invalid_response' });
      }
      this.oauthAccessToken = data.access_token;
      this.oauthRefreshToken = data.refresh_token;
      this.oauthAccessExpiresAt = new Date(Date.now() + Number(data.expires_in) * 1000).toISOString();
      if (this.store) {
        this.store.upsertGroup({
          id: this.groupId,
          oauthAccessToken: this.oauthAccessToken,
          oauthRefreshToken: this.oauthRefreshToken,
          oauthAccessExpiresAt: this.oauthAccessExpiresAt,
        });
      }
      this.markOAuthState('valid', 'OAuth access token refreshed successfully.');
      return this.oauthAccessToken;
    })().finally(() => { this._oauthRefreshPromise = null; });
    return this._oauthRefreshPromise;
  }

  markOAuthState(status, detail) {
    this.oauthStatus = status;
    this.store?.updateGroupState(this.groupId, {
      oauthStatus: status,
      authStatus: status === 'manual_required' ? 'manual_required' : undefined,
      authDetail: detail,
      lastAuthCheckedAt: new Date().toISOString(),
    });
  }

  async cloudRequest(url, options = {}) {
    if (this.apiKey && !this.apiKeyInvalid) {
      try {
        return await request(url, { ...options, apiKey: this.apiKey });
      } catch (err) {
        if (![401, 403].includes(err.status) || (!this.oauthRefreshToken && !this.oauthAccessToken)) {
          this.apiKeyInvalid = [401, 403].includes(err.status);
          if (this.apiKeyInvalid) this.store?.updateGroupState(this.groupId, { apiKeyStatus: 'invalid', authStatus: 'manual_required', authDetail: 'Open Cloud API key was rejected by Roblox.' });
          throw err;
        }
        this.apiKeyInvalid = true;
        this.store?.updateGroupState(this.groupId, {
          apiKeyStatus: 'invalid',
          authStatus: 'degraded',
          authDetail: 'Open Cloud API key was rejected. Trying the configured OAuth authorization.',
          lastAuthCheckedAt: new Date().toISOString(),
        });
      }
    }
    const accessToken = await this.getOAuthAccessToken();
    if (!accessToken) {
      throw new RobloxError('No valid Open Cloud API key or refreshable OAuth authorization is configured.', { status: 401 });
    }
    try {
      return await request(url, { ...options, oauthAccessToken: accessToken });
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        this.markOAuthState('manual_required', 'Roblox rejected the OAuth access token. Reauthorization is required.');
      }
      throw err;
    }
  }

  /** Public, no-auth group info. */
  async getGroupInfo() {
    return request(`${this.base.groups}/v1/groups/${this.groupId}`);
  }

  /** Roles via Open Cloud (falls back to public endpoint). */
  async getRoles() {
    if (this.canWriteCloud) {
      const roles = [];
      let pageToken;
      do {
        const url = new URL(`${this.base.apis}/cloud/v2/groups/${this.groupId}/roles`);
        url.searchParams.set('maxPageSize', '50');
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const page = await this.cloudRequest(url.toString());
        for (const role of page?.groupRoles ?? []) {
          roles.push({
            id: asId(role.id),
            name: role.displayName ?? role.name,
            rank: role.rank,
            description: role.description ?? null,
            memberCount: role.memberCount ?? null,
            permissions: role.permissions ?? null,
          });
        }
        pageToken = page?.nextPageToken;
      } while (pageToken);
      if (roles.length) return roles;
    }
    const data = await request(`${this.base.groups}/v1/groups/${this.groupId}/roles`);
    return (data?.roles ?? []).map((role) => ({
      id: role.id,
      name: role.name,
      rank: role.rank,
      description: role.description ?? null,
      memberCount: role.memberCount ?? null,
    }));
  }

  /** Read-only fallback for a rejected Open Cloud key when a cookie is available.
   * This may omit private roles; never use it to authorize role writes. */
  async getReadableRoles() {
    try {
      const roles = await this.getRoles();
      return { roles, usedPublicFallback: !this.canWriteCloud, apiKeyRejected: Boolean(this.apiKeyInvalid) };
    } catch (err) {
      if ((!this.apiKey && !this.oauthRefreshToken && !this.oauthAccessToken) || !this.canCookie || ![401, 403].includes(err.status)) throw err;
      const roles = await new GroupApi({ id: this.groupId }).getRoles();
      return { roles, usedPublicFallback: true, apiKeyRejected: Boolean(this.apiKeyInvalid) };
    }
  }

  /** Member directory via the public endpoint (paginated). */
  async listMembersPage(cursor) {
    const url = new URL(`${this.base.groups}/v1/groups/${this.groupId}/users`);
    url.searchParams.set('limit', '100');
    url.searchParams.set('sortOrder', 'Desc');
    if (cursor) url.searchParams.set('cursor', cursor);
    const data = await request(url.toString());
    if (!data || typeof data !== 'object' || !Array.isArray(data.data)) {
      throw new RobloxError('Roblox returned an incomplete member-list response; the page was not imported.', { status: 502, code: 'invalid_member_page' });
    }
    if (data.nextPageCursor !== undefined && data.nextPageCursor !== null && typeof data.nextPageCursor !== 'string') {
      throw new RobloxError('Roblox returned an invalid member-list cursor.', { status: 502, code: 'invalid_member_cursor' });
    }
    return {
      next: data.nextPageCursor || null,
      members: data.data.map((entry) => ({
        userId: entry.user?.userId,
        username: entry.user?.username,
        displayName: entry.user?.displayName,
        roleId: entry.role?.id,
        roleName: entry.role?.name,
        rank: entry.role?.rank,
      })),
    };
  }

  /** Look up an Open Cloud membership by user, preserving its opaque resource ID. */
  async findMembership(userId) {
    if (!this.canWriteCloud) return null;
    const memberships = await this.findMemberships([Number(userId)]);
    return memberships.get(Number(userId)) ?? null;
  }

  /** Find memberships by user ID. Never guess the opaque membership resource ID. */
  async findMemberships(userIds) {
    if (!this.canWriteCloud) throw new RobloxError('Open Cloud API key or OAuth authorization required', { status: 401 });
    const found = new Map();
    for (const id of new Set(userIds.map(Number))) {
      const url = new URL(`${this.base.apis}/cloud/v2/groups/${this.groupId}/memberships`);
      url.searchParams.set('maxPageSize', '100');
      url.searchParams.set('filter', `user == 'users/${id}'`);
      const page = await this.cloudRequest(url.toString());
      const match = (page?.groupMemberships ?? []).find((m) => m.user === `users/${id}`);
      if (match) found.set(id, match);
    }
    return found;
  }

  async countCloudMemberships(maxPages = 3) {
    if (!this.canWriteCloud) return null;
    let pageToken;
    let total = 0;
    for (let i = 0; i < maxPages; i += 1) {
      const url = new URL(`${this.base.apis}/cloud/v2/groups/${this.groupId}/memberships`);
      url.searchParams.set('maxPageSize', '100');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const page = await this.cloudRequest(url.toString());
      total += page?.groupMemberships?.length ?? 0;
      pageToken = page?.nextPageToken;
      if (!pageToken) break;
    }
    return { sampled: total, complete: !pageToken };
  }

  /**
   * Set a member's role.
   * Uses Open Cloud when an API key is present, otherwise the legacy cookie endpoint.
   */
  async setRank(userId, role, { membership = null } = {}) {
    const roleId = Number(role.id ?? role.roleId);
    if (this.canWriteCloud) {
      const found = membership ?? await this.findMembership(userId);
      const path = String(found?.path ?? found?.name ?? '');
      if (found?.user !== `users/${Number(userId)}` || !new RegExp(`^groups/${this.groupId}/memberships/[A-Za-z0-9_-]+$`).test(path)) {
        throw new RobloxError('Membership not found or invalid; no rank change made.');
      }
      // Do not retry ambiguous writes or silently fall back to a different credential.
      const data = await this.cloudRequest(`${this.base.apis}/cloud/v2/${path}`, {
        method: 'PATCH',
        body: { role: `groups/${this.groupId}/roles/${roleId}` }, retries: 0,
      });
      return { via: 'cloud', data };
    }
    if (this.canCookie) {
      const data = await request(`${this.base.groups}/v1/groups/${this.groupId}/users/${userId}`, {
        method: 'PATCH',
        cookie: this.cookie,
        body: { roleId }, retries: 0,
      });
      return { via: 'cookie', data };
    }
    throw new RobloxError(
      'No write credentials for this group. Add a Roblox Open Cloud API key (group:write) or a .ROBLOSECURITY cookie.',
      { status: 401 },
    );
  }

  /** Change one role without replacing a member's other roles. */
  async changeRole(membership, roleId, operation) {
    if (!this.canWriteCloud) throw new RobloxError('Role changes require an Open Cloud API key or OAuth authorization.', { status: 401 });
    const path = String(membership?.path ?? membership?.name ?? '');
    if (!new RegExp(`^groups/${this.groupId}/memberships/[A-Za-z0-9_-]+$`).test(path) ||
        !Number.isSafeInteger(Number(roleId)) || Number(roleId) <= 0 || !['add', 'remove'].includes(operation)) {
      throw new RobloxError('Invalid membership, role, or operation; no change made.');
    }
    return this.cloudRequest(`${this.base.apis}/cloud/v2/${path}:${operation === 'add' ? 'assignRole' : 'unassignRole'}`, {
      method: 'POST',
      body: { role: `groups/${this.groupId}/roles/${Number(roleId)}` }, retries: 0,
    });
  }

  async assignRole(membership, roleId) { return this.changeRole(membership, roleId, 'add'); }
  async unassignRole(membership, roleId) { return this.changeRole(membership, roleId, 'remove'); }

  /** Kick a member. Open Cloud has no kick endpoint yet, so a cookie is required. */
  async kick(userId) {
    if (!this.canCookie) {
      throw new RobloxError('Kicking a member requires a valid .ROBLOSECURITY cookie on this group (Roblox has no Open Cloud kick API).', {
        status: 401,
      });
    }
    return request(`${this.base.groups}/v1/groups/${this.groupId}/users/${userId}`, {
      method: 'DELETE',
      cookie: this.cookie,
    });
  }

  /** Accept an already-existing join request (used to restore a kicked member). */
  async acceptJoinRequest(userId) {
    const url = new URL(`${this.base.groups}/v1/groups/${this.groupId}/join-requests/users/${userId}`);
    try {
      return await request(url.toString(), { method: 'POST', cookie: this.cookie, apiKey: this.apiKey ?? undefined });
    } catch (err) {
      if (!this.canWriteCloud) throw err;
      // Try Open Cloud flow: list requests then accept by id.
      const listing = await this.cloudRequest(`${this.base.apis}/cloud/v2/groups/${this.groupId}/join-requests?maxPageSize=100`);
      for (const jr of listing?.groupJoinRequests ?? []) {
        if (asId(jr.user) === Number(userId)) {
          const id = asId(jr.path);
          return this.cloudRequest(`${this.base.apis}/cloud/v2/groups/${this.groupId}/join-requests/${id}:accept`, {
            method: 'POST',
          });
        }
      }
      throw err;
    }
  }

  /** Join requests (Open Cloud when possible). */
  async listJoinRequests() {
    if (this.canWriteCloud) {
      const out = [];
      let pageToken;
      do {
        const url = new URL(`${this.base.apis}/cloud/v2/groups/${this.groupId}/join-requests`);
        url.searchParams.set('maxPageSize', '100');
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const page = await this.cloudRequest(url.toString());
        for (const jr of page?.groupJoinRequests ?? []) {
          out.push({
            id: asId(jr.path),
            userId: asId(jr.user),
            created: jr.createTime ?? null,
          });
        }
        pageToken = page?.nextPageToken;
      } while (pageToken);
      return out;
    }
    if (!this.canCookie) throw new RobloxError('A valid Roblox cookie is required to list legacy join requests.', { status: 401 });
    const data = await request(`${this.base.groups}/v1/groups/${this.groupId}/join-requests?limit=100`, {
      cookie: this.canCookie ? this.cookie : undefined,
    });
    return (data?.data ?? []).map((jr) => ({
      id: jr.requester?.userId,
      userId: jr.requester?.userId,
      created: jr.created ?? null,
    }));
  }

  /**
   * Audit log. Prefers the Open Cloud legacy-groups route (API key capable),
   * then falls back to the cookie-authenticated endpoint.
   */
  async fetchAuditLog({ limit = 100, cursor, actionType, userId, sortOrder = 'Desc' } = {}) {
    const build = (base) => {
      const url = new URL(`${base}/legacy-groups/v1/groups/${this.groupId}/audit-log`);
      url.searchParams.set('limit', String(limit));
      url.searchParams.set('sortOrder', sortOrder);
      if (cursor) url.searchParams.set('cursor', cursor);
      if (actionType) url.searchParams.set('actionType', actionType);
      if (userId) url.searchParams.set('userId', String(userId));
      return url.toString();
    };

    if (this.apiKey && !this.apiKeyInvalid) {
      try {
        const data = await request(build(this.base.apis), { apiKey: this.apiKey });
        this.apiKeyInvalid = false;
        return toAuditPage(data, 'apiKey', false);
      } catch (err) {
        if (![401, 403].includes(err.status)) throw err;
        this.apiKeyInvalid = true;
        this.store?.updateGroupState(this.groupId, {
          apiKeyStatus: 'invalid',
          authStatus: this.cookie ? 'degraded' : 'manual_required',
          authDetail: 'The Open Cloud API key was rejected by Roblox. A cookie fallback may still provide audit reads.',
          lastAuthCheckedAt: new Date().toISOString(),
        });
        if (!this.canCookie) throw err;
      }
    }
    if (this.canCookie) {
      try {
        const data = await request(
          build(this.base.groups).replace('/legacy-groups/v1/groups', '/v1/groups'),
          { cookie: this.cookie },
        );
        return toAuditPage(data, 'cookie', Boolean(this.apiKeyInvalid));
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          this.store?.updateGroupState(this.groupId, {
            cookieStatus: 'invalid',
            authStatus: 'manual_required',
            authDetail: 'Roblox rejected the saved .ROBLOSECURITY cookie. Replace it manually; the cookie cannot be refreshed by the bot.',
            lastAuthCheckedAt: new Date().toISOString(),
          });
        }
        throw err;
      }
    }
    throw new RobloxError(
      'The audit log needs credentials. Add an Open Cloud API key with "group:read" (audit log) or a .ROBLOSECURITY cookie.',
      { status: 401 },
    );
  }
}

/**
 * Roblox only includes JoinGroup / LeaveGroup entries when the action type is
 * requested explicitly — an unfiltered page silently omits them. The monitor
 * uses this to keep join-wave detection honest.
 */
export const JOIN_AUDIT_TYPES = ['JoinGroup', 'LeaveGroup', 'AcceptJoinRequest'];

function toAuditPage(data, authMethod = 'unknown', apiKeyRejected = false) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.data)) {
    throw new RobloxError('Roblox returned an incomplete audit response; the page was not imported.', { status: 502, code: 'invalid_audit_page' });
  }
  if (data.nextPageCursor !== undefined && data.nextPageCursor !== null && typeof data.nextPageCursor !== 'string') {
    throw new RobloxError('Roblox returned an invalid audit cursor; the page was not imported.', { status: 502, code: 'invalid_audit_cursor' });
  }
  const entries = data.data.map((raw) => {
    if (!raw || typeof raw !== 'object') {
      throw new RobloxError('Roblox returned a malformed audit entry; the page was not imported.', { status: 502, code: 'invalid_audit_entry' });
    }
    const created = raw.created ?? raw.Created ?? raw.createdAt;
    if (typeof created !== 'string' || !Number.isFinite(Date.parse(created))) {
      throw new RobloxError('Roblox returned an audit entry without a valid timestamp; the page was not imported.', { status: 502, code: 'invalid_audit_timestamp' });
    }
    return normalizeAuditEntry(raw);
  });
  return {
    entries,
    next: data.nextPageCursor || null,
    previous: data.previousPageCursor || null,
    authMethod,
    apiKeyRejected,
  };
}

// ---------------------------------------------------------------------------
// User lookups (public, unauthenticated)
// ---------------------------------------------------------------------------

export async function lookupUsersByNames(names) {
  if (!names.length) return [];
  return request(`${config.baseUrls.users}/v1/usernames/users`, {
    method: 'POST',
    body: { usernames: names.slice(0, 10), excludeBannedUsers: false },
  });
}

export async function getUserById(userId) {
  return request(`${config.baseUrls.users}/v1/users/${Number(userId)}`);
}

/** Batch lookup, up to 100 ids. Returns a Map keyed by userId. */
export async function getUsersByIds(userIds) {
  const ids = [...new Set(userIds.filter((id) => Number.isInteger(Number(id)) && Number(id) > 0).map(Number))].slice(0, 100);
  if (!ids.length) return new Map();
  const data = await request(`${config.baseUrls.users}/v1/users`, {
    method: 'POST',
    body: { userIds: ids, excludeBannedUsers: false },
  });
  const map = new Map();
  for (const user of data?.data ?? []) map.set(user.id, user);
  return map;
}

export async function getUserThumbnails(userIds, size = '150x150') {
  const ids = userIds.filter(Boolean).slice(0, 100);
  if (!ids.length) return {};
  const url = new URL(`${config.baseUrls.thumbnails}/v1/users/avatar-headshot`);
  url.searchParams.set('userIds', ids.join(','));
  url.searchParams.set('size', size);
  url.searchParams.set('format', 'Png');
  url.searchParams.set('isCircular', 'true');
  const data = await request(url.toString());
  const out = {};
  for (const entry of data?.data ?? []) out[entry.targetId] = entry.imageUrl;
  return out;
}

export async function getGroupIcon(groupId) {
  const url = new URL(`${config.baseUrls.thumbnails}/v1/groups/icons`);
  url.searchParams.set('groupIds', String(Number(groupId)));
  url.searchParams.set('size', '150x150');
  url.searchParams.set('format', 'Png');
  const data = await request(url.toString());
  return data?.data?.[0]?.imageUrl ?? null;
}

export async function resolveUser({ userId, username }) {
  if (userId) {
    try {
      const user = await getUserById(userId);
      return { userId: user.id, username: user.name, displayName: user.displayName };
    } catch {
      return { userId: Number(userId), username: null, displayName: null };
    }
  }
  if (username) {
    const res = await lookupUsersByNames([username]);
    const found = res?.data?.[0];
    if (!found) return null;
    return { userId: found.id, username: found.name, displayName: found.displayName };
  }
  return null;
}
