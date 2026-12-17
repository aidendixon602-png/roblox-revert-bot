// Session + admin auth.
//
// Single-admin by default (ADMIN_PASSWORD env var). On first boot without a
// password, a random one is generated and printed to the console.
import { config } from '../config.js';
import { HttpError } from './router.js';
import { hashPassword, verifyPassword, randomToken, hmac, parseCookies, safeEqual } from '../util.js';
import { logger } from '../logger.js';

const SESSION_COOKIE = 'rb_session';
const SESSION_TTL_MS = 7 * 86_400_000;
const sess = new Map(); // token -> { user, expires }
const failures = new Map(); // ip -> { count, until }

export function ensureAdminCredentials(store) {
  let username = store.getSetting('admin.username');
  let passwordHash = store.getSetting('admin.password_hash');
  const version = store.getSetting('admin.version');

  if (!username) {
    username = config.adminUser;
    store.setSetting('admin.username', username);
  }
  if (!passwordHash) {
    const password = config.adminPassword || randomToken(12);
    passwordHash = hashPassword(password);
    store.setSetting('admin.password_hash', passwordHash);
    store.setSetting('admin.version', '1');
    if (!config.adminPassword) {
      logger.warn('─'.repeat(64));
      logger.warn(`Generated admin login:  ${username} / ${password}`);
      logger.warn('Set ADMIN_PASSWORD in .env to choose your own password.');
      logger.warn('─'.repeat(64));
    }
  } else if (version !== '1') {
    store.setSetting('admin.version', '1');
  }
  if (config.adminPassword) {
    // Environment credentials remain the owner bootstrap override.
    if (!verifyPassword(config.adminPassword, passwordHash)) {
      passwordHash = hashPassword(config.adminPassword);
      store.setSetting('admin.password_hash', passwordHash);
    }
    username = config.adminUser;
    store.setSetting('admin.username', username);
  }

  // One-time migration: the legacy administrator becomes the initial Owner.
  let owner = store.listAccounts().find((account) => account.role === 'owner');
  if (!owner) {
    store.createAccount({ username, passwordHash, role: 'owner', active: true });
    store.recordAccessEvent({ action: 'system.owner_account_migrated', targetUsername: username, detail: 'Initial Owner account created from legacy administrator credentials.' });
  } else if (config.adminPassword) {
    store.updateAccount(owner.id, { username: config.adminUser, passwordHash });
  }
}

