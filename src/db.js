// SQLite persistence. Uses Node's built-in node:sqlite (Node >= 22.5), so the
// project has zero runtime dependencies.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { nowIso, safeJsonParse } from './util.js';
import { DEFAULT_JOIN_GATE } from './joinGateConfig.js';
import { encryptSecret, decryptSecret, isEncryptedSecret, hasCredentialEncryptionKey } from './secretStore.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  name TEXT,
  icon_url TEXT,
  api_key TEXT,
  cookie TEXT,
  oauth_access_token TEXT,
  oauth_refresh_token TEXT,
  oauth_access_expires_at TEXT,
  webhook_url TEXT,
  auth_status TEXT NOT NULL DEFAULT 'unknown',
  auth_detail TEXT,
  api_key_status TEXT NOT NULL DEFAULT 'unknown',
  cookie_status TEXT NOT NULL DEFAULT 'unknown',
  oauth_status TEXT NOT NULL DEFAULT 'not_configured',
  connection_status TEXT NOT NULL DEFAULT 'unknown',
  connection_detail TEXT,
  last_auth_checked_at TEXT,
  last_successful_audit_at TEXT,
  last_sync_status TEXT NOT NULL DEFAULT 'never',
  last_sync_detail TEXT,
  poll_failure_count INTEGER NOT NULL DEFAULT 0,
  next_poll_at TEXT,
  last_log_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  policy TEXT NOT NULL DEFAULT '{}',
  last_polled_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  group_id INTEGER NOT NULL,
  role_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  rank INTEGER NOT NULL,
  description TEXT,
  member_count INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (group_id, role_id)
);

