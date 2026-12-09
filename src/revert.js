// Revert engine: undoes rank changes and kicks, queues restorations, and
// records every attempt so the audit trail survives a raid.
import { GroupApi, RobloxError } from './roblox/client.js';

export class RevertEngine {
  constructor({ store, logger }) {
    this.store = store;
    this.logger = logger;
  }

  apiFor(group) {
    return new GroupApi(group);
  }

  /** Attach the stored role table so rank lookups never depend on the caller. */
  withRoles(group) {
    if (Array.isArray(group.roles) && group.roles.length) return group;
    return { ...group, roles: this.store.listRoles(group.id).map((r) => ({ ...r, id: r.role_id })) };
  }

  /**
   * Revert a single audited action.
   * @returns {{ok:boolean, status:string, message:string, revertId?:number}}
   */
  async revertAction({ group, action, automated = false, dryRun = null }) {
    group = this.withRoles(group);
    const isDry = dryRun ?? group.policy.dryRun;
    const api = this.apiFor(group);

    if (action.action_type === 'ChangeRank') {
      const targetRole =
        (action.old_role_id && group.roles.find((r) => r.role_id === action.old_role_id)) ||
        (action.old_role_name && group.roles.find((r) => r.name === action.old_role_name)) ||
        null;

      if (!targetRole) {
        const revertId = this.record(group, action, {
          kind: 'rank',
          status: 'failed',
          message: `Previous role "${action.old_role_name ?? action.old_role_id ?? 'unknown'}" is no longer defined in the group. Restore the role, then retry.`,
          automated,
          toRole: action.old_role_name,
          fromRole: action.new_role_name,
        });
        this.store.setActionFlags(action.id, { revertStatus: 'failed' });
        return { ok: false, status: 'failed', message: 'Previous role no longer exists', revertId };
      }

      if (isDry) {
        const revertId = this.record(group, action, {
          kind: 'rank',
          status: 'dry-run',
          message: `Would set ${action.target_name ?? action.target_id} to ${targetRole.name}`,
          automated,
          fromRole: action.new_role_name,
          toRole: targetRole.name,
        });
        return { ok: true, status: 'dry-run', message: `Dry run: would restore ${targetRole.name}`, revertId };
      }

      try {
        const membership = await api.findMembership(action.target_id).catch(() => null);
        await api.setRank(action.target_id, targetRole, { membership });
        const revertId = this.record(group, action, {
          kind: 'rank',
          status: 'success',
          message: `Restored ${action.target_name ?? action.target_id} to ${targetRole.name}`,
          automated,
          fromRole: action.new_role_name,
          toRole: targetRole.name,
        });
        this.store.setActionFlags(action.id, { revertStatus: 'reverted' });
        // Keep the local member cache honest.
        if (action.target_id) {
          this.store.upsertMembers(group.id, [
            {
              userId: action.target_id,
              username: action.target_name,
              roleId: targetRole.role_id,
              roleName: targetRole.name,
              rank: targetRole.rank,
            },
          ]);
        }
        return { ok: true, status: 'success', message: `Restored ${targetRole.name}`, revertId };
      } catch (err) {
        const revertId = this.record(group, action, {
          kind: 'rank',
          status: 'failed',
          message: err.message,
          automated,
          fromRole: action.new_role_name,
          toRole: targetRole.name,
        });
        this.store.setActionFlags(action.id, { revertStatus: 'failed' });
        return { ok: false, status: 'failed', message: err.message, revertId };
      }
    }

    if (action.action_type === 'RemoveMember' || action.action_type === 'BanMember') {
      return this.restoreMember({ group, action, automated, dryRun: isDry });
    }

    if (action.action_type === 'JoinGroup' || action.action_type === 'AcceptJoinRequest') {
      if (!group.policy.autoRevertKicks && !automated) {
        // Explicit user request still allowed.
      }
      if (isDry) {
        const revertId = this.record(group, action, {
          kind: 'kick',
          status: 'dry-run',
          message: `Would kick raid account ${action.target_name ?? action.target_id}`,
          automated,
        });
        return { ok: true, status: 'dry-run', message: 'Dry run: would kick', revertId };
      }
      try {
        await api.kick(action.target_id);
        this.store.removeMember(group.id, action.target_id);
        const revertId = this.record(group, action, {
          kind: 'kick',
          status: 'success',
          message: `Kicked ${action.target_name ?? action.target_id}`,
          automated,
        });
        this.store.setActionFlags(action.id, { revertStatus: 'reverted' });
        return { ok: true, status: 'success', message: 'Kicked', revertId };
      } catch (err) {
        const revertId = this.record(group, action, {
          kind: 'kick',
          status: 'failed',
          message: err.message,
          automated,
        });
        this.store.setActionFlags(action.id, { revertStatus: 'failed' });
        return { ok: false, status: 'failed', message: err.message, revertId };
      }
    }

    const revertId = this.record(group, action, {
      kind: 'unsupported',
      status: 'skipped',
      message: `Actions of type ${action.action_type} cannot be reverted automatically.`,
      automated,
    });
    return { ok: false, status: 'skipped', message: 'Unsupported action type', revertId };
  }