export function changePassword(store, accountId, currentPassword, newPassword) {
  const account = store.getAccountForAuth(accountId);
  if (!account || !account.active) throw new HttpError(401, 'Account is unavailable');
  if (!verifyPassword(currentPassword, account.password_hash)) throw new HttpError(403, 'Current password is incorrect');
  if (String(newPassword).length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
  const passwordHash = hashPassword(newPassword);
  store.updateAccount(account.id, { passwordHash });
  if (account.role === 'owner') store.setSetting('admin.password_hash', passwordHash);
  store.recordAccessEvent({ actorId: account.id, actorUsername: account.username, action: 'auth.password_changed', targetId: account.id, targetUsername: account.username });
  sess.clear();
}

export function login(store, username, password, ip) {
  const gate = failures.get(ip);
  if (gate && gate.until > Date.now() && gate.count >= 8) {
    throw new HttpError(429, 'Too many failed logins. Try again in a few minutes.');
  }
  const account = store.getAccountForLogin(username);
  const ok = Boolean(account && account.active && verifyPassword(password, account.password_hash));
  if (!ok) {
    const entry = failures.get(ip) ?? { count: 0, until: 0 };
    entry.count += 1;
    entry.until = Date.now() + 5 * 60_000;
    failures.set(ip, entry);
    throw new HttpError(401, 'Invalid username or password');
  }
  failures.delete(ip);
  const token = randomToken(32);
  store.setAccountLastLogin(account.id);
  store.recordAccessEvent({ actorId: account.id, actorUsername: account.username, action: 'auth.login' });
  sess.set(token, { accountId: account.id, expires: Date.now() + SESSION_TTL_MS });
  return { token, user: { id: account.id, username: account.username, role: account.role } };
}

export function logout(token) {
  sess.delete(token);
}

export function revokeAccountSessions(accountId) {
  const id = Number(accountId);
  for (const [token, record] of sess) {
    if (Number(record.accountId) === id) sess.delete(token);
  }
}

export function setSessionCookie(res, token) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (process.env.COOKIE_SECURE === '1') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function getSession(req, store) {
  const cookies = parseCookies(req.headers.cookie ?? '');
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const record = sess.get(token);
  if (!record) return null;
  if (record.expires < Date.now()) {
    sess.delete(token);
    return null;
  }
  const account = store.getAccountForAuth(record.accountId);
  if (!account || !account.active) {
    sess.delete(token);
    return null;
  }
  return {
    token,
    expires: record.expires,
    user: { id: account.id, username: account.username, role: account.role },
  };
}

const ROLE_PERMISSIONS = {
  owner: ['*'],
  administrator: ['view_dashboard', 'view_audit', 'view_incidents', 'manage_groups', 'manage_security', 'manage_members', 'perform_recovery', 'manage_alerts', 'manage_settings', 'manage_incidents', 'request_approval', 'approve_operations'],
  moderator: ['view_dashboard', 'view_audit', 'view_incidents', 'perform_recovery', 'manage_alerts', 'request_approval'],
  auditor: ['view_dashboard', 'view_audit', 'view_incidents'],
};

function requiredPermission(method, pathname) {
  const path = pathname.replace(/\/$/, '') || '/';
  if (path.startsWith('/api/admin/')) return 'manage_accounts';
  if (path === '/api/diagnostics') return 'manage_settings';
  if (path.startsWith('/api/backups')) return 'manage_settings';
  if (path.startsWith('/api/incidents/') && method !== 'GET') return 'manage_incidents';
  if (/^\/api\/groups\/\d+\/approvals$/.test(path)) return 'request_approval';
  if (/^\/api\/approvals\/\d+\/(approve|reject)$/.test(path)) return 'approve_operations';
  if (/^\/api\/approvals\/\d+\/cancel$/.test(path)) return 'request_approval';
  if (path === '/api/settings' || path.startsWith('/api/settings/')) return method === 'GET' ? 'manage_settings' : 'manage_settings';
  if (path === '/api/groups' && method !== 'GET') return 'manage_groups';
  if (/^\/api\/groups\/\d+$/.test(path) && method !== 'GET') return 'manage_groups';
  if (/^\/api\/groups\/\d+\/(sync)$/.test(path)) return 'manage_groups';
  if (/^\/api\/groups\/\d+\/audit\/pull$/.test(path)) return 'manage_security';
  if (/^\/api\/groups\/\d+\/(rank|kick)$/.test(path)) return 'manage_members';
  if (/^\/api\/groups\/\d+\/(panic|revert-actor|join-gate\/run)$/.test(path)) return 'manage_security';
  if (/^\/api\/groups\/\d+\/(role-operations\/(preview|execute))$/.test(path)) return 'manage_members';
  if (/^\/api\/groups\/\d+\/(audit\/\d+\/revert|recovery\/\d+\/restore|recovery\/\d+\/dismiss|incident\/[^/]+\/(preview|execute))$/.test(path)) return 'perform_recovery';
  if (/^\/api\/alerts\/(\d+\/ack|ack-all)$/.test(path)) return 'manage_alerts';
  return null;
}

function hasPermission(user, permission) {
  const grants = ROLE_PERMISSIONS[user?.role] ?? [];
  return grants.includes('*') || grants.includes(permission);
}

export async function requireAuth(ctx, next) {
  const session = getSession(ctx.req, ctx.store);
  if (!session) throw new HttpError(401, 'Not signed in');
  const required = requiredPermission(ctx.method, ctx.pathname);
  if (required && !hasPermission(session.user, required)) {
    throw new HttpError(403, 'Your account does not have permission to perform this action');
  }
  ctx.session = session;
  return next();
}

export async function requireOwner(ctx, next) {
  const session = getSession(ctx.req, ctx.store);
  if (!session) throw new HttpError(401, 'Not signed in');
  if (session.user.role !== 'owner') throw new HttpError(403, 'Owner permission required');
  ctx.session = session;
  return next();
}

/** Middleware: CSRF guard for state-changing requests (SameSite=Lax + header check). */
export async function csrfGuard(ctx, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(ctx.method)) return next();
  const origin = ctx.req.headers.origin;
  const host = ctx.req.headers.host;
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) throw new HttpError(403, 'Cross-origin request blocked');
    } catch {
      throw new HttpError(403, 'Invalid origin');
    }
  }
  return next();
}

// Simple bearer tokens for the bot API (used by external scripts / Discord bots).
export function ensureApiToken(store) {
  let token = store.getSetting('api.token');
  if (!token) {
    token = `rb_${randomToken(24)}`;
    store.setSetting('api.token', token);
  }
  return token;
}

export function apiTokenMatches(store, provided) {
  if (!provided) return false;
  return safeEqual(provided, ensureApiToken(store));
}

export { SESSION_COOKIE, hmac };
