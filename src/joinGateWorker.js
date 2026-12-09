// Worker thread side of the join gate.
//
// Reads its group config from the database, runs one gate pass per interval,
// and asks the host to perform the actual Roblox writes (so credentials never
// leave the main process).
import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './db.js';
import { config } from './config.js';
import { GroupApi, getUsersByIds, getUserById } from './roblox/client.js';
import { joinGateConfigOf } from './joinGateConfig.js';

const { groupId } = workerData;
const TICK_MS = 45_000;
let store;
let running = false;

function openStore() {
  if (!store) store = new Store(config.dbFile);
  return store;
}

async function runOnce() {
  if (running) return;
  running = true;
  try {
    const db = openStore();
    const group = db.getGroup(groupId);
    if (!group || !group.enabled || group.policy.mode === 'off') return;
    const gate = joinGateConfigOf(group.policy);
    if (!gate.enabled) return;
    if (!group.cookie && !group.apiKey) return;

    const api = new GroupApi(group);
    const joins = await recentJoins(db, group, api, gate);
    if (!joins.length) return emit({ type: 'result', summary: { checked: 0, kicked: 0, skipped: 0 } });

    let users = new Map();
    try {
      users = await getUsersByIds(joins.map((j) => j.userId));
    } catch {
      /* fall through to per-user lookups */
    }

    const pending = gate.requireJoinRequest ? await pendingIds(api) : null;
    const summary = { checked: 0, kicked: 0, skipped: 0 };

    for (const join of joins) {
      const user = users.get(join.userId) ?? (await lookup(join.userId));
      const verdict = evaluate(db, group, gate, join, user, pending);
      summary.checked += 1;
      if (!verdict.actionable) {
        summary.skipped += 1;
        continue;
      }
      const reason = verdict.reasons.join('; ');
      if (gate.dryRun || group.policy.dryRun) {
        emit({
          type: 'alert',
          severity: 'info',
          kind: 'join-gate',
          title: `Join gate would remove ${user?.name ?? join.username ?? join.userId}`,
          detail: `${reason} (dry run)`,
        });
        summary.skipped += 1;
        continue;
      }
      try {
        await api.kick(join.userId);
        db.removeMember(groupId, join.userId);
        summary.kicked += 1;
        emit({
          type: 'alert',
          severity: 'warning',
          kind: 'join-gate',
          title: `Join gate kicked ${user?.name ?? join.username ?? join.userId}`,
          detail: `${reason}. Account created ${
            user?.created ? new Date(user.created).toISOString().slice(0, 10) : 'unknown'
          }.`,
        });
      } catch (err) {
        emit({
          type: 'alert',
          severity: 'warning',
          kind: 'join-gate-failed',
          title: `Join gate could not kick ${join.username ?? join.userId}`,
          detail: `${reason}\n${err.message}`,
        });
      }
    }
    emit({ type: 'result', summary });
  } catch (err) {
    emit({ type: 'error', message: err.message });
  } finally {
    running = false;
  }
}

function emit(message) {
  parentPort?.postMessage(message);
}

async function recentJoins(db, group, api, gate) {
  const cutoff = Date.now() - gate.windowMinutes * 60_000;
  const out = new Map();
  for (const actionType of ['AcceptJoinRequest', 'JoinGroup']) {
    let entries = [];
    try {
      entries = (await api.fetchAuditLog({ limit: 100, actionType })).entries;
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.targetId || out.has(entry.targetId)) continue;
      const ts = new Date(entry.createdAt).getTime();
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      if (gate.protectedRank > 0 && entry.newRoleId) {
        const role = db.findRole(group.id, { roleId: entry.newRoleId });
        if (role && role.rank >= gate.protectedRank) continue;
      }
      out.set(entry.targetId, {
        userId: entry.targetId,
        username: entry.targetName,
        joinedAt: entry.createdAt,
      });
    }
  }
  return [...out.values()];
}

async function pendingIds(api) {
  const requests = await api.listJoinRequests();
  return new Set(requests.map((r) => Number(r.userId)));
}

async function lookup(userId) {
  try {
    const user = await getUserById(userId);
    return { id: user.id, name: user.name, created: user.created, isBanned: user.isBanned };
  } catch {
    return null;
  }
}

function evaluate(db, group, gate, join, user, pending) {
  if (!user) return { actionable: false, reasons: ['account lookup failed'] };

  if (gate.protectedRank > 0) {
    const member = db.getMember(group.id, join.userId);
    if (member && member.rank >= gate.protectedRank) {
      return { actionable: false, reasons: ['member rank is protected'] };
    }
  }
  if ((group.policy.watchTargetIds ?? []).map(Number).includes(Number(join.userId))) {
    return { actionable: false, reasons: ['account is watch-listed'] };
  }

  const reasons = [];
  if (gate.minAccountAgeDays > 0) {
    const created = new Date(user.created ?? 0).getTime();
    if (!Number.isFinite(created)) {
      // No creation date means we cannot apply the age rule. Flag it rather
      // than letting a fresh account slip through unchecked.
      reasons.push('account age unknown (no creation date from Roblox)');
    } else {
      const ageDays = (Date.now() - created) / 86_400_000;
      if (ageDays < gate.minAccountAgeDays) {
        reasons.push(`account is ${Math.max(0, Math.floor(ageDays))}d old (minimum ${gate.minAccountAgeDays}d)`);
      }
    }
  }
  if (gate.requireJoinRequest && pending) {
    if (pending.size === 0) {
      // Never mass-kick because the request list came back empty/unreadable.
      return { actionable: false, reasons: ['no join requests available to compare'] };
    }
    if (!pending.has(Number(join.userId))) reasons.push('joined without an approved join request');
  }
  if (gate.flagBanned && user.isBanned) reasons.push('account is moderated/banned');

  return { actionable: reasons.length > 0, reasons };
}

parentPort?.on('message', (msg) => {
  if (msg?.type === 'run') runOnce().catch((err) => emit({ type: 'error', message: err.message }));
});

setInterval(() => runOnce().catch(() => {}), TICK_MS).unref?.();
runOnce().catch(() => {});