CREATE TABLE IF NOT EXISTS members (
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT,
  display_name TEXT,
  role_id INTEGER,
  role_name TEXT,
  rank INTEGER,
  joined_at TEXT,
  last_synced_at TEXT,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_group_rank ON members (group_id, rank DESC);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  actor_id INTEGER,
  actor_name TEXT,
  target_id INTEGER,
  target_name TEXT,
  old_role_id INTEGER,
  old_role_name TEXT,
  new_role_id INTEGER,
  new_role_name TEXT,
  description TEXT,
  created_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'audit-log',
  flagged INTEGER NOT NULL DEFAULT 0,
  flag_reason TEXT,
  revert_status TEXT,
  raw TEXT,
  fingerprint TEXT,
  processed_at TEXT,
  processing_error TEXT,
  UNIQUE (group_id, action_type, actor_id, target_id, created_at)
);
CREATE INDEX IF NOT EXISTS actions_group_created ON actions (group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS actions_group_type ON actions (group_id, action_type, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_sync_state (
  group_id INTEGER NOT NULL,
  stream TEXT NOT NULL,
  backfill_cursor TEXT,
  last_success_at TEXT,
  last_imported_at TEXT,
  last_page_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unknown',
  detail TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (group_id, stream)
);

CREATE TABLE IF NOT EXISTS member_sync_state (
  group_id INTEGER PRIMARY KEY,
  sync_id TEXT NOT NULL,
  cursor TEXT,
  roles_json TEXT NOT NULL,
  used_public_fallback INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS member_sync_staging (
  group_id INTEGER NOT NULL,
  sync_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT,
  display_name TEXT,
  role_id INTEGER,
  role_name TEXT,
  rank INTEGER,
  joined_at TEXT,
  PRIMARY KEY (group_id, sync_id, user_id)
);


-- Read-only archive of fetched historical pages. Kept separate from actions so
-- importing history cannot trigger the live monitor or automatic reverts.
CREATE TABLE IF NOT EXISTS incident_archive (
  group_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  actor_name TEXT,
  target_id INTEGER,
  target_name TEXT,
  action_type TEXT NOT NULL,
  description TEXT,
  details TEXT,
  created_at TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  PRIMARY KEY (group_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS incident_archive_group_time ON incident_archive (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  severity TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS alerts_group_created ON alerts (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS reverts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  action_id INTEGER,
  kind TEXT NOT NULL,
  target_user_id INTEGER,
  target_name TEXT,
  from_role TEXT,
  to_role TEXT,
  status TEXT NOT NULL,
  message TEXT,
  automated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reverts_group_created ON reverts (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS recovery (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT,
  role_id INTEGER,
  role_name TEXT,
  reason TEXT,
  action_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  restored_at TEXT
);
CREATE INDEX IF NOT EXISTS recovery_status ON recovery (group_id, status);

CREATE TABLE IF NOT EXISTS dashboard_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'auditor',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX IF NOT EXISTS dashboard_accounts_role ON dashboard_accounts (role, active);

CREATE TABLE IF NOT EXISTS access_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER,
  actor_username TEXT,
  action TEXT NOT NULL,
  target_id INTEGER,
  target_username TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS access_events_created ON access_events (created_at DESC);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  scopes TEXT NOT NULL,
  group_ids TEXT NOT NULL,
  created_by INTEGER,
  created_by_username TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS api_tokens_revoked ON api_tokens (revoked_at, expires_at);


CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  incident_key TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  title TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  actor_id INTEGER,
  target_id INTEGER,
  assigned_to INTEGER,
  assigned_username TEXT,
  resolution TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS incidents_group_updated ON incidents (group_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS incidents_status ON incidents (status, severity, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS incidents_active_key ON incidents (group_id, incident_key)
  WHERE status IN ('open', 'investigating', 'contained');

CREATE TABLE IF NOT EXISTS incident_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  alert_id INTEGER,
  action_id INTEGER,
  actor_id INTEGER,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS incident_events_incident ON incident_events (incident_id, created_at ASC);

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  operation TEXT NOT NULL,
  payload TEXT NOT NULL,
  preview TEXT,
  requester_id INTEGER NOT NULL,
  requester_username TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  approver_id INTEGER,
  approver_username TEXT,
  decision_note TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status, expires_at, created_at DESC);
CREATE INDEX IF NOT EXISTS approvals_group ON approvals (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS group_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'member-sync',
  complete INTEGER NOT NULL DEFAULT 0,
  role_coverage TEXT NOT NULL DEFAULT 'highest-visible-role',
  member_count INTEGER NOT NULL DEFAULT 0,
  role_count INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS group_snapshots_group_created ON group_snapshots (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS group_snapshot_roles (
  snapshot_id INTEGER NOT NULL,
  role_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  rank INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, role_id)
);

CREATE TABLE IF NOT EXISTS group_snapshot_members (
  snapshot_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT,
  display_name TEXT,
  role_id INTEGER,
  role_name TEXT,
  rank INTEGER,
  PRIMARY KEY (snapshot_id, user_id)
);
CREATE INDEX IF NOT EXISTS snapshot_members_user ON group_snapshot_members (user_id, snapshot_id);
`;

export const DEFAULT_POLICY = {
  mode: 'alert', // off | alert | revert
  windowMinutes: 5,
  massRankThreshold: 5,
  massKickThreshold: 3,
  massJoinThreshold: 25,
  rankJumpThreshold: 2,
  protectedRank: 200, // ranks at or above this are never touched by automation
  trustedActorIds: [], // user ids allowed to mass-rank without tripping alarms (besides owner)
  watchTargetIds: [], // user ids that should never be touched (e.g. co-owners)
  autoRevertRanks: true,
  autoRevertKicks: true,
  rejoinKicked: false, // requires a .ROBLOSECURITY cookie on the group
  notifyWebhook: true,
  dryRun: false,
  // Preventive join gate (see src/joinGateConfig.js). Disabled + dry-run by default.
  joinGate: { ...DEFAULT_JOIN_GATE },
};

export class Store {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.ensureColumn('groups', 'oauth_access_token', 'TEXT');
    this.ensureColumn('groups', 'oauth_refresh_token', 'TEXT');
    this.ensureColumn('groups', 'oauth_access_expires_at', 'TEXT');
    this.ensureColumn('groups', 'auth_status', "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn('groups', 'auth_detail', 'TEXT');
    this.ensureColumn('groups', 'api_key_status', "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn('groups', 'cookie_status', "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn('groups', 'oauth_status', "TEXT NOT NULL DEFAULT 'not_configured'");
    this.ensureColumn('groups', 'connection_status', "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn('groups', 'connection_detail', 'TEXT');
    this.ensureColumn('groups', 'last_auth_checked_at', 'TEXT');
    this.ensureColumn('groups', 'last_successful_audit_at', 'TEXT');
    this.ensureColumn('groups', 'last_sync_status', "TEXT NOT NULL DEFAULT 'never'");
    this.ensureColumn('groups', 'last_sync_detail', 'TEXT');
    this.ensureColumn('groups', 'poll_failure_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('groups', 'next_poll_at', 'TEXT');
    this.ensureColumn('groups', 'last_log_at', 'TEXT');
    this.ensureColumn('groups', 'last_full_sync_at', 'TEXT');
    this.ensureColumn('groups', 'last_member_sync_at', 'TEXT');
    this.ensureColumn('actions', 'fingerprint', 'TEXT');
    this.ensureColumn('actions', 'processed_at', 'TEXT');
    this.ensureColumn('actions', 'processing_error', 'TEXT');
    this.backfillActionFingerprints();
    this.db.prepare('UPDATE actions SET processed_at = created_at WHERE processed_at IS NULL AND fetched_at IS NOT NULL').run();
    this.db.exec('CREATE INDEX IF NOT EXISTS actions_group_fingerprint ON actions (group_id, fingerprint)');
    const restartNote = 'The process restarted while this approval was executing. Verify live Roblox state before attempting any further action.';
    this.db.prepare("UPDATE approvals SET status = 'unknown', decision_note = COALESCE(decision_note, ?), result = COALESCE(result, ?), updated_at = ?, decided_at = ? WHERE status = 'processing'")
      .run(restartNote, JSON.stringify({ status: 'unknown', verificationRequired: true, message: restartNote }), nowIso(), nowIso());
    if (hasCredentialEncryptionKey()) this.migrateCredentialStorage();
  }

  ensureColumn(table, column, definition) {
    const existing = this.db.prepare('PRAGMA table_info(' + table + ')').all();
    if (!existing.some((row) => row.name === column)) {
      this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
    }
  }

  backfillActionFingerprints() {
    const rows = this.db.prepare('SELECT id, raw, action_type, actor_id, target_id, created_at, description FROM actions WHERE fingerprint IS NULL').all();
    const update = this.db.prepare('UPDATE actions SET fingerprint = ? WHERE id = ?');
    for (const row of rows) {
      const raw = safeJsonParse(row.raw, null);
      const source = raw ?? {
        actionType: row.action_type,
        actorId: row.actor_id,
        targetId: row.target_id,
        createdAt: row.created_at,
        description: row.description,
      };
      update.run(createHash('sha256').update(stableStringify(source)).digest('hex'), row.id);
    }
  }

  // ---------- dashboard accounts and access history ----------
  listAccounts() {
    return this.db.prepare('SELECT id, username, role, active, created_at, updated_at, last_login_at FROM dashboard_accounts ORDER BY created_at ASC, id ASC').all().map((row) => ({ ...row, active: Boolean(row.active) }));
  }

  getAccountForLogin(username) {
    return this.db.prepare('SELECT * FROM dashboard_accounts WHERE username = ? COLLATE NOCASE').get(String(username ?? '').trim()) ?? null;
  }

  getAccountForAuth(id) {
    return this.db.prepare('SELECT * FROM dashboard_accounts WHERE id = ?').get(Number(id)) ?? null;
  }

  createAccount({ username, passwordHash, role = 'auditor', active = true }) {
    const ts = nowIso();
    const result = this.db.prepare('INSERT INTO dashboard_accounts (username, password_hash, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(String(username).trim(), String(passwordHash), String(role), active ? 1 : 0, ts, ts);
    return this.listAccounts().find((row) => row.id === Number(result.lastInsertRowid)) ?? null;
  }

  updateAccount(id, patch = {}) {
    const fields = [];
    const values = [];
    if (patch.username !== undefined) { fields.push('username = ?'); values.push(String(patch.username).trim()); }
    if (patch.passwordHash !== undefined) { fields.push('password_hash = ?'); values.push(String(patch.passwordHash)); }
    if (patch.role !== undefined) { fields.push('role = ?'); values.push(String(patch.role)); }
    if (patch.active !== undefined) { fields.push('active = ?'); values.push(patch.active ? 1 : 0); }
    if (!fields.length) return this.listAccounts().find((row) => row.id === Number(id)) ?? null;
    fields.push('updated_at = ?');
    values.push(nowIso(), Number(id));
    this.db.prepare('UPDATE dashboard_accounts SET ' + fields.join(', ') + ' WHERE id = ?').run(...values);
    return this.listAccounts().find((row) => row.id === Number(id)) ?? null;
  }

  setAccountLastLogin(id) {
    const ts = nowIso();
    this.db.prepare('UPDATE dashboard_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, Number(id));
  }

  recordAccessEvent({ actorId = null, actorUsername = null, action, targetId = null, targetUsername = null, detail = null }) {
    const result = this.db.prepare('INSERT INTO access_events (actor_id, actor_username, action, target_id, target_username, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(actorId === null ? null : Number(actorId), actorUsername, String(action), targetId === null ? null : Number(targetId), targetUsername, detail, nowIso());
    return Number(result.lastInsertRowid);
  }

  listAccessEvents(limit = 50) {
    const bounded = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
    return this.db.prepare('SELECT * FROM access_events ORDER BY created_at DESC, id DESC LIMIT ?').all(bounded);
  }

  // ---------- scoped bot API tokens ----------
  createApiToken({ name, token, scopes, groupIds, createdBy = null, createdByUsername = null, expiresAt = null }) {
    const hash = createHash('sha256').update(String(token)).digest('hex');
    const result = this.db.prepare(
      'INSERT INTO api_tokens (name, token_hash, token_hint, scopes, group_ids, created_by, created_by_username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      String(name),
      hash,
      String(token).slice(-6),
      JSON.stringify(scopes),
      JSON.stringify(groupIds),
      createdBy === null ? null : Number(createdBy),
      createdByUsername,
      nowIso(),
      expiresAt,
    );
    return this.getApiTokenMetadata(Number(result.lastInsertRowid));
  }

  listApiTokens() {
    return this.db.prepare(
      'SELECT id, name, token_hint, scopes, group_ids, created_by, created_by_username, created_at, expires_at, last_used_at, revoked_at FROM api_tokens ORDER BY created_at DESC, id DESC',
    ).all().map((row) => ({
      ...row,
      scopes: safeJsonParse(row.scopes, []),
      groupIds: safeJsonParse(row.group_ids, []),
    }));
  }

  getApiTokenMetadata(id) {
    return this.listApiTokens().find((row) => row.id === Number(id)) ?? null;
  }

  getApiTokenBySecret(token) {
    if (!token) return null;
    const hash = createHash('sha256').update(String(token)).digest('hex');
    const row = this.db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').get(hash);
    return row ? {
      ...row,
      scopes: safeJsonParse(row.scopes, []),
      groupIds: safeJsonParse(row.group_ids, []),
    } : null;
  }

  touchApiToken(id) {
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), Number(id));
  }

  revokeApiToken(id) {
    const token = this.getApiTokenMetadata(id);
    if (!token) return null;
    this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso(), Number(id));
    return this.getApiTokenMetadata(id);
  }

  // ---------- incident center ----------
  upsertIncident({ groupId, incidentKey, severity = 'warning', title, detail = null, alertId = null, actionId = null, actorId = null, targetId = null }) {
    const ts = nowIso();
    let incident = this.db.prepare(
      "SELECT * FROM incidents WHERE group_id = ? AND incident_key = ? AND status IN ('open', 'investigating', 'contained')",
    ).get(Number(groupId), String(incidentKey));
    if (incident) {
      const severityRank = { info: 0, warning: 1, critical: 2 };
      const nextSeverity = (severityRank[severity] ?? 1) > (severityRank[incident.severity] ?? 1) ? severity : incident.severity;
      this.db.prepare(
        'UPDATE incidents SET severity = ?, title = ?, detail = ?, last_seen = ?, updated_at = ?, actor_id = COALESCE(?, actor_id), target_id = COALESCE(?, target_id) WHERE id = ?',
      ).run(nextSeverity, String(title), detail, ts, ts, actorId === null ? null : Number(actorId), targetId === null ? null : Number(targetId), incident.id);
    } else {
      const result = this.db.prepare(
        'INSERT INTO incidents (group_id, incident_key, severity, title, detail, status, actor_id, target_id, first_seen, last_seen, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(Number(groupId), String(incidentKey), severity, String(title), detail, 'open', actorId === null ? null : Number(actorId), targetId === null ? null : Number(targetId), ts, ts, ts);
      incident = { id: Number(result.lastInsertRowid) };
    }
    const current = this.getIncident(incident.id);
    this.addIncidentEvent({
      incidentId: current.id,
      eventType: 'detection',
      alertId,
      actionId,
      actorId,
      detail: detail ?? title,
    });
    return this.getIncident(current.id);
  }

  getIncident(id) {
    return this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(Number(id)) ?? null;
  }

  listIncidents({ groupId, status, severity, actorId, targetId, limit = 100, offset = 0 } = {}) {
    const where = [];
    const args = [];
    if (groupId !== undefined && groupId !== null && groupId !== '') { where.push('group_id = ?'); args.push(Number(groupId)); }
    if (status) { where.push('status = ?'); args.push(String(status)); }
    if (severity) { where.push('severity = ?'); args.push(String(severity)); }
    if (actorId) { where.push('actor_id = ?'); args.push(Number(actorId)); }
    if (targetId) { where.push('target_id = ?'); args.push(Number(targetId)); }
    const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const boundedLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)));
    const boundedOffset = Math.max(0, Math.min(1000000, Math.trunc(Number(offset) || 0)));
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM incidents' + clause).get(...args).n;
    const rows = this.db.prepare('SELECT * FROM incidents' + clause + ' ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?').all(...args, boundedLimit, boundedOffset);
    return { rows, total, limit: boundedLimit, offset: boundedOffset };
  }

  updateIncident(id, patch = {}) {
    const allowedStatuses = ['open', 'investigating', 'contained', 'resolved', 'false_positive'];
    const fields = [];
    const values = [];
    if (patch.status !== undefined) {
      if (!allowedStatuses.includes(patch.status)) throw new Error('Invalid incident status');
      fields.push('status = ?'); values.push(patch.status);
      fields.push('resolved_at = ?'); values.push(['resolved', 'false_positive'].includes(patch.status) ? nowIso() : null);
    }
    if (patch.assignedTo !== undefined) { fields.push('assigned_to = ?'); values.push(patch.assignedTo === null ? null : Number(patch.assignedTo)); }
    if (patch.assignedUsername !== undefined) { fields.push('assigned_username = ?'); values.push(patch.assignedUsername); }
    if (patch.resolution !== undefined) { fields.push('resolution = ?'); values.push(patch.resolution); }
    if (!fields.length) return this.getIncident(id);
    fields.push('updated_at = ?'); values.push(nowIso(), Number(id));
    this.db.prepare('UPDATE incidents SET ' + fields.join(', ') + ' WHERE id = ?').run(...values);
    return this.getIncident(id);
  }

  addIncidentEvent({ incidentId, eventType = 'note', alertId = null, actionId = null, actorId = null, detail = null }) {
    const result = this.db.prepare(
      'INSERT INTO incident_events (incident_id, event_type, alert_id, action_id, actor_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(Number(incidentId), String(eventType), alertId === null ? null : Number(alertId), actionId === null ? null : Number(actionId), actorId === null ? null : Number(actorId), detail, nowIso());
    return Number(result.lastInsertRowid);
  }

  listIncidentEvents(incidentId, limit = 200) {
    const bounded = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)));
    return this.db.prepare('SELECT * FROM incident_events WHERE incident_id = ? ORDER BY created_at ASC, id ASC LIMIT ?').all(Number(incidentId), bounded);
  }

  // ---------- group snapshots ----------
  createGroupSnapshot({ groupId, source = 'member-sync', complete = false, roleCoverage = 'highest-visible-role', members = [], roles = [], note = null }) {
    const ts = nowIso();
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare(
        'INSERT INTO group_snapshots (group_id, source, complete, role_coverage, member_count, role_count, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(Number(groupId), String(source), complete ? 1 : 0, String(roleCoverage), members.length, roles.length, note, ts);
      const snapshotId = Number(result.lastInsertRowid);
      const addRole = db.prepare(
        'INSERT OR REPLACE INTO group_snapshot_roles (snapshot_id, role_id, name, rank) VALUES (?, ?, ?, ?)',
      );
      for (const role of roles) {
        const id = Number(role.id ?? role.roleId);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        addRole.run(snapshotId, id, String(role.name ?? 'Unknown role'), Number(role.rank) || 0);
      }
      const addMember = db.prepare(
        'INSERT OR REPLACE INTO group_snapshot_members (snapshot_id, user_id, username, display_name, role_id, role_name, rank) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const member of members) {
        const id = Number(member.userId ?? member.user_id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        addMember.run(
          snapshotId,
          id,
          member.username ?? null,
          member.displayName ?? member.display_name ?? null,
          member.roleId === undefined && member.role_id === undefined ? null : Number(member.roleId ?? member.role_id),
          member.roleName ?? member.role_name ?? null,
          member.rank === undefined || member.rank === null ? null : Number(member.rank),
        );
      }
      db.exec('COMMIT');
      return this.getGroupSnapshotSummary(snapshotId);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  getGroupSnapshotSummary(id) {
    const row = this.db.prepare('SELECT * FROM group_snapshots WHERE id = ?').get(Number(id));
    return row ? { ...row, complete: Boolean(row.complete) } : null;
  }

  listGroupSnapshots(groupId, limit = 50) {
    const bounded = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 50)));
    return this.db.prepare(
      'SELECT * FROM group_snapshots WHERE group_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
    ).all(Number(groupId), bounded).map((row) => ({ ...row, complete: Boolean(row.complete) }));
  }

  getGroupSnapshot(id) {
    const snapshot = this.getGroupSnapshotSummary(id);
    if (!snapshot) return null;
    const roles = this.db.prepare('SELECT role_id AS id, name, rank FROM group_snapshot_roles WHERE snapshot_id = ? ORDER BY rank ASC').all(Number(id));
    const members = this.db.prepare(
      'SELECT user_id AS userId, username, display_name AS displayName, role_id AS roleId, role_name AS roleName, rank FROM group_snapshot_members WHERE snapshot_id = ? ORDER BY user_id ASC',
    ).all(Number(id));
    return { snapshot, roles, members };
  }

  compareGroupSnapshots(groupId, fromId, toId) {
    const from = this.getGroupSnapshot(fromId);
    const to = this.getGroupSnapshot(toId);
    if (!from || !to || from.snapshot.group_id !== Number(groupId) || to.snapshot.group_id !== Number(groupId)) return null;
    const before = new Map(from.members.map((member) => [Number(member.userId), member]));
    const after = new Map(to.members.map((member) => [Number(member.userId), member]));
    const added = [];
    const removed = [];
    const changed = [];
    let unchanged = 0;
    for (const [userId, current] of after) {
      const previous = before.get(userId);
      if (!previous) {
        added.push(current);
      } else if (
        Number(previous.roleId ?? 0) !== Number(current.roleId ?? 0) ||
        String(previous.roleName ?? '') !== String(current.roleName ?? '') ||
        Number(previous.rank ?? -1) !== Number(current.rank ?? -1)
      ) {
        changed.push({ userId, username: current.username ?? previous.username, before: previous, after: current });
      } else {
        unchanged += 1;
      }
    }
    for (const [userId, previous] of before) {
      if (!after.has(userId)) removed.push(previous);
    }
    return {
      from: from.snapshot,
      to: to.snapshot,
      totals: { added: added.length, removed: removed.length, changed: changed.length, unchanged },
      added,
      removed,
      changed,
    };
  }

  // ---------- staff activity ----------
  listStaffActivity(groupId, { since, limit = 100 } = {}) {
    const bounded = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)));
    return this.db.prepare(
      `SELECT actor_id, actor_name,
        COUNT(*) AS total_actions,
        SUM(CASE WHEN action_type = 'ChangeRank' THEN 1 ELSE 0 END) AS rank_changes,
        SUM(CASE WHEN action_type IN ('RemoveMember', 'BanMember') THEN 1 ELSE 0 END) AS removals,
        SUM(CASE WHEN flagged = 1 THEN 1 ELSE 0 END) AS flagged_actions,
        SUM(CASE WHEN revert_status IN ('reverted', 'restored') THEN 1 ELSE 0 END) AS reverted_actions,
        MAX(created_at) AS last_action_at
       FROM actions
       WHERE group_id = ? AND actor_id IS NOT NULL AND created_at >= ?
       GROUP BY actor_id, actor_name
       ORDER BY total_actions DESC, last_action_at DESC
       LIMIT ?`,
    ).all(Number(groupId), since ?? '1970-01-01T00:00:00.000Z', bounded);
  }

  // ---------- two-person approval queue ----------
  createApproval({ groupId, operation, payload, preview = null, requesterId, requesterUsername, expiresAt }) {
    const ts = nowIso();
    const result = this.db.prepare(
      'INSERT INTO approvals (group_id, operation, payload, preview, requester_id, requester_username, status, created_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(Number(groupId), String(operation), JSON.stringify(payload), preview === null ? null : JSON.stringify(preview), Number(requesterId), String(requesterUsername), 'pending', ts, expiresAt, ts);
    return this.getApproval(Number(result.lastInsertRowid));
  }

  claimApproval(id, { approverId, approverUsername }) {
    const ts = nowIso();
    const result = this.db.prepare(
      "UPDATE approvals SET status = 'processing', approver_id = ?, approver_username = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?",
    ).run(Number(approverId), String(approverUsername), ts, Number(id), ts);
    return Number(result.changes) === 1;
  }

  getApproval(id) {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(Number(id));
    if (!row) return null;
    return { ...row, payload: safeJsonParse(row.payload, null), preview: safeJsonParse(row.preview, null), result: safeJsonParse(row.result, null) };
  }

  listApprovals({ groupId, status, limit = 100 } = {}) {
    this.db.prepare("UPDATE approvals SET status = 'expired', updated_at = ?, decided_at = ? WHERE status = 'pending' AND expires_at <= ?").run(nowIso(), nowIso(), nowIso());
    const where = [];
    const args = [];
    if (groupId !== undefined && groupId !== null && groupId !== '') { where.push('group_id = ?'); args.push(Number(groupId)); }
    if (status) { where.push('status = ?'); args.push(String(status)); }
    const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const bounded = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)));
    return this.db.prepare('SELECT id FROM approvals' + clause + ' ORDER BY created_at DESC, id DESC LIMIT ?').all(...args, bounded)
      .map((row) => this.getApproval(row.id));
  }

  updateApproval(id, patch = {}) {
    const fields = [];
    const values = [];
    if (patch.status !== undefined) { fields.push('status = ?'); values.push(String(patch.status)); }
    if (patch.approverId !== undefined) { fields.push('approver_id = ?'); values.push(patch.approverId === null ? null : Number(patch.approverId)); }
    if (patch.approverUsername !== undefined) { fields.push('approver_username = ?'); values.push(patch.approverUsername); }
    if (patch.decisionNote !== undefined) { fields.push('decision_note = ?'); values.push(patch.decisionNote); }
    if (patch.result !== undefined) { fields.push('result = ?'); values.push(JSON.stringify(patch.result)); }
    if (patch.preview !== undefined) { fields.push('preview = ?'); values.push(JSON.stringify(patch.preview)); }
    if (patch.decidedAt !== undefined) { fields.push('decided_at = ?'); values.push(patch.decidedAt); }
    if (!fields.length) return this.getApproval(id);
    fields.push('updated_at = ?'); values.push(nowIso(), Number(id));
    this.db.prepare('UPDATE approvals SET ' + fields.join(', ') + ' WHERE id = ?').run(...values);
    return this.getApproval(id);
  }

  migrateCredentialStorage() {
    const rows = this.db.prepare('SELECT id, api_key, cookie FROM groups').all();
    const update = this.db.prepare('UPDATE groups SET api_key = ?, cookie = ?, updated_at = ? WHERE id = ?');
    for (const row of rows) {
      const apiKey = row.api_key && !isEncryptedSecret(row.api_key) ? encryptSecret(row.api_key) : row.api_key;
      const cookie = row.cookie && !isEncryptedSecret(row.cookie) ? encryptSecret(row.cookie) : row.cookie;
      if (apiKey !== row.api_key || cookie !== row.cookie) update.run(apiKey, cookie, nowIso(), row.id);
    }
  }

  listBackups() {
    if (this.file === ':memory:') return [];
    const backupDir = path.join(path.dirname(this.file), 'backups');
    if (!fs.existsSync(backupDir)) return [];
    return fs.readdirSync(backupDir)
      .filter((name) => /^revert-bot-.*\.db$/.test(name))
      .map((name) => {
        const fullPath = path.join(backupDir, name);
        const stat = fs.statSync(fullPath);
        return { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  createBackup({ retention = 10 } = {}) {
    if (this.file === ':memory:') throw new Error('In-memory databases cannot be backed up');
    const backupDir = path.join(path.dirname(this.file), 'backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
    let name = 'revert-bot-' + stamp + '.db';
    let destination = path.join(backupDir, name);
    let suffix = 1;
    while (fs.existsSync(destination)) {
      name = 'revert-bot-' + stamp + '-' + suffix++ + '.db';
      destination = path.join(backupDir, name);
    }
    const escapedPath = destination.replaceAll("'", "''");
    this.db.exec("VACUUM INTO '" + escapedPath + "'");
    try {
      const check = new DatabaseSync(destination);
      let healthy = false;
      try {
        const rows = check.prepare('PRAGMA quick_check').all();
        healthy = rows.length === 1 && Object.values(rows[0])[0] === 'ok';
      } finally {
        check.close();
      }
      if (!healthy) throw new Error('Backup integrity check did not return ok');
      fs.chmodSync(destination, 0o600);
    } catch (err) {
      try { fs.rmSync(destination, { force: true }); } catch { /* Preserve the original error. */ }
      throw err;
    }
    const keep = Math.max(1, Math.min(100, Math.trunc(Number(retention) || 10)));
    const backups = this.listBackups();
    for (const stale of backups.slice(keep)) {
      fs.rmSync(path.join(backupDir, stale.name), { force: true });
    }
    const stat = fs.statSync(destination);
    return { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString(), integrity: 'ok' };
  }

  getDatabaseDiagnostics() {
    let integrity = 'unknown';
    let integrityDetails = [];
    try {
      integrityDetails = this.db.prepare('PRAGMA quick_check').all();
      integrity = integrityDetails.length === 1 && Object.values(integrityDetails[0])[0] === 'ok' ? 'ok' : 'warning';
    } catch (err) {
      integrity = 'error';
      integrityDetails = [{ error: err.message }];
    }
    let fileSizeBytes = null;
    try {
      if (this.file !== ':memory:') fileSizeBytes = fs.statSync(this.file).size;
    } catch { /* In-memory or not-yet-created database. */ }
    return {
      integrity,
      integrityDetails,
      fileSizeBytes,
      groupCount: this.db.prepare('SELECT COUNT(*) AS count FROM groups').get().count,
      actionCount: this.db.prepare('SELECT COUNT(*) AS count FROM actions').get().count,
      incidentCount: this.db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count,
      snapshotCount: this.db.prepare('SELECT COUNT(*) AS count FROM group_snapshots').get().count,
      pendingApprovalCount: this.db.prepare("SELECT COUNT(*) AS count FROM approvals WHERE status = 'pending' AND expires_at > ?").get(nowIso()).count,
    };
  }

  close() {
    this.db.close();
  }

  // ---------- settings ----------
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  // ---------- groups ----------
  listGroups() {
    return this.db.prepare('SELECT * FROM groups ORDER BY id').all().map(hydrateGroup);
  }

  getGroup(id) {
    const row = this.db.prepare('SELECT * FROM groups WHERE id = ?').get(Number(id));
    return row ? hydrateGroup(row) : null;
  }

  upsertGroup(group) {
    const existing = this.getGroup(group.id);
    const ts = nowIso();
    const policy = { ...DEFAULT_POLICY, ...(existing?.policy ?? {}), ...(group.policy ?? {}) };
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO groups (id, name, icon_url, api_key, cookie, oauth_access_token, oauth_refresh_token, oauth_access_expires_at, webhook_url, enabled, policy, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          Number(group.id),
          group.name ?? null,
          group.iconUrl ?? null,
          encryptSecret(group.apiKey ?? null),
          encryptSecret(group.cookie ?? null),
          encryptSecret(group.oauthAccessToken ?? null),
          encryptSecret(group.oauthRefreshToken ?? null),
          group.oauthAccessExpiresAt ?? null,
          group.webhookUrl ?? null,
          group.enabled === false ? 0 : 1,
          JSON.stringify(policy),
          ts,
          ts,
        );
    } else {
      this.db
        .prepare(
          `UPDATE groups SET name = ?, icon_url = ?, api_key = ?, cookie = ?, oauth_access_token = ?, oauth_refresh_token = ?, oauth_access_expires_at = ?, webhook_url = ?, enabled = ?, policy = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          group.name ?? existing.name ?? null,
          group.iconUrl ?? existing.iconUrl ?? null,
          encryptSecret(group.apiKey !== undefined ? group.apiKey : existing.apiKey),
          encryptSecret(group.cookie !== undefined ? group.cookie : existing.cookie),
          encryptSecret(group.oauthAccessToken !== undefined ? group.oauthAccessToken : existing.oauthAccessToken),
          encryptSecret(group.oauthRefreshToken !== undefined ? group.oauthRefreshToken : existing.oauthRefreshToken),
          group.oauthAccessExpiresAt !== undefined ? group.oauthAccessExpiresAt : existing.oauthAccessExpiresAt,
          group.webhookUrl !== undefined ? group.webhookUrl : existing.webhookUrl,
          group.enabled === undefined ? (existing.enabled ? 1 : 0) : group.enabled ? 1 : 0,
          JSON.stringify(policy),
          ts,
          Number(group.id),
        );
    }
    return this.getGroup(group.id);
  }

  updateGroupState(id, patch = {}) {
    const columns = {
      lastPolledAt: 'last_polled_at',
      lastError: 'last_error',
      name: 'name',
      iconUrl: 'icon_url',
      authStatus: 'auth_status',
      authDetail: 'auth_detail',
      apiKeyStatus: 'api_key_status',
      cookieStatus: 'cookie_status',
      oauthStatus: 'oauth_status',
      connectionStatus: 'connection_status',
      connectionDetail: 'connection_detail',
      lastAuthCheckedAt: 'last_auth_checked_at',
      lastSuccessfulAuditAt: 'last_successful_audit_at',
      lastSyncStatus: 'last_sync_status',
      lastSyncDetail: 'last_sync_detail',
      pollFailureCount: 'poll_failure_count',
      nextPollAt: 'next_poll_at',
      lastLogAt: 'last_log_at',
      lastFullSyncAt: 'last_full_sync_at',
      lastMemberSyncAt: 'last_member_sync_at',
    };
    const parts = [];
    const args = [];
    for (const [key, column] of Object.entries(columns)) {
      if (patch[key] !== undefined) {
        parts.push(column + ' = ?');
        args.push(patch[key]);
      }
    }
    if (!parts.length) return;
    args.push(Number(id));
    this.db.prepare('UPDATE groups SET ' + parts.join(', ') + ' WHERE id = ?').run(...args);
  }

  getAuditSyncState(groupId, stream) {
    return this.db.prepare('SELECT * FROM audit_sync_state WHERE group_id = ? AND stream = ?')
      .get(Number(groupId), String(stream)) ?? null;
  }

  saveAuditSyncState(groupId, stream, patch = {}) {
    const current = this.getAuditSyncState(groupId, stream) ?? {};
    const ts = nowIso();
    const next = {
      backfillCursor: patch.backfillCursor !== undefined ? patch.backfillCursor : current.backfill_cursor ?? null,
      lastSuccessAt: patch.lastSuccessAt !== undefined ? patch.lastSuccessAt : current.last_success_at ?? null,
      lastImportedAt: patch.lastImportedAt !== undefined ? patch.lastImportedAt : current.last_imported_at ?? null,
      lastPageCount: patch.lastPageCount !== undefined ? patch.lastPageCount : current.last_page_count ?? 0,
      status: patch.status !== undefined ? patch.status : current.status ?? 'unknown',
      detail: patch.detail !== undefined ? patch.detail : current.detail ?? null,
    };
    this.db.prepare(
      `INSERT INTO audit_sync_state (group_id, stream, backfill_cursor, last_success_at, last_imported_at, last_page_count, status, detail, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, stream) DO UPDATE SET
         backfill_cursor = excluded.backfill_cursor,
         last_success_at = excluded.last_success_at,
         last_imported_at = excluded.last_imported_at,
         last_page_count = excluded.last_page_count,
         status = excluded.status,
         detail = excluded.detail,
         updated_at = excluded.updated_at`,
    ).run(Number(groupId), String(stream), next.backfillCursor, next.lastSuccessAt, next.lastImportedAt, next.lastPageCount, next.status, next.detail, ts);
    return this.getAuditSyncState(groupId, stream);
  }

  insertActionsBatch(groupId, actions) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = [];
      for (const action of actions) {
        const id = this.insertAction(groupId, action);
        if (id !== null) inserted.push({ ...action, id, row: this.getAction(id) });
      }
      db.exec('COMMIT');
      return inserted;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  deleteGroup(id) {
    const numeric = Number(id);
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(numeric);
    this.db.prepare('DELETE FROM incident_events WHERE incident_id IN (SELECT id FROM incidents WHERE group_id = ?)').run(numeric);
    this.db.prepare('DELETE FROM group_snapshot_members WHERE snapshot_id IN (SELECT id FROM group_snapshots WHERE group_id = ?)').run(numeric);
    this.db.prepare('DELETE FROM group_snapshot_roles WHERE snapshot_id IN (SELECT id FROM group_snapshots WHERE group_id = ?)').run(numeric);
    this.db.prepare('DELETE FROM member_sync_staging WHERE group_id = ?').run(numeric);
    this.db.prepare('DELETE FROM member_sync_state WHERE group_id = ?').run(numeric);
    for (const table of ['roles', 'members', 'actions', 'alerts', 'reverts', 'recovery', 'incident_archive', 'incidents', 'approvals', 'group_snapshots']) {
      this.db.prepare(`DELETE FROM ${table} WHERE group_id = ?`).run(numeric);
    }
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(`incident.draft.${numeric}`);
  }

  // ---------- resumable member sync staging ----------
  getMemberSyncState(groupId) {
    const row = this.db.prepare('SELECT * FROM member_sync_state WHERE group_id = ?').get(Number(groupId));
    return row ? { ...row, roles: safeJsonParse(row.roles_json, []) } : null;
  }

  startMemberSync(groupId, roles, usedPublicFallback = false) {
    const existing = this.getMemberSyncState(groupId);
    if (existing) return existing;
    const syncId = createHash('sha256')
      .update(String(groupId) + ':' + nowIso() + ':' + Math.random())
      .digest('hex').slice(0, 24);
    const ts = nowIso();
    this.db.prepare(
      'INSERT INTO member_sync_state (group_id, sync_id, cursor, roles_json, used_public_fallback, page_count, started_at, updated_at) VALUES (?, ?, NULL, ?, ?, 0, ?, ?)',
    ).run(Number(groupId), syncId, JSON.stringify(roles), usedPublicFallback ? 1 : 0, ts, ts);
    return this.getMemberSyncState(groupId);
  }

  stageMemberSyncPage(groupId, syncId, members, nextCursor) {
    const db = this.db;
    const ts = nowIso();
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT sync_id, page_count FROM member_sync_state WHERE group_id = ?').get(Number(groupId));
      if (!current || current.sync_id !== String(syncId)) throw new Error('Member sync session changed; page was not committed');
      const put = db.prepare(
        'INSERT INTO member_sync_staging (group_id, sync_id, user_id, username, display_name, role_id, role_name, rank, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(group_id, sync_id, user_id) DO UPDATE SET username = excluded.username, display_name = excluded.display_name, role_id = excluded.role_id, role_name = excluded.role_name, rank = excluded.rank, joined_at = COALESCE(excluded.joined_at, member_sync_staging.joined_at)',
      );
      for (const member of members) {
        const id = Number(member.userId);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Member sync returned an invalid user ID; page was not committed');
        put.run(Number(groupId), String(syncId), id, member.username ?? null, member.displayName ?? null, member.roleId ?? null, member.roleName ?? null, member.rank ?? null, member.joinedAt ?? null);
      }
      db.prepare('UPDATE member_sync_state SET cursor = ?, page_count = ?, updated_at = ? WHERE group_id = ? AND sync_id = ?')
        .run(nextCursor ?? null, Number(current.page_count) + 1, ts, Number(groupId), String(syncId));
      db.exec('COMMIT');
      return this.getMemberSyncState(groupId);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  commitMemberSync(groupId) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.getMemberSyncState(groupId);
      if (!state) throw new Error('No active member sync');
      if (state.cursor) throw new Error('Member sync is incomplete and cannot be published');
      const rows = db.prepare(
        'SELECT user_id AS userId, username, display_name AS displayName, role_id AS roleId, role_name AS roleName, rank, joined_at AS joinedAt FROM member_sync_staging WHERE group_id = ? AND sync_id = ? ORDER BY user_id',
      ).all(Number(groupId), state.sync_id);
      if (!state.used_public_fallback) this.replaceRoles(groupId, state.roles);
      this.replaceMembers(groupId, rows);

      const ts = nowIso();
      const snapshotResult = db.prepare(
        'INSERT INTO group_snapshots (group_id, source, complete, role_coverage, member_count, role_count, note, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
      ).run(Number(groupId), 'background-member-sync', 'member-list-role-field', rows.length, state.roles.length,
        state.used_public_fallback ? 'Background sync used public-role fallback; private roles may be omitted.' : 'Complete resumable sync. Stores the member-list role field, not every role on multi-role memberships.', ts);
      const snapshotId = Number(snapshotResult.lastInsertRowid);
      const addRole = db.prepare('INSERT OR REPLACE INTO group_snapshot_roles (snapshot_id, role_id, name, rank) VALUES (?, ?, ?, ?)');
      for (const role of state.roles) {
        const roleId = Number(role.id ?? role.roleId);
        if (Number.isSafeInteger(roleId) && roleId > 0) addRole.run(snapshotId, roleId, String(role.name ?? 'Unknown role'), Number(role.rank) || 0);
      }
      const addMember = db.prepare(
        'INSERT OR REPLACE INTO group_snapshot_members (snapshot_id, user_id, username, display_name, role_id, role_name, rank) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const member of rows) addMember.run(snapshotId, member.userId, member.username, member.displayName, member.roleId, member.roleName, member.rank);
      db.prepare('DELETE FROM member_sync_staging WHERE group_id = ? AND sync_id = ?').run(Number(groupId), state.sync_id);
      db.prepare('DELETE FROM member_sync_state WHERE group_id = ? AND sync_id = ?').run(Number(groupId), state.sync_id);
      db.prepare('UPDATE groups SET last_full_sync_at = ?, last_member_sync_at = ?, last_sync_status = ?, last_sync_detail = ?, updated_at = ? WHERE id = ?')
        .run(ts, ts, 'complete', 'Background member sync published ' + rows.length + ' members across ' + state.page_count + ' page(s).', ts, Number(groupId));
      db.exec('COMMIT');
      return { snapshot: this.getGroupSnapshotSummary(snapshotId), memberCount: rows.length, pageCount: state.page_count, usedPublicFallback: Boolean(state.used_public_fallback) };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  abortMemberSync(groupId) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM member_sync_staging WHERE group_id = ?').run(Number(groupId));
      db.prepare('DELETE FROM member_sync_state WHERE group_id = ?').run(Number(groupId));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- roles ----------
  replaceRoles(groupId, roles) {
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO roles (group_id, role_id, name, rank, description, member_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, role_id) DO UPDATE SET
         name = excluded.name, rank = excluded.rank, description = excluded.description,
         member_count = excluded.member_count, updated_at = excluded.updated_at`,
    );
    for (const role of roles) {
      stmt.run(
        Number(groupId),
        Number(role.id ?? role.roleId),
        role.name ?? null,
        Number(role.rank ?? 0),
        role.description ?? null,
        role.memberCount ?? null,
        ts,
      );
    }
  }

  listRoles(groupId) {
    return this.db.prepare('SELECT * FROM roles WHERE group_id = ? ORDER BY rank DESC').all(Number(groupId));
  }

  findRole(groupId, { roleId, rank, name }) {
    if (roleId !== undefined && roleId !== null) {
      return this.db.prepare('SELECT * FROM roles WHERE group_id = ? AND role_id = ?').get(Number(groupId), Number(roleId)) ?? null;
    }
    if (rank !== undefined && rank !== null) {
      return this.db.prepare('SELECT * FROM roles WHERE group_id = ? AND rank = ?').get(Number(groupId), Number(rank)) ?? null;
    }
    if (name) {
      return this.db.prepare('SELECT * FROM roles WHERE group_id = ? AND name = ?').get(Number(groupId), name) ?? null;
    }
    return null;
  }

  // ---------- members ----------
  replaceMembers(groupId, members) {
    this.db.prepare('DELETE FROM members WHERE group_id = ?').run(Number(groupId));
    this.upsertMembers(groupId, members);
  }

  upsertMembers(groupId, members) {
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO members (group_id, user_id, username, display_name, role_id, role_name, rank, joined_at, last_synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, user_id) DO UPDATE SET
         username = COALESCE(excluded.username, members.username),
         display_name = COALESCE(excluded.display_name, members.display_name),
         role_id = excluded.role_id, role_name = excluded.role_name, rank = excluded.rank,
         joined_at = COALESCE(excluded.joined_at, members.joined_at),
         last_synced_at = excluded.last_synced_at`,
    );
    for (const m of members) {
      stmt.run(
        Number(groupId),
        Number(m.userId),
        m.username ?? null,
        m.displayName ?? null,
        m.roleId ?? null,
        m.roleName ?? null,
        m.rank ?? null,
        m.joinedAt ?? null,
        ts,
      );
    }
  }

  getMember(groupId, userId) {
    return (
      this.db.prepare('SELECT * FROM members WHERE group_id = ? AND user_id = ?').get(Number(groupId), Number(userId)) ?? null
    );
  }

  listMembers(groupId, { search, rank, limit = 100, offset = 0 } = {}) {
    const where = ['group_id = ?'];
    const args = [Number(groupId)];
    if (search) {
      where.push('(LOWER(username) LIKE ? OR CAST(user_id AS TEXT) LIKE ?)');
      const like = `%${String(search).toLowerCase()}%`;
      args.push(like, `%${search}%`);
    }
    if (rank !== undefined && rank !== null && rank !== '') {
      where.push('rank = ?');
      args.push(Number(rank));
    }
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM members WHERE ${where.join(' AND ')}`)
      .get(...args).n;
    const rows = this.db
      .prepare(
        `SELECT * FROM members WHERE ${where.join(' AND ')} ORDER BY rank DESC, username COLLATE NOCASE ASC LIMIT ? OFFSET ?`,
      )
      .all(...args, Number(limit), Number(offset));
    return { rows, total };
  }

  countMembers(groupId) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM members WHERE group_id = ?').get(Number(groupId)).n;
  }

  removeMember(groupId, userId) {
    this.db.prepare('DELETE FROM members WHERE group_id = ? AND user_id = ?').run(Number(groupId), Number(userId));
  }

  // ---------- actions ----------
  /** Returns the inserted row id, or null when the row already existed. */
  insertAction(groupId, action) {
    try {
      const raw = action.raw ?? {
        actionType: action.actionType,
        actorId: action.actorId ?? null,
        targetId: action.targetId ?? null,
        createdAt: action.createdAt,
        description: action.description ?? null,
        oldRoleId: action.oldRoleId ?? null,
        newRoleId: action.newRoleId ?? null,
      };
      const fingerprint = createHash('sha256').update(stableStringify(raw)).digest('hex');
      const result = this.db.prepare(
        `INSERT INTO actions (group_id, action_type, actor_id, actor_name, target_id, target_name,
           old_role_id, old_role_name, new_role_id, new_role_name, description, created_at, fetched_at,
           source, raw, fingerprint)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM actions WHERE group_id = ? AND fingerprint = ?)`,
      ).run(
        Number(groupId),
        action.actionType,
        action.actorId ?? null,
        action.actorName ?? null,
        action.targetId ?? null,
        action.targetName ?? null,
        action.oldRoleId ?? null,
        action.oldRoleName ?? null,
        action.newRoleId ?? null,
        action.newRoleName ?? null,
        action.description ?? null,
        action.createdAt,
        nowIso(),
        action.source ?? 'audit-log',
        action.raw ? JSON.stringify(action.raw) : null,
        fingerprint,
        Number(groupId),
        fingerprint,
      );
      if (Number(result.changes) === 0) return null;
      return Number(result.lastInsertRowid);
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) return null;
      throw err;
    }
  }

  listUnprocessedActions(groupId, limit = 500) {
    const bounded = Math.max(1, Math.min(2000, Math.trunc(Number(limit) || 500)));
    return this.db.prepare(
      'SELECT * FROM actions WHERE group_id = ? AND processed_at IS NULL ORDER BY created_at ASC, id ASC LIMIT ?',
    ).all(Number(groupId), bounded);
  }

  markActionProcessed(id) {
    this.db.prepare('UPDATE actions SET processed_at = ?, processing_error = NULL WHERE id = ?').run(nowIso(), Number(id));
  }

  markActionProcessingError(id, error) {
    this.db.prepare('UPDATE actions SET processing_error = ? WHERE id = ?').run(String(error).slice(0, 1000), Number(id));
  }

  getAction(id) {
    return this.db.prepare('SELECT * FROM actions WHERE id = ?').get(Number(id)) ?? null;
  }

  listActions(groupId, filters = {}) {
    const where = ['group_id = ?'];
    const args = [Number(groupId)];
    if (filters.actionType) {
      where.push('action_type = ?');
      args.push(filters.actionType);
    }
    if (filters.actorId) {
      where.push('actor_id = ?');
      args.push(Number(filters.actorId));
    }
    if (filters.targetId) {
      where.push('target_id = ?');
      args.push(Number(filters.targetId));
    }
    if (filters.flagged === '1' || filters.flagged === 1) where.push('flagged = 1');
    if (filters.flagged === '0' || filters.flagged === 0) where.push('flagged = 0');
    if (filters.search) {
      where.push('(LOWER(actor_name) LIKE ? OR LOWER(target_name) LIKE ? OR LOWER(description) LIKE ?)');
      const like = `%${String(filters.search).toLowerCase()}%`;
      args.push(like, like, like);
    }
    if (filters.since) {
      where.push('created_at >= ?');
      args.push(filters.since);
    }
    if (filters.until) {
      where.push('created_at <= ?');
      args.push(filters.until);
    }
    if (filters.revertStatus) {
      where.push('revert_status = ?');
      args.push(filters.revertStatus);
    }
    const limit = Math.min(Number(filters.limit ?? 50) || 50, 500);
    const offset = Number(filters.offset ?? 0) || 0;
    const clause = where.join(' AND ');
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE ${clause}`).get(...args).n;
    const rows = this.db
      .prepare(`SELECT * FROM actions WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
    return { rows, total };
  }

  // Archive only explicitly fetched incident pages; never feed these rows into detection.
  archiveIncidentActions(groupId, entries) {
    const stmt = this.db.prepare(`INSERT OR IGNORE INTO incident_archive
      (group_id, fingerprint, actor_id, actor_name, target_id, target_name, action_type, description, details, created_at, saved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const savedAt = nowIso();
    let inserted = 0;
    for (const entry of entries) {
      const details = entry.raw?.description ?? entry.raw?.Description ?? null;
      const fingerprint = createHash('sha256').update(JSON.stringify([
        entry.actorId, entry.targetId, entry.actionType, entry.createdAt, details,
      ])).digest('hex');
      inserted += Number(stmt.run(Number(groupId), fingerprint, entry.actorId, entry.actorName ?? null,
        entry.targetId ?? null, entry.targetName ?? null, entry.actionType, entry.description ?? null,
        JSON.stringify(details), entry.createdAt, savedAt).changes);
    }
    return inserted;
  }

  listIncidentArchive(groupId, { limit = 50, offset = 0 } = {}) {
    limit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 50)));
    offset = Math.max(0, Math.min(1000000, Math.trunc(Number(offset) || 0)));
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM incident_archive WHERE group_id = ?').get(Number(groupId)).n;
    const rows = this.db.prepare(`SELECT actor_id, actor_name, target_id, target_name, action_type, description, details, created_at, saved_at
      FROM incident_archive WHERE group_id = ? ORDER BY created_at DESC, fingerprint DESC LIMIT ? OFFSET ?`).all(Number(groupId), limit, offset)
      .map((row) => ({ ...row, details: safeJsonParse(row.details, null) }));
    return { total, rows, limit, offset };
  }

  countActionsSince(groupId, since, predicate = {}) {
    const where = ['group_id = ?', 'created_at >= ?'];
    const args = [Number(groupId), since];
    if (predicate.actionType) {
      where.push('action_type = ?');
      args.push(predicate.actionType);
    }
    if (predicate.actorId !== undefined && predicate.actorId !== null) {
      where.push('actor_id = ?');
      args.push(Number(predicate.actorId));
    }
    return this.db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE ${where.join(' AND ')}`).get(...args).n;
  }

  setActionFlags(id, { flagged, flagReason, revertStatus }) {
    const parts = [];
    const args = [];
    if (flagged !== undefined) {
      parts.push('flagged = ?');
      args.push(flagged ? 1 : 0);
    }
    if (flagReason !== undefined) {
      parts.push('flag_reason = ?');
      args.push(flagReason);
    }
    if (revertStatus !== undefined) {
      parts.push('revert_status = ?');
      args.push(revertStatus);
    }
    if (!parts.length) return;
    args.push(Number(id));
    this.db.prepare(`UPDATE actions SET ${parts.join(', ')} WHERE id = ?`).run(...args);
  }

  // ---------- alerts ----------
  addAlert(alert) {
    const result = this.db
      .prepare('INSERT INTO alerts (group_id, severity, kind, title, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        Number(alert.groupId),
        alert.severity ?? 'warning',
        alert.kind ?? 'general',
        alert.title,
        alert.detail ?? null,
        alert.createdAt ?? nowIso(),
      );
    return Number(result.lastInsertRowid);
  }

  listAlerts({ groupId, limit = 50, severity, acknowledged } = {}) {
    const where = [];
    const args = [];
    if (groupId) {
      where.push('group_id = ?');
      args.push(Number(groupId));
    }
    if (severity) {
      where.push('severity = ?');
      args.push(severity);
    }
    if (acknowledged === 0 || acknowledged === '0') where.push('acknowledged = 0');
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM alerts ${clause} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...args, Math.min(Number(limit) || 50, 500));
  }

  acknowledgeAlert(id) {
    this.db.prepare('UPDATE alerts SET acknowledged = 1 WHERE id = ?').run(Number(id));
  }

  acknowledgeAllAlerts(groupId) {
    if (groupId) {
      this.db.prepare('UPDATE alerts SET acknowledged = 1 WHERE group_id = ?').run(Number(groupId));
    } else {
      this.db.prepare('UPDATE alerts SET acknowledged = 1').run();
    }
  }

  // ---------- reverts ----------
  addRevert(revert) {
    const result = this.db
      .prepare(
        `INSERT INTO reverts (group_id, action_id, kind, target_user_id, target_name, from_role, to_role, status, message, automated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Number(revert.groupId),
        revert.actionId ?? null,
        revert.kind,
        revert.targetUserId ?? null,
        revert.targetName ?? null,
        revert.fromRole ?? null,
        revert.toRole ?? null,
        revert.status,
        revert.message ?? null,
        revert.automated ? 1 : 0,
        nowIso(),
      );
    return Number(result.lastInsertRowid);
  }

  listReverts({ groupId, kind, limit = 50 } = {}) {
    const conditions = [];
    const args = [];
    if (groupId) { conditions.push('group_id = ?'); args.push(Number(groupId)); }
    if (kind) { conditions.push('kind = ?'); args.push(kind); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM reverts ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...args, Math.min(Number(limit) || 50, 500));
  }

  listRevertsPage({ groupId, kind, limit = 50, offset = 0 }) {
    limit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 50)));
    offset = Math.max(0, Math.min(1000000, Math.trunc(Number(offset) || 0)));
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM reverts WHERE group_id = ? AND kind = ?').get(Number(groupId), kind).n;
    const rows = this.db.prepare('SELECT * FROM reverts WHERE group_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?').all(Number(groupId), kind, limit, offset);
    return { rows, total, limit, offset };
  }

  // ---------- recovery queue ----------
  addRecovery(entry) {
    const existing = this.db
      .prepare("SELECT * FROM recovery WHERE group_id = ? AND user_id = ? AND status = 'pending'")
      .get(Number(entry.groupId), Number(entry.userId));
    if (existing) return existing.id;
    const result = this.db
      .prepare(
        `INSERT INTO recovery (group_id, user_id, username, role_id, role_name, reason, action_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        Number(entry.groupId),
        Number(entry.userId),
        entry.username ?? null,
        entry.roleId ?? null,
        entry.roleName ?? null,
        entry.reason ?? null,
        entry.actionId ?? null,
        nowIso(),
      );
    return Number(result.lastInsertRowid);
  }

  listRecovery(groupId, status = 'pending') {
    return this.db
      .prepare('SELECT * FROM recovery WHERE group_id = ? AND status = ? ORDER BY created_at DESC')
      .all(Number(groupId), status);
  }

  resolveRecovery(id, status = 'restored') {
    this.db.prepare('UPDATE recovery SET status = ?, restored_at = ? WHERE id = ?').run(status, nowIso(), Number(id));
  }
}

function hydrateGroup(row) {
  return {
    id: row.id,
    name: row.name,
    iconUrl: row.icon_url,
    apiKey: decryptSecret(row.api_key),
    cookie: decryptSecret(row.cookie),
    oauthAccessToken: decryptSecret(row.oauth_access_token),
    oauthRefreshToken: decryptSecret(row.oauth_refresh_token),
    oauthAccessExpiresAt: row.oauth_access_expires_at,
    webhookUrl: row.webhook_url,
    authStatus: row.auth_status ?? 'unknown',
    authDetail: row.auth_detail ?? null,
    apiKeyStatus: row.api_key_status ?? 'unknown',
    cookieStatus: row.cookie_status ?? 'unknown',
    oauthStatus: row.oauth_status ?? 'not_configured',
    connectionStatus: row.connection_status ?? 'unknown',
    connectionDetail: row.connection_detail ?? null,
    lastAuthCheckedAt: row.last_auth_checked_at ?? null,
    lastSuccessfulAuditAt: row.last_successful_audit_at ?? null,
    lastSyncStatus: row.last_sync_status ?? 'never',
    lastSyncDetail: row.last_sync_detail ?? null,
    pollFailureCount: Number(row.poll_failure_count ?? 0),
    nextPollAt: row.next_poll_at ?? null,
    lastLogAt: row.last_log_at ?? null,
    lastFullSyncAt: row.last_full_sync_at ?? null,
    lastMemberSyncAt: row.last_member_sync_at ?? null,
    enabled: Boolean(row.enabled),
    policy: { ...DEFAULT_POLICY, ...(safeJsonParse(row.policy, {}) ?? {}) },
    lastPolledAt: row.last_polled_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

export function parsePolicyJson(text) {
  return safeJsonParse(text, null);
}
