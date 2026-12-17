// Resumable background member synchronization. Pages are staged in SQLite
// and the live cache is replaced only after the complete cursor chain succeeds.
import { GroupApi } from './roblox/client.js';
import { config } from './config.js';
import { logger } from './logger.js';

export class MemberSyncScheduler {
  constructor({ store, intervalHours = config.groupSyncIntervalHours, pagesPerRun = config.groupSyncPagesPerRun }) {
    this.store = store;
    this.intervalHours = Math.max(1, Number(intervalHours) || 6);
    this.pagesPerRun = Math.max(1, Math.min(100, Math.trunc(Number(pagesPerRun) || 20)));
    this.running = false;
    this.timer = null;
    this.lastRun = null;
    this.lastError = null;
    this.completed = 0;
  }

  start() {
    this.stop();
    this.timer = setInterval(() => {
      this.tick().catch((err) => logger.error('Background member sync failed: ' + err.message));
    }, 60_000);
    this.timer.unref?.();
    this.tick().catch((err) => logger.error('Initial background member sync failed: ' + err.message));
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
        const state = this.store.getMemberSyncState(group.id);
        const lastComplete = Date.parse(group.lastFullSyncAt ?? '');
        const due = !Number.isFinite(lastComplete) || now - lastComplete >= this.intervalHours * 60 * 60 * 1000;
        if (!state && !due) continue;
        try {
          await this.syncGroup(group, state);
        } catch (err) {
          this.lastError = err.message;
          const refreshed = this.store.getGroup(group.id);
          const authFailure = err.status === 401 || err.status === 403;
          const detail = String(err.message ?? 'Unknown member sync error').slice(0, 1000);
          const lastLogAt = Date.parse(refreshed?.lastLogAt ?? '');
          const shouldLog = refreshed?.lastSyncDetail !== detail || !Number.isFinite(lastLogAt) || Date.now() - lastLogAt > 5 * 60_000;
          this.store.updateGroupState(group.id, {
            lastSyncStatus: authFailure ? 'authentication_failed' : 'retrying',
            lastSyncDetail: detail,
            connectionStatus: authFailure ? 'auth_required' : 'retrying',
            connectionDetail: detail,
            authStatus: authFailure ? 'manual_required' : undefined,
            authDetail: authFailure ? detail : undefined,
            lastLogAt: shouldLog ? new Date().toISOString() : refreshed?.lastLogAt,
          });
          if (shouldLog) logger.warn(`Group ${group.id}: background member sync paused: ${detail}`);
        }
      }
      this.lastRun = new Date().toISOString();
    } finally {
      this.running = false;
    }
  }

  async syncGroup(group, existingState = null) {
    const api = new GroupApi(group, { store: this.store });
    let state = existingState;
    if (!state) {
      const result = await api.getReadableRoles();
      if (!Array.isArray(result.roles) || !result.roles.length) {
        const error = new Error('Roblox returned no roles; member sync was not started');
        error.status = 502;
        throw error;
      }
      state = this.store.startMemberSync(group.id, result.roles, result.usedPublicFallback);
    }

    let cursor = state.cursor ?? null;
    const visited = new Set();
    let pagesFetched = 0;
    while (pagesFetched < this.pagesPerRun) {
      if (cursor && visited.has(cursor)) throw new Error('Roblox repeated a member-list cursor; sync was paused without advancing it');
      if (cursor) visited.add(cursor);
      const page = await api.listMembersPage(cursor);
      if (page.next && page.next === cursor) throw new Error('Roblox returned the same member-list cursor twice');
      const roles = state.roles ?? [];
      const members = page.members.map((member) => {
        const role = roles.find((item) => Number(item.id) === Number(member.roleId));
        return { ...member, rank: role?.rank ?? member.rank, roleName: role?.name ?? member.roleName };
      });
      state = this.store.stageMemberSyncPage(group.id, state.sync_id, members, page.next);
      cursor = state.cursor;
      pagesFetched += 1;
      if (!cursor) break;
    }

    if (!cursor) {
      const result = this.store.commitMemberSync(group.id);
      this.completed += 1;
      this.lastError = null;
      logger.info(`Group ${group.id}: background member sync completed (${result.memberCount} members, ${result.pageCount} page(s)).`);
      return { complete: true, ...result };
    }

    this.store.updateGroupState(group.id, {
      lastSyncStatus: 'backfilling_members',
      lastSyncDetail: `Member sync staged ${state.page_count} page(s); more pages remain. Live cache is unchanged.`,
    });
    return { complete: false, pagesFetched, cursorPending: true };
  }

  status() {
    return {
      enabled: Boolean(this.timer),
      intervalHours: this.intervalHours,
      pagesPerRun: this.pagesPerRun,
      running: this.running,
      lastRun: this.lastRun,
      lastError: this.lastError,
      completed: this.completed,
    };
  }
}
