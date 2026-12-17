// Background poller: pulls audit logs, detects abuse, optionally reverts, and
// raises alerts. Runs one pass per group on an interval.
import { GroupApi, JOIN_AUDIT_TYPES, normalizeAuditEntry } from './roblox/client.js';
import { config } from './config.js';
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
    this.maxPagesPerStream = config.auditPagesPerPoll ?? 5;
    this.failureLogWindowMs = 5 * 60_000;
  }

  start(intervalSeconds) {
    this.pollIntervalMs = Math.max(10, Number(intervalSeconds) || 20) * 1000;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.tick().catch((err) => logger.error(`Monitor tick failed: ${err.message}`));
    }, this.pollIntervalMs);
    this.timer.unref?.();
    this.tick().catch((err) => logger.error(`Initial monitor tick failed: ${err.message}`));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      for (const group of this.store.listGroups()) {
        if (!group.enabled) continue;
        if (group.nextPollAt && Date.parse(group.nextPollAt) > now) continue;
        try {
          await this.pollGroup(group);
        } catch (err) {
          const failureCount = Number(group.pollFailureCount || 0) + 1;
          const authFailure = err.status === 401 || err.status === 403;
          const retryBase = authFailure ? 10 * 60_000 : Math.max(30_000, this.pollIntervalMs);
          const delay = Math.min(
            retryBase * (authFailure ? Math.min(failureCount, 6) : 2 ** Math.min(failureCount - 1, 6)),
            (config.pollBackoffMaxMinutes ?? 60) * 60_000,
          );
          const nextPollAt = new Date(Date.now() + delay).toISOString();
          const message = String(err.message ?? 'Unknown Roblox API error').slice(0, 1000);
          const sameMessage = group.lastSyncDetail === message;
          const lastLog = Date.parse(group.lastLogAt ?? '');
          const shouldLog = !sameMessage || !Number.isFinite(lastLog) || Date.now() - lastLog >= this.failureLogWindowMs;
          this.store.updateGroupState(group.id, {
            lastError: message,
            authStatus: authFailure ? 'manual_required' : (group.authStatus === 'manual_required' ? 'manual_required' : 'degraded'),
            authDetail: authFailure ? message : group.authDetail,
            connectionStatus: authFailure ? 'auth_required' : 'retrying',
            connectionDetail: message,
            lastSyncStatus: authFailure ? 'authentication_failed' : 'retrying',
            lastSyncDetail: message,
            pollFailureCount: failureCount,
            nextPollAt,
            lastLogAt: shouldLog ? new Date().toISOString() : group.lastLogAt,
          });
          if (shouldLog) {
            if (authFailure) logger.error(`Group ${group.id}: authentication required: ${message}. Retrying after ${Math.round(delay / 60_000)} minute(s).`);
            else logger.warn(`Group ${group.id}: temporary API interruption: ${message}. Retrying after ${Math.round(delay / 1000)} second(s).`);
          }
        }
      }
      this.lastRun = new Date().toISOString();
    } finally {
      this.running = false;
    }
  }

  async fetchAuditStream(api, group, stream) {
    const state = this.store.getAuditSyncState(group.id, stream);
    const actionType = stream === 'all' ? undefined : stream;
    const fetchPage = (cursor) => api.fetchAuditLog({
      limit: 100,
      cursor: cursor || undefined,
      actionType,
      sortOrder: 'Desc',
    });
    const head = await fetchPage(null);
    if (!Array.isArray(head?.entries)) throw new Error(`Roblox returned an invalid ${stream} audit page`);
    const entries = [...head.entries];
    let cursor = state?.backfill_cursor || head.next || null;
    let pages = 1;
    let cursorReset = false;
    const seenCursors = new Set();

    while (cursor && pages < this.maxPagesPerStream) {
      if (seenCursors.has(cursor)) throw new Error(`Roblox repeated the ${stream} audit cursor; synchronization was stopped without advancing it`);
      seenCursors.add(cursor);
      let page;
      try {
        page = await fetchPage(cursor);
      } catch (err) {
        // Old opaque cursors can expire. Restart from the current head page;
        // fingerprints make this safe, while authentication failures remain fatal.
        if ([400, 404].includes(err.status) && state?.backfill_cursor && !cursorReset && cursor !== head.next) {
          cursor = head.next || null;
          cursorReset = true;
          seenCursors.clear();
          if (!cursor) break;
          continue;
        }
        throw err;
      }
      if (!Array.isArray(page?.entries)) throw new Error(`Roblox returned an invalid ${stream} audit page`);
      entries.push(...page.entries);
      pages += 1;
      cursor = page.next || null;

      // On routine polling, stop as soon as the fetched history crosses the
      // last successful timestamp. Keep the boundary page for same-time events.
      if (!state?.backfill_cursor && state?.last_imported_at && page.entries.length) {
        const oldest = Math.min(...page.entries.map((entry) => Date.parse(entry.createdAt)).filter(Number.isFinite));
        const watermark = Date.parse(state.last_imported_at);
        if (Number.isFinite(oldest) && Number.isFinite(watermark) && oldest < watermark) {
          cursor = null;
          break;
        }
      }
    }

    const importedAt = entries.reduce((latest, entry) => {
      const time = Date.parse(entry.createdAt);
      return Number.isFinite(time) && time > latest ? time : latest;
    }, Date.parse(state?.last_imported_at ?? '') || 0);
    return {
      stream,
      entries,
      pages,
      nextCursor: cursor,
      importedAt: importedAt ? new Date(importedAt).toISOString() : state?.last_imported_at ?? null,
      authMethod: head.authMethod ?? 'unknown',
      apiKeyRejected: Boolean(head.apiKeyRejected || api.apiKeyInvalid),
      cursorReset,
    };
  }

  async pollGroup(group) {
    if (!group.apiKey && !group.cookie) {
      const detail = group.oauthRefreshToken
        ? 'OAuth is configured for Open Cloud, but the legacy Roblox audit endpoint still requires an API key or .ROBLOSECURITY cookie.'
        : 'Add an Open Cloud API key or .ROBLOSECURITY cookie to enable audit synchronization.';
      this.store.updateGroupState(group.id, {
        authStatus: 'manual_required',
        authDetail: detail,
        connectionStatus: 'auth_required',
        connectionDetail: detail,
        lastSyncStatus: 'authentication_required',
        lastSyncDetail: detail,
      });
      return { skipped: true, manualAuthenticationRequired: true };
    }

    const api = new GroupApi(group, { store: this.store });
    const policy = group.policy;
    let fresh, usedPublicFallback, apiKeyRejected;
    try {
      ({ roles: fresh, usedPublicFallback, apiKeyRejected } = await api.getReadableRoles());
    } catch (err) {
      err.message = `Role refresh failed: ${err.message}`;
      throw err;
    }
    if (!fresh.length) {
      const err = new Error('Role refresh failed: Roblox returned no roles');
      err.status = 502;
      throw err;
    }
    // Use the fresh role response for this cycle, but don't persist it until
    // every audit stream has completed successfully.
    const roles = fresh;
    const rolesById = rolesByRankMap(roles);

    // Fetch every stream before committing anything. A 401/403 from any
    // stream aborts the whole cycle, so no cursor or action record is advanced.
    const streams = ['all', ...JOIN_AUDIT_TYPES];
    const streamResults = [];
    for (const stream of streams) {
      streamResults.push(await this.fetchAuditStream(api, group, stream));
    }

    if (!usedPublicFallback) this.store.replaceRoles(group.id, fresh);
    const allEntries = [];
    for (const result of streamResults) allEntries.push(...result.entries);
    allEntries.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const inserted = this.store.insertActionsBatch(group.id, allEntries);
    this.actionsSinceStart += inserted.length;

    const streamSuccessAt = new Date().toISOString();
    for (const result of streamResults) {
      this.store.saveAuditSyncState(group.id, result.stream, {
        backfillCursor: result.nextCursor,
        lastSuccessAt: streamSuccessAt,
        lastImportedAt: result.importedAt,
        lastPageCount: result.pages,
        status: result.nextCursor ? 'backfilling' : 'current',
        detail: result.cursorReset ? 'A stale paging cursor was reset; synchronization restarted from the newest page.' : null,
      });
    }

    const latestGroup = this.store.getGroup(group.id);
    const auditUsedCookie = streamResults.some((result) => result.authMethod === 'cookie');
    const keyRejected = Boolean(apiKeyRejected || streamResults.some((result) => result.apiKeyRejected));
    const publicRoleFallback = Boolean(usedPublicFallback);
    const backfilling = streamResults.some((result) => result.nextCursor);
    const nowIso = new Date().toISOString();
    let authDetail = null;
    if (keyRejected) {
      authDetail = auditUsedCookie
        ? 'The Open Cloud API key was rejected. Audit reads are continuing through the saved cookie. Replace the API key manually to restore full Open Cloud access.'
        : 'The Open Cloud API key was rejected by Roblox. Replace it manually to restore Open Cloud access.';
    } else if (publicRoleFallback) {
      authDetail = 'Private roles were unavailable. Public roles are being used for read-only monitoring; automated reverts are paused.';
    } else if (!group.apiKey && auditUsedCookie) {
      authDetail = 'Audit reads are using the saved Roblox cookie. An Open Cloud API key is recommended for full Open Cloud access.';
    } else if (api.oauthStatus === 'valid') {
      authDetail = 'Open Cloud OAuth authorization is active and refreshes automatically when supported.';
    }
    const connectionStatus = keyRejected || publicRoleFallback ? 'degraded' : auditUsedCookie ? 'limited' : 'healthy';
    this.store.updateGroupState(group.id, {
      lastPolledAt: nowIso,
      lastSuccessfulAuditAt: nowIso,
      lastError: keyRejected || publicRoleFallback ? authDetail : null,
      authStatus: keyRejected || publicRoleFallback ? 'degraded' : group.apiKey || group.oauthRefreshToken ? 'valid' : 'limited',
      authDetail,
      apiKeyStatus: keyRejected ? 'invalid' : group.apiKey ? 'valid' : 'not_configured',
      cookieStatus: auditUsedCookie ? 'valid' : group.cookie ? (group.cookieStatus === 'invalid' ? 'invalid' : 'configured') : 'not_configured',
      oauthStatus: api.oauthStatus ?? (group.oauthRefreshToken ? 'configured' : 'not_configured'),
      connectionStatus,
      connectionDetail: authDetail ?? 'Roblox endpoints are reachable.',
      lastAuthCheckedAt: nowIso,
      lastSyncStatus: backfilling ? 'backfilling' : 'complete',
      lastSyncDetail: `${streamResults.length} audit stream(s), ${inserted.length} new event(s), ${allEntries.length} fetched row(s)${backfilling ? '; older pages remain' : ''}`,
      pollFailureCount: 0,
      nextPollAt: new Date(Date.now() + this.pollIntervalMs).toISOString(),
      lastLogAt: inserted.length || group.connectionStatus !== connectionStatus ? nowIso : group.lastLogAt,
    });

    if (keyRejected || publicRoleFallback) {
      if (group.connectionStatus !== 'degraded') logger.warn(`Group ${group.id}: Open Cloud access is degraded; audit continuity is using the available read-only fallback.`);
    } else if (group.connectionStatus !== connectionStatus) {
      logger.info(`Group ${group.id}: Roblox API connection recovered; audit synchronization is ${connectionStatus}.`);
    }
    if (inserted.length) logger.info(`Group ${group.id}: imported ${inserted.length} new audited action(s); ${allEntries.length - inserted.length} duplicate(s) ignored.`);

    const hydrated = publicRoleFallback && latestGroup.policy.mode === 'revert'
      ? { ...latestGroup, policy: { ...latestGroup.policy, mode: 'alert' } }
      : latestGroup;
    const ownerId = await this.resolveOwnerId(hydrated).catch(() => null);

    // New records are imported atomically. Unprocessed records stay queued and
    // are retried after detection failures without being re-imported.
    const pending = this.store.listUnprocessedActions(group.id, 1000);
    let processingFailures = 0;
    for (const row of pending) {
      let entry;
      try {
        const raw = row.raw ? JSON.parse(row.raw) : null;
        entry = raw ? normalizeAuditEntry(raw) : {
          actionType: row.action_type,
          actorId: row.actor_id,
          actorName: row.actor_name,
          targetId: row.target_id,
          targetName: row.target_name,
          oldRoleId: row.old_role_id,
          oldRoleName: row.old_role_name,
          newRoleId: row.new_role_id,
          newRoleName: row.new_role_name,
          description: row.description,
          createdAt: row.created_at,
        };
        entry = { ...entry, id: row.id, row };
        await this.handleEntry({ group: hydrated, entry, rolesById, ownerId });
        this.store.markActionProcessed(row.id);
      } catch (err) {
        processingFailures += 1;
        this.store.markActionProcessingError(row.id, err.message);
      }
    }
    let processingLogAt = group.lastLogAt;
    if (processingFailures) {
      const sameError = group.lastSyncStatus === 'partial' && group.lastSyncDetail === `${processingFailures} audit action(s) still need detection processing.`;
      const lastLog = Date.parse(group.lastLogAt ?? '');
      if (!sameError || !Number.isFinite(lastLog) || Date.now() - lastLog >= this.failureLogWindowMs) {
        logger.warn(`Group ${group.id}: ${processingFailures} action(s) remain queued for detection retry.`);
        processingLogAt = new Date().toISOString();
      }
    }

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
      lastSyncStatus: processingFailures ? 'partial' : (backfilling ? 'backfilling' : 'complete'),
      lastSyncDetail: processingFailures
        ? `${processingFailures} audit action(s) still need detection processing.`
        : `${streamResults.length} audit stream(s) synchronized successfully.`,
      lastLogAt: processingLogAt,
    });
    return {
      readOnlyFallback: usedPublicFallback,
      apiKeyRejected,
      imported: inserted.length,
      fetched: allEntries.length,
      backfilling,
    };
  }

  async handleEntry({ group, entry, rolesById, ownerId }) {
    if (!['ChangeRank', 'RemoveMember', 'BanMember', 'JoinGroup', 'LeaveGroup', 'AcceptJoinRequest', 'UpdateRolesetRank', 'DeleteRoleset'].includes(entry.actionType)) {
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