  /**
   * Restore a kicked member. Roblox has no "un-kick" endpoint, so this:
   *   1. queues the user in the recovery list (so staff can invite/accept them)
   *   2. tries to accept an existing join request (if they re-applied)
   *   3. optionally re-ranks them once they are back.
   */
  async restoreMember({ group, action, automated = false, dryRun = null }) {
    group = this.withRoles(group);
    const isDry = dryRun ?? group.policy.dryRun;
    const previousRoleId = action.old_role_id;
    const previousRoleName = action.old_role_name;

    const recoveryId = this.store.addRecovery({
      groupId: group.id,
      userId: action.target_id,
      username: action.target_name,
      roleId: previousRoleId,
      roleName: previousRoleName,
      reason: `Kicked by ${action.actor_name ?? action.actor_id ?? 'unknown'} (${action.action_type})`,
      actionId: action.id,
    });

    if (isDry) {
      const revertId = this.record(group, action, {
        kind: 'rejoin',
        status: 'dry-run',
        message: `Would queue and attempt to restore ${action.target_name ?? action.target_id} to ${previousRoleName ?? 'previous rank'}`,
        automated,
      });
      return { ok: true, status: 'dry-run', message: 'Dry run: recovery queued', revertId, recoveryId };
    }

    const api = this.apiFor(group);
    try {
      await api.acceptJoinRequest(action.target_id);
      if (previousRoleId) {
        const role = group.roles.find((r) => r.role_id === previousRoleId);
        if (role) await api.setRank(action.target_id, role);
      }
      this.store.resolveRecovery(recoveryId, 'restored');
      const revertId = this.record(group, action, {
        kind: 'rejoin',
        status: 'success',
        message: `Restored ${action.target_name ?? action.target_id} to ${previousRoleName ?? 'the group'}`,
        automated,
        toRole: previousRoleName,
      });
      this.store.setActionFlags(action.id, { revertStatus: 'reverted' });
      return { ok: true, status: 'success', message: 'Member restored', revertId, recoveryId };
    } catch (err) {
      const queued = err instanceof RobloxError;
      const revertId = this.record(group, action, {
        kind: 'rejoin',
        status: 'queued',
        message: `Member queued for manual restoration. Roblox needs the user to rejoin (or a join request to exist): ${err.message}`,
        automated,
        toRole: previousRoleName,
      });
      return { ok: queued, status: 'queued', message: 'Queued in recovery list', revertId, recoveryId };
    }
  }

  /** Revert every rank change / kick an actor made inside a window. */
  async revertActorBurst({ group, actorId, sinceIso, automated = false, limit = 100 }) {
    const { rows } = this.store.listActions(group.id, {
      actorId,
      since: sinceIso,
      limit,
    });
    const results = [];
    for (const action of rows.filter((a) => !a.revert_status)) {
      results.push(await this.revertAction({ group, action, automated }));
    }
    return results;
  }

  /** Panic button: revert everything recent that is not from a trusted actor. */
  async revertRecent({ group, sinceIso, automated = false, limit = 200 }) {
    const { rows } = this.store.listActions(group.id, { since: sinceIso, limit });
    const results = [];
    for (const action of rows) {
      if (action.revert_status) continue;
      if (action.actor_id && group.policy.trustedActorIds.map(Number).includes(Number(action.actor_id))) continue;
      if (!['ChangeRank', 'RemoveMember', 'BanMember'].includes(action.action_type)) continue;
      results.push(await this.revertAction({ group, action, automated }));
    }
    return results;
  }

  record(group, action, { kind, status, message, automated, fromRole, toRole }) {
    return this.store.addRevert({
      groupId: group.id,
      actionId: action.id,
      kind,
      targetUserId: action.target_id,
      targetName: action.target_name,
      fromRole: fromRole ?? action.new_role_name,
      toRole: toRole ?? action.old_role_name,
      status,
      message,
      automated,
    });
  }
}
