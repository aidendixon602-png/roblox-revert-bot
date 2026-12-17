// Configuration from environment. Nothing secret ever leaves this process
// except to Roblox's own API hosts.
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

function loadDotEnv() {
  const file = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    if (process.env[key] !== undefined) continue;
    let value = trimmed.slice(idx + 1).trim();
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    process.env[key] = value;
  }
}

loadDotEnv();

const dataDir = path.resolve(process.env.DATA_DIR ?? './data');
fs.mkdirSync(dataDir, { recursive: true });

export const config = {
  port: Number(process.env.PORT ?? 8080),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir,
  dbFile: process.env.DB_FILE ?? path.join(dataDir, 'revert-bot.db'),
  demo: process.env.DEMO === '1',
  pollIntervalSeconds: Number(process.env.POLL_INTERVAL_SECONDS ?? 20),
  backupIntervalHours: Math.max(0, Number(process.env.BACKUP_INTERVAL_HOURS ?? 24) || 0),
  backupRetention: Math.max(1, Math.min(100, Math.trunc(Number(process.env.BACKUP_RETENTION ?? 10) || 10))),
  robloxOAuthClientId: process.env.ROBLOX_OAUTH_CLIENT_ID ?? null,
  robloxOAuthClientSecret: process.env.ROBLOX_OAUTH_CLIENT_SECRET ?? null,
  auditPagesPerPoll: Math.max(1, Math.min(20, Math.trunc(Number(process.env.AUDIT_PAGES_PER_POLL ?? 5) || 5))),
  pollBackoffMaxMinutes: Math.max(5, Math.min(240, Math.trunc(Number(process.env.POLL_BACKOFF_MAX_MINUTES ?? 60) || 60))),
  groupSyncIntervalHours: Math.max(1, Math.min(168, Number(process.env.GROUP_SYNC_INTERVAL_HOURS ?? 6) || 6)),
  groupSyncPagesPerRun: Math.max(1, Math.min(100, Math.trunc(Number(process.env.GROUP_SYNC_PAGES_PER_RUN ?? 20) || 20))),
  adminUser: process.env.ADMIN_USER ?? 'admin',
  adminPassword: process.env.ADMIN_PASSWORD ?? null,
  sessionSecret:
    process.env.SESSION_SECRET ?? crypto.createHash('sha256').update(`revert-bot:${dataDir}`).digest('hex'),
  baseUrls: {
    groups: process.env.ROBLOX_GROUPS_BASE ?? 'https://groups.roblox.com',
    apis: process.env.ROBLOX_APIS_BASE ?? 'https://apis.roblox.com',
    users: process.env.ROBLOX_USERS_BASE ?? 'https://users.roblox.com',
    thumbnails: process.env.ROBLOX_THUMBNAILS_BASE ?? 'https://thumbnails.roblox.com',
  },
  userAgent: process.env.ROBLOX_USER_AGENT ?? 'roblox-revert-bot/1.0 (self-hosted group security)',
};
