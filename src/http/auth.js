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
    // Env password always wins so container restarts stay predictable.
    if (!verifyPassword(config.adminPassword, passwordHash)) {
      store.setSetting('admin.password_hash', hashPassword(config.adminPassword));
    }
    store.setSetting('admin.username', config.adminUser);
  }
}

export function changePassword(store, currentPassword, newPassword) {
  const hash = store.getSetting('admin.password_hash');
  if (!verifyPassword(currentPassword, hash)) throw new HttpError(403, 'Current password is incorrect');
  if (String(newPassword).length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
  store.setSetting('admin.password_hash', hashPassword(newPassword));
  sess.clear();
}

export function login(store, username, password, ip) {
  const gate = failures.get(ip);
  if (gate && gate.until > Date.now() && gate.count >= 8) {
    throw new HttpError(429, 'Too many failed logins. Try again in a few minutes.');
  }
  const storedUser = store.getSetting('admin.username') ?? config.adminUser;
  const storedHash = store.getSetting('admin.password_hash');
  const ok = safeEqual(String(username ?? '').toLowerCase(), String(storedUser).toLowerCase()) && verifyPassword(password, storedHash);
  if (!ok) {
    const entry = failures.get(ip) ?? { count: 0, until: 0 };
    entry.count += 1;
    entry.until = Date.now() + 5 * 60_000;
    failures.set(ip, entry);
    throw new HttpError(401, 'Invalid username or password');
  }
  failures.delete(ip);
  const token = randomToken(32);
  sess.set(token, { user: storedUser, expires: Date.now() + SESSION_TTL_MS });
  return { token, user: storedUser };
}

export function logout(token) {
  sess.delete(token);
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

export function getSession(req) {
  const cookies = parseCookies(req.headers.cookie ?? '');
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const record = sess.get(token);
  if (!record) return null;
  if (record.expires < Date.now()) {
    sess.delete(token);
    return null;
  }
  return { ...record, token };
}

/** Middleware: require a valid session. */
export async function requireAuth(ctx, next) {
  const session = getSession(ctx.req);
  if (!session) throw new HttpError(401, 'Not signed in');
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
