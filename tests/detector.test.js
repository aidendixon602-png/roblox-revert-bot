import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, DEFAULT_POLICY } from '../src/db.js';
import { evaluateEntry, evaluateCluster, rolesByRankMap } from '../src/detector.js';

function setup(policy = {}) {
  const store = new Store(':memory:');
  store.upsertGroup({ id: 1, name: 'Test', policy: { ...DEFAULT_POLICY, ...policy } });
  store.replaceRoles(1, [
    { id: 1, name: 'Guest', rank: 1 },
    { id: 2, name: 'Member', rank: 5 },
    { id: 3, name: 'Staff', rank: 80 },
    { id: 4, name: 'Admin', rank: 180 },
    { id: 5, name: 'Co-Owner', rank: 240 },
  ]);
  const group = store.getGroup(1);
  group.roles = store.listRoles(1).map((r) => ({ ...r, id: r.role_id }));
  return { store, group };
}

const iso = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

test('rank above protection ceiling is critical', () => {
  const { store, group } = setup();
  const entry = {
    actionType: 'ChangeRank',
    actorId: 99,
    actorName: 'Attacker',
    targetId: 5,
    targetName: 'Alt',
    oldRoleId: 1,
    oldRoleName: 'Guest',
    newRoleId: 5,
    newRoleName: 'Co-Owner',
    createdAt: iso(0),
  };
  store.insertAction(1, entry);
  const findings = evaluateEntry({
    entry,
    group,
    store,
    rolesByRank: rolesByRankMap(group.roles),
    ownerId: 500,
  });
  assert.ok(findings.some((f) => f.code === 'rank-above-ceiling'));
  assert.equal(findings.find((f) => f.code === 'rank-above-ceiling').severity, 'critical');
});

test('owner actions are never flagged', () => {
  const { store, group } = setup();
  const entry = {
    actionType: 'ChangeRank',
    actorId: 500,
    actorName: 'Owner',
    targetId: 5,
    targetName: 'NewCoOwner',
    oldRoleId: 1,
    oldRoleName: 'Guest',
    newRoleId: 5,
    newRoleName: 'Co-Owner',
    createdAt: iso(0),
  };
  store.insertAction(1, entry);
  const findings = evaluateEntry({ entry, group, store, rolesByRank: rolesByRankMap(group.roles), ownerId: 500 });
  assert.equal(findings.length, 0);
});

test('trusted actor bypasses burst detection', () => {
  const { store, group } = setup({ trustedActorIds: [77] });
  const roles = rolesByRankMap(group.roles);
  for (let i = 0; i < 8; i += 1) {
    const entry = {
      actionType: 'ChangeRank',
      actorId: 77,
      actorName: 'HR',
      targetId: 1000 + i,
      targetName: `User${i}`,
      oldRoleId: 1,
      oldRoleName: 'Guest',
      newRoleId: 2,
      newRoleName: 'Member',
      createdAt: iso(1),
    };
    store.insertAction(1, entry);
    const findings = evaluateEntry({ entry, group, store, rolesByRank: roles, ownerId: 500 });
    assert.equal(findings.length, 0, `trusted actor should not be flagged (iteration ${i})`);
  }
});

test('mass rank trips after threshold', () => {
  const { store, group } = setup({ massRankThreshold: 3 });
  const roles = rolesByRankMap(group.roles);
  const findingsFor = (i) => {
    const entry = {
      actionType: 'ChangeRank',
      actorId: 42,
      actorName: 'Compromised',
      targetId: 2000 + i,
      targetName: `Victim${i}`,
      oldRoleId: 1,
      oldRoleName: 'Guest',
      newRoleId: 2,
      newRoleName: 'Member',
      createdAt: iso(0.5),
    };
    store.insertAction(1, entry);
    return evaluateEntry({ entry, group, store, rolesByRank: roles, ownerId: 500 });
  };
  const first = findingsFor(0);
  assert.ok(!first.some((f) => f.code === 'mass-rank'));
  findingsFor(1);
  const third = findingsFor(2);
  assert.ok(third.some((f) => f.code === 'mass-rank'), 'third rank change should trip mass-rank');
});

test('mass kick detection', () => {
  const { store, group } = setup({ massKickThreshold: 2 });
  const roles = rolesByRankMap(group.roles);
  const kick = (i) => {
    const entry = {
      actionType: 'RemoveMember',
      actorId: 55,
      actorName: 'Kicker',
      targetId: 3000 + i,
      targetName: `Member${i}`,
      oldRoleId: 2,
      oldRoleName: 'Member',
      createdAt: iso(0.2),
    };
    store.insertAction(1, entry);
    return evaluateEntry({ entry, group, store, rolesByRank: roles, ownerId: 500 });
  };
  kick(0);
  const second = kick(1);
  assert.ok(second.some((f) => f.code === 'mass-kick'));
});

test('join wave detection', () => {
  const { store, group } = setup({ massJoinThreshold: 3 });
  const roles = rolesByRankMap(group.roles);
  let findings = [];
  for (let i = 0; i < 3; i += 1) {
    const entry = {
      actionType: 'JoinGroup',
      actorId: null,
      targetId: 4000 + i,
      targetName: `Raid${i}`,
      createdAt: iso(0.1),
    };
    store.insertAction(1, entry);
    findings = evaluateEntry({ entry, group, store, rolesByRank: roles, ownerId: 500 });
  }
  assert.ok(findings.some((f) => f.code === 'join-wave'));
});

test('compromised chain: many actors on one target', () => {
  const { store, group } = setup();
  for (let i = 0; i < 4; i += 1) {
    store.insertAction(1, {
      actionType: 'ChangeRank',
      actorId: 900 + i,
      actorName: `Actor${i}`,
      targetId: 777,
      targetName: 'Target',
      oldRoleId: 1,
      oldRoleName: 'Guest',
      newRoleId: 2,
      newRoleName: 'Member',
      // unique createdAt per unique constraint
      createdAt: iso(1 + i * 0.1),
    });
  }
  const entries = store.listActions(1, { limit: 50 }).rows.map((row) => ({
    actionType: row.action_type,
    actorId: row.actor_id,
    targetId: row.target_id,
    targetName: row.target_name,
    createdAt: row.created_at,
  }));
  const findings = evaluateCluster({ group, store, entries, windowMinutes: 10 });
  assert.ok(findings.some((f) => f.code === 'compromised-chain'));
});

test('mode off disables all findings', () => {
  const { store, group } = setup({ mode: 'off' });
  const entry = {
    actionType: 'ChangeRank',
    actorId: 99,
    actorName: 'Attacker',
    targetId: 5,
    newRoleId: 5,
    newRoleName: 'Co-Owner',
    createdAt: iso(0),
  };
  const findings = evaluateEntry({ entry, group, store, rolesByRank: rolesByRankMap(group.roles), ownerId: 500 });
  assert.equal(findings.length, 0);
});

test('watch list target is protected', () => {
  const { store, group } = setup({ watchTargetIds: [123] });
  const entry = {
    actionType: 'RemoveMember',
    actorId: 99,
    actorName: 'Attacker',
    targetId: 123,
    targetName: 'Founder',
    oldRoleId: 4,
    oldRoleName: 'Admin',
    createdAt: iso(0),
  };
  store.insertAction(1, entry);
  const findings = evaluateEntry({ entry, group, store, rolesByRank: rolesByRankMap(group.roles), ownerId: 500 });
  assert.ok(findings.some((f) => f.code === 'protected-target'));
});
