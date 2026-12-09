// Raid / admin-abuse detection.
//
// The detector inspects audit-log entries as they arrive and answers two
// questions for each one:
//   1. Is this individual action dangerous on its own? (rank jumps, ranks
//      above the automation ceiling, edits to protected roles)
//   2. Does this actor look like they are part of a burst? (mass ranks,
//      mass kicks, mass joins, a burst of re-ranks pointing at one account)
//
// Thresholds are per-group (see DEFAULT_POLICY) so small groups can be strict
// while large ones are not spammed by normal staffing traffic.

const DANGEROUS_ACTIONS = new Set(['ChangeRank', 'RemoveMember', 'BanMember', 'UpdateRolesetRank', 'DeleteRoleset']);
const JOIN_ACTIONS = new Set(['JoinGroup', 'AcceptJoinRequest']);
const KICK_ACTIONS = new Set(['RemoveMember', 'BanMember']);

export const SEVERITY = { info: 'info', warning: 'warning', critical: 'critical' };

/**
 * @param {object} params
 * @param {object} params.entry       normalized audit entry
 * @param {object} params.group       stored group (with policy)
 * @param {object} params.store       Store instance (for windowed counting)
 * @param {object} params.rolesByRank rank -> role map for protection checks
 * @param {number|null} params.ownerId
 */
export function evaluateEntry({ entry, group, store, rolesByRank = new Map(), ownerId = null }) {
  const policy = group.policy;
  const findings = [];
  const since = new Date(Date.now() - policy.windowMinutes * 60_000).toISOString();

  if (policy.mode === 'off') return findings;

  const isSelfAction = entry.actorId && entry.actorId === entry.targetId;
  const actorIsTrusted =
    entry.actorId !== null &&
    entry.actorId !== undefined &&
    (entry.actorId === ownerId || (policy.trustedActorIds ?? []).map(Number).includes(Number(entry.actorId)));
  const targetIsProtected =
    entry.targetId !== null &&
    entry.targetId !== undefined &&
    (policy.watchTargetIds ?? []).map(Number).includes(Number(entry.targetId));

  // --- single-action checks -------------------------------------------------
  if (DANGEROUS_ACTIONS.has(entry.actionType) && entry.actorId && !actorIsTrusted) {
    const newRank = roleRank(entry, rolesByRank);
    if (newRank !== null && newRank >= policy.protectedRank) {
      findings.push({
        code: 'rank-above-ceiling',
        severity: SEVERITY.critical,
        title: `${displayName(entry)} gave a rank at or above the protection ceiling (${newRank})`,
        detail: `Protected ranks start at ${policy.protectedRank}. ${entry.actorName ?? 'Unknown'} set ${entry.targetName ?? entry.targetId} to ${entry.newRoleName ?? newRank}.`,
        action: 'revert',
      });
    }
    if (targetIsProtected) {
      findings.push({
        code: 'protected-target',
        severity: SEVERITY.critical,
        title: `Moderation action on a watched account`,
        detail: `${entry.actorName ?? 'Unknown'} performed ${entry.actionType} on watched user ${entry.targetName ?? entry.targetId}.`,
        action: 'revert',
      });
    }
  }

  if (entry.actionType === 'ChangeRank' && entry.actorId && !actorIsTrusted && !isSelfAction) {
    const jump = rankJump(entry, rolesByRank);
    if (jump !== null && jump >= policy.rankJumpThreshold) {
      findings.push({
        code: 'rank-jump',
        severity: jump >= policy.rankJumpThreshold * 2 ? SEVERITY.critical : SEVERITY.warning,
        title: `${displayName(entry)} jumped a member ${jump} ranks in one action`,
        detail: `${entry.targetName ?? entry.targetId}: ${entry.oldRoleName ?? '?'} → ${entry.newRoleName ?? '?'}`,
        action: 'revert',
      });
    }
    // Upward-only? Downward mass demotions are also abuse but caught by burst checks.
  }

  // --- burst checks ---------------------------------------------------------
  if (!actorIsTrusted && entry.actorId) {
    if (entry.actionType === 'ChangeRank') {
      const count = store.countActionsSince(group.id, since, { actionType: 'ChangeRank', actorId: entry.actorId });
      if (count >= policy.massRankThreshold) {
        findings.push({
          code: 'mass-rank',
          severity: SEVERITY.critical,
          title: `${displayName(entry)} is mass-ranking members`,
          detail: `${count} rank changes in the last ${policy.windowMinutes} min (threshold ${policy.massRankThreshold}).`,
          action: 'freeze',
        });
      }
    }
    if (KICK_ACTIONS.has(entry.actionType)) {
      const count = countKicks(store, group.id, since, entry.actorId);
      if (count >= policy.massKickThreshold) {
        findings.push({
          code: 'mass-kick',
          severity: SEVERITY.critical,
          title: `${displayName(entry)} is kicking members in bulk`,
          detail: `${count} removals in the last ${policy.windowMinutes} min (threshold ${policy.massKickThreshold}).`,
          action: 'freeze',
        });
      }
    }
  }

  if (JOIN_ACTIONS.has(entry.actionType)) {
    const joins = store.countActionsSince(group.id, since, { actionType: entry.actionType });
    if (joins >= policy.massJoinThreshold) {
      findings.push({
        code: 'join-wave',
        severity: SEVERITY.warning,
        title: `Join wave detected (${joins} joins in ${policy.windowMinutes} min)`,
        detail: `Possible raid in progress. Threshold ${policy.massJoinThreshold}.`,
        action: 'alert',
      });
    }
  }

  return dedupe(findings);
}

