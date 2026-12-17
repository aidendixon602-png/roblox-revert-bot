// Background poller: pulls audit logs, detects abuse, optionally reverts, and
// raises alerts. Runs one pass per group on an interval.
import { GroupApi, JOIN_AUDIT_TYPES } from './roblox/client.js';
import { evaluateCluster, evaluateEntry, evaluateStorm, rolesByRankMap, SEVERITY } from './detector.js';
import { RevertEngine } from './revert.js';
import { joinGateConfigOf } from './joinGateConfig.js';
import { maybeNotify } from './notify.js';
import { logger } from './logger.js';

export class Monitor {
  constructor({ store }) {
    this.store = store;
    this.reverter = new RevertEngine({ store, logger });
    this.timer = null;
    this.running = false;
    this.lastRun = null;
    this.pollIntervalMs = 20_000;
    this.alertsSinceStart = 0;
    this.actionsSinceStart = 0;
    this.groupHealth = new Map();
  }

  start(intervalSeconds) {
    this.pollIntervalMs = Math.max(10, Number(intervalSeconds) || 20) * 1000;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.tick().catch((err) => logger.error(`Monitor tick failed: ${err.message}`));
    }, this.pollIntervalMs);
    this.timer.unref?.();
    // Kick off immediately (fire and forget).
    this.tick().catch((err) => logger.error(`Initial monitor tick failed: ${err.message}`));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getConnectionStatus(groupId) {
    const state = this.groupHealth.get(Number(groupId));
    if (state) return { ...state, retryInSeconds: Math.max(0, Math.ceil((state.nextRetryAt ?? 0) - Date.now()) / 1000) };
    const group = this.store.getGroup(groupId);
    return {
      status: group?.apiKey || group?.cookie ? 'pending' : 'missing_credentials',
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastError: group?.lastError ?? null,
      manualActionRequired: false,
      retryInSeconds: 0,
    };
  }

  resetGroupConnection(groupId) {
    const previous = this.getConnectionStatus(groupId);
    this.groupHealth.set(Number(groupId), {
      status: 'pending', consecutiveFailures: 0, lastSuccessAt: previous.lastSuccessAt ?? null,
      lastError: null, nextRetryAt: 0, manualActionRequired: false,
    });
    logger.info(`Group ${groupId}: credentials changed; connection checks resumed immediately.`);
  }

  setGroupHealth(groupId, patch) {
    const previous = this.groupHealth.get(Number(groupId)) ?? {
      status: 'pending', consecutiveFailures: 0, lastSuccessAt: null,
      lastError: null, nextRetryAt: 0, manualActionRequired: false,
    };
    const next = { ...previous, ...patch };
    this.groupHealth.set(Number(groupId), next);
    if (previous.status !== next.status) {
      logger.info(`Group ${groupId}: connection status ${previous.status} -> ${next.status}`);
    }
    return next;
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const group of this.store.listGroups()) {
        if (!group.enabled) continue;
        const health = this.getConnectionStatus(group.id);
        if (!group.apiKey && !group.cookie) {
          this.setGroupHealth(group.id, { status: 'missing_credentials', manualActionRequired: true, lastError: 'Add an Open Cloud API key or Roblox cookie.' });
          continue;
        }
        if (health.nextRetryAt && health.nextRetryAt > Date.now()) continue;
        try {
          const result = await this.pollGroup(group);
          const previous = this.getConnectionStatus(group.id);
          const warning = result?.credentialWarning === true;
          const warningMessage = result?.readOnlyFallback
            ? 'Open Cloud key rejected; using public roles and cookie audit. Protection auto-reverts paused. Private roles may be missing.'
            : 'Open Cloud authentication rejected for at least one read; cookie fallback active. Check the key and its group permissions.';
          this.setGroupHealth(group.id, {
            status: warning ? 'credential_warning' : 'connected',
            consecutiveFailures: 0,
            lastSuccessAt: new Date().toISOString(),
            lastError: warning ? warningMessage : null,
            nextRetryAt: 0,
            manualActionRequired: warning,
          });
          this.store.updateGroupState(group.id, { lastError: warning ? warningMessage : null });
          if (previous.status === 'disconnected' || previous.status === 'reauth_required') {
            logger.info(`Group ${group.id}: Roblox connection recovered.`);
          }
        } catch (err) {
          const previous = this.getConnectionStatus(group.id);
          const failures = (previous.consecutiveFailures ?? 0) + 1;
          const authFailure = [401, 403].includes(err.status);
          const delayMs = authFailure
            ? 15 * 60_000
            : Math.min(15 * 60_000, 30_000 * (2 ** Math.min(failures - 1, 5)));
          const status = authFailure ? 'reauth_required' : 'disconnected';
          const nextRetryAt = Date.now() + delayMs;
          const message = String(err.message ?? 'Roblox connection failed').slice(0, 500);
          this.setGroupHealth(group.id, {
            status, consecutiveFailures: failures, lastError: message,
            nextRetryAt, manualActionRequired: authFailure,
          });
          this.store.updateGroupState(group.id, { lastError: message });
          if (previous.status !== status || failures === 1 || failures % 5 === 0) {
            logger.warn(`Group ${group.id}: ${authFailure ? 'authentication rejected' : 'connection interrupted'}; retry in ${Math.ceil(delayMs / 1000)}s. ${message}`);
          }
        }
      }
      this.lastRun = new Date().toISOString();
    } finally {
      this.running = false;
    }
  }

  async pollGroup(group) {
    if (!group.apiKey && !group.cookie) {
      // Nothing to authenticate the audit log with yet.
      logger.debug(`Group ${group.id}: skipping poll (no API key or cookie configured)`);
      return;
    }
    const api = new GroupApi(group);
    const policy = group.policy;

    // Rank-based detection and remediation require current role data. A failed
    // refresh must not silently use missing or stale roles, or hide its cause.
    let fresh, usedPublicFallback;
    try {
      ({ roles: fresh, usedPublicFallback } = await api.getReadableRoles());
    } catch (err) {
      const wrapped = new Error(`Role refresh failed: ${err.message}`);
      wrapped.status = err.status;
      wrapped.code = err.code;
      throw wrapped;
    }
    if (!fresh.length) throw new Error('Role refresh failed: Roblox returned no roles');
    // A public fallback may omit private roles. Do not replace a complete cache
    // with it or use it for automatic remediation.
    if (!usedPublicFallback) this.store.replaceRoles(group.id, fresh);
    const roles = usedPublicFallback ? fresh : this.store.listRoles(group.id).map((r) => ({ ...r, id: r.role_id }));
    const rolesById = rolesByRankMap(roles);

    // Keep a fallback poll on the cookie consistently, including filtered pages.
    const auditApi = usedPublicFallback ? new GroupApi({ ...group, apiKey: null }) : api;
    let page;
    let auditUsedCookieFallback = usedPublicFallback;
    try {
      page = await auditApi.fetchAuditLog({ limit: 100, sortOrder: 'Desc' });
      auditUsedCookieFallback ||= page.authSource === 'cookie';
    } catch (err) {
      this.store.updateGroupState(group.id, { lastError: err.message, lastPolledAt: new Date().toISOString() });
      throw err;
    }

    // Roblox omits JoinGroup / LeaveGroup from unfiltered audit pages, so join
    // activity has to be pulled with an explicit actionType or the join-wave
    // heuristic can never see anything. Failures here are non-fatal.
    const joinEntries = [];
    for (const actionType of JOIN_AUDIT_TYPES) {
      try {
        const joinPage = await auditApi.fetchAuditLog({ limit: 50, actionType, sortOrder: 'Desc' });
        auditUsedCookieFallback ||= joinPage.authSource === 'cookie';
        joinEntries.push(...joinPage.entries);
      } catch (err) {
        // Do not commit a partial audit batch if any required filtered page
        // fails. The next poll retries the complete read before importing.
        const wrapped = new Error(`${actionType} audit page failed: ${err.message}`);
        wrapped.status = err.status;
        wrapped.code = err.code;
        throw wrapped;
      }
    }
    page.entries.push(...joinEntries);

    const storedGroup = this.store.getGroup(group.id);
    const hydrated = usedPublicFallback && storedGroup.policy.mode === 'revert'
      ? { ...storedGroup, policy: { ...storedGroup.policy, mode: 'alert' } }
      : storedGroup;
    const newEntries = [];
    for (const entry of page.entries) {
      const id = this.store.insertAction(group.id, entry);
      if (id !== null) {
        // Keep the normalized entry for detection, but hand the stored row to
        // the revert engine (it works with snake_case columns).
        newEntries.push({ ...entry, id, row: this.store.getAction(id) });
        this.actionsSinceStart += 1;
      }
    }

    if (newEntries.length) {
      logger.info(`Group ${group.id}: ${newEntries.length} new audited action(s)`);
    }

    const ownerId = await this.resolveOwnerId(hydrated).catch(() => null);

    for (const entry of newEntries) {
      await this.handleEntry({ group: hydrated, entry, rolesById, ownerId });
    }

    // Group-level heuristics run once per poll.
    const clusterFindings = evaluateCluster({
      group: hydrated,
      store: this.store,
      entries: this.store.listActions(group.id, { limit: 100 }).rows,
      windowMinutes: Math.max(policy.windowMinutes, 10),
    });
    const stormFindings = evaluateStorm({
      group: hydrated,
      store: this.store,
      windowMinutes: Math.max(policy.windowMinutes, 10),
    });
    for (const finding of [...clusterFindings, ...stormFindings]) {
      await this.handleFinding({ group: hydrated, finding, entry: null, rolesById });
    }

    this.store.updateGroupState(group.id, {
      lastPolledAt: new Date().toISOString(),
      lastError: usedPublicFallback
        ? 'Open Cloud key rejected; using public roles and cookie audit. Protection auto-reverts paused. Private roles may be missing.'
        : auditUsedCookieFallback ? 'Open Cloud audit authentication was rejected; audit polling is using the cookie fallback.' : null,
    });
    return { readOnlyFallback: usedPublicFallback, credentialWarning: auditUsedCookieFallback };
  }

  async handleEntry({ group, entry, rolesById, ownerId }) {
    if (!['ChangeRank', 'RemoveMember', 'BanMember', 'JoinGroup', 'AcceptJoinRequest', 'UpdateRolesetRank', 'DeleteRoleset'].includes(entry.actionType)) {
      return;
    }
    const findings = evaluateEntry({ entry, group, store: this.store, rolesByRank: rolesById, ownerId });
    for (const finding of findings) {
      await this.handleFinding({ group, finding, entry, rolesById });
    }
  }

  async handleFinding({ group, finding, entry, rolesById }) {
    const policy = group.policy;
    const alertId = this.store.addAlert({
      groupId: group.id,
      severity: finding.severity,
      kind: finding.code,
      title: finding.title,
      detail: finding.detail,
    });
    this.alertsSinceStart += 1;
    logger.warn(`[${finding.severity}] Group ${group.id}: ${finding.title}`);

    if (entry) {
      this.store.setActionFlags(entry.id, { flagged: 1, flagReason: finding.code });
    }

    const actorId = entry?.actorId ?? null;
    const targetId = entry?.targetId ?? null;
    const byActor = ['mass-rank', 'mass-kick', 'compromised-chain'].includes(finding.code);
    const targetScoped = ['rank-above-ceiling', 'rank-jump', 'protected-target'].includes(finding.code);
    const identity = byActor ? actorId : targetScoped ? targetId : null;
    const incidentKey = identity === null || identity === undefined ? finding.code : finding.code + ':' + identity;
    const incident = this.store.upsertIncident({
      groupId: group.id,
      incidentKey,
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
      alertId,
      actionId: entry?.id ?? null,
      actorId,
      targetId,
    });
    const alertRow = this.store.listAlerts({ groupId: group.id, limit: 1 })[0];
    await maybeNotify({ group, alert: { ...alertRow, severity: finding.severity, title: finding.title, detail: finding.detail }, incidentId: incident.id, logger });

    if (policy.mode !== 'revert') return;

    // --- automated remediation ---
    const shouldRevertEntry =
      entry &&
      ((finding.code === 'rank-above-ceiling' || finding.code === 'protected-target' || finding.code === 'rank-jump') &&
        policy.autoRevertRanks) ||
      ((finding.code === 'mass-kick') && policy.autoRevertKicks);

    if (shouldRevertEntry) {
      const result = await this.reverter.revertAction({ group, action: entry.row ?? entry, automated: true });
      logger.info(`Auto-revert ${result.status} for action ${entry.id}: ${result.message}`);
    }

    if (finding.code === 'mass-rank' || finding.code === 'mass-kick' || finding.code === 'compromised-chain') {
      const since = new Date(Date.now() - policy.windowMinutes * 60_000).toISOString();
      if (entry?.actorId) {
        const results = await this.reverter.revertActorBurst({
          group,
          actorId: entry.actorId,
          sinceIso: since,
          automated: true,
        });
        const ok = results.filter((r) => r.ok).length;
        logger.info(`Reverted ${ok}/${results.length} actions from actor ${entry.actorId} in group ${group.id}`);
        this.store.addAlert({
          groupId: group.id,
          severity: SEVERITY.info,
          kind: 'auto-remediation',
          title: `Auto-reverted ${ok} action(s) by ${entry.actorName ?? entry.actorId}`,
          detail: results.map((r) => `${r.status}: ${r.message}`).join('\n').slice(0, 3000),
        });
      }
    }

    if (finding.code === 'join-wave' && policy.rejoinKicked === false) {
      // Join waves give us a target list; kicking is handled by the watchdog
      // "kick recent joins" action so a false positive can't nuke real members.
      logger.info(`Join wave in group ${group.id}: review the audit log before acting.`);
    }
  }

  async resolveOwnerId(group) {
    if (this._ownerCache?.has(group.id)) return this._ownerCache.get(group.id);
    const api = new GroupApi(group);
    const info = await api.getGroupInfo();
    const ownerId = info?.owner?.userId ?? null;
    if (!this._ownerCache) this._ownerCache = new Map();
    this._ownerCache.set(group.id, ownerId);
    if (info?.name) this.store.updateGroupState(group.id, { name: info.name });
    return ownerId;
  }
}