/**
 * Cross-actor analysis: many different staff re-ranking the same target, or
 * several actors touching one account in a short window, is a classic sign of
 * a compromised ranker chain / coordinated takeover.
 */
export function evaluateCluster({ group, store, entries, windowMinutes }) {
  const findings = [];
  const since = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  // Accepts either normalized audit entries (camelCase) or stored rows (snake_case).
  const normalized = entries.map((e) => ({
    actionType: e.actionType ?? e.action_type,
    actorId: e.actorId ?? e.actor_id,
    targetId: e.targetId ?? e.target_id,
    targetName: e.targetName ?? e.target_name,
    createdAt: e.createdAt ?? e.created_at,
  }));
  const relevant = normalized.filter((e) => {
    const t = new Date(e.createdAt ?? 0).getTime();
    return Number.isFinite(t) && new Date(t).toISOString() >= since;
  });

  const byTarget = new Map();
  for (const entry of relevant) {
    if (entry.actionType !== 'ChangeRank' || !entry.targetId) continue;
    const key = entry.targetId;
    const bucket = byTarget.get(key) ?? { actors: new Set(), count: 0, name: entry.targetName };
    bucket.actors.add(entry.actorId);
    bucket.count += 1;
    byTarget.set(key, bucket);
  }
  for (const [targetId, bucket] of byTarget) {
    if (bucket.actors.size >= 3 && bucket.count >= 4) {
      findings.push({
        code: 'compromised-chain',
        severity: SEVERITY.critical,
        title: `${bucket.actors.size} accounts re-ranked ${bucket.name ?? targetId} in a burst`,
        detail: `Target ${targetId} was modified ${bucket.count} times by ${bucket.actors.size} different staff in ${windowMinutes} min.`,
        action: 'freeze',
      });
    }
  }
  return findings;
}

/**
 * Rank-change storm: total group-wide writes far above the trailing baseline.
 */
export function evaluateStorm({ group, store, windowMinutes }) {
  const now = Date.now();
  const recentSince = new Date(now - windowMinutes * 60_000).toISOString();
  const baselineSince = new Date(now - windowMinutes * 60_000 * 12).toISOString();
  const recent = store.countActionsSince(group.id, recentSince);
  const baselineTotal = store.countActionsSince(group.id, baselineSince);
  const baselinePerWindow = baselineTotal / 12;
  if (recent >= 25 && recent > baselinePerWindow * 4 + 10) {
    return [
      {
        code: 'activity-storm',
        severity: SEVERITY.critical,
        title: 'Unusual group write volume',
        detail: `${recent} audited actions in ${windowMinutes} min vs a ~${Math.round(baselinePerWindow)} baseline.`,
        action: 'freeze',
      },
    ];
  }
  return [];
}

function countKicks(store, groupId, since, actorId) {
  // countActionsSince already filtered by actor; we only need the kick types.
  const a = store.countActionsSince(groupId, since, { actionType: 'RemoveMember', actorId });
  const b = store.countActionsSince(groupId, since, { actionType: 'BanMember', actorId });
  return a + b;
}

function displayName(entry) {
  return entry.actorName ?? (entry.actorId ? `User ${entry.actorId}` : 'Unknown actor');
}

function roleRank(entry, rolesByRank) {
  if (entry.newRoleId && rolesByRank.has(entry.newRoleId)) return rolesByRank.get(entry.newRoleId).rank;
  if (entry.newRoleName) {
    for (const role of rolesByRank.values()) {
      if (role.name === entry.newRoleName) return role.rank;
    }
  }
  return null;
}

function rankJump(entry, rolesByRank) {
  const newRank = roleRank(entry, rolesByRank);
  if (newRank === null) {
    // Fall back to role-name lookup for the old role.
    if (!entry.oldRoleName || !entry.newRoleName) return null;
  }
  let oldRank = null;
  if (entry.oldRoleId && rolesByRank.has(entry.oldRoleId)) oldRank = rolesByRank.get(entry.oldRoleId).rank;
  if (oldRank === null && entry.oldRoleName) {
    for (const role of rolesByRank.values()) {
      if (role.name === entry.oldRoleName) oldRank = role.rank;
    }
  }
  if (oldRank === null || newRank === null) return null;
  return Math.abs(newRank - oldRank);
}

function dedupe(findings) {
  const seen = new Set();
  const out = [];
  for (const finding of findings) {
    if (seen.has(finding.code)) continue;
    seen.add(finding.code);
    out.push(finding);
  }
  return out;
}

export function rolesByRankMap(roles) {
  const byId = new Map();
  for (const role of roles) {
    byId.set(Number(role.roleId ?? role.id), role);
  }
  return byId;
}
