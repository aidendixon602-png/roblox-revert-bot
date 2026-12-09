/**
 * Demo data seeder.
 *
 *   DEMO=1 npm start        # boots with the demo group pre-installed? no
 *   node scripts/demo.js    # seeds data/revert-bot.db with a fake group
 *
 * Set DEMO=1 in the environment to also suppress outbound webhook calls.
 */
import { Store } from '../src/db.js';
import { config } from '../src/config.js';
import { nowIso } from '../src/util.js';

const store = new Store(config.dbFile);
const GROUP_ID = 9990001;

store.upsertGroup({
  id: GROUP_ID,
  name: 'Sunset Valley RP (demo)',
  webhookUrl: null,
  policy: { mode: 'alert', windowMinutes: 5, massRankThreshold: 5, protectedRank: 200 },
});

const roles = [
  { id: 1, name: 'Guest', rank: 1, memberCount: 4100 },
  { id: 2, name: 'Member', rank: 5, memberCount: 900 },
  { id: 3, name: 'Staff', rank: 80, memberCount: 42 },
  { id: 4, name: 'Senior Staff', rank: 120, memberCount: 11 },
  { id: 5, name: 'Admin', rank: 180, memberCount: 4 },
  { id: 6, name: 'Co-Owner', rank: 240, memberCount: 2 },
  { id: 7, name: 'Owner', rank: 255, memberCount: 1 },
];
store.replaceRoles(GROUP_ID, roles);

const people = [
  [1, 'Builderman', 'Member'],
  [2, 'Shedletsky', 'Staff'],
  [3, 'Sorcus', 'Admin'],
  [4, 'Merely', 'Senior Staff'],
  [5, 'Nukethewhales7', 'Co-Owner'],
  [6, 'RaidAlt_01', 'Guest'],
  [7, 'RaidAlt_02', 'Guest'],
  [8, 'RaidAlt_03', 'Guest'],
  [9, 'HonestPlayer', 'Member'],
  [10, 'CompromisedMod', 'Admin'],
];
store.upsertMembers(
  GROUP_ID,
  people.map(([userId, username, roleName]) => {
    const role = roles.find((r) => r.name === roleName);
    return { userId, username, displayName: username, roleId: role.id, roleName: role.name, rank: role.rank };
  }),
);

const now = Date.now();
const mk = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();

const entries = [
  {
    actionType: 'ChangeRank',
    actorId: 10,
    actorName: 'CompromisedMod',
    targetId: 6,
    targetName: 'RaidAlt_01',
    oldRoleId: 1,
    oldRoleName: 'Guest',
    newRoleId: 5,
    newRoleName: 'Admin',
    description: 'Guest → Admin',
    createdAt: mk(9),
  },
  {
    actionType: 'ChangeRank',
    actorId: 10,
    actorName: 'CompromisedMod',
    targetId: 7,
    targetName: 'RaidAlt_02',
    oldRoleId: 1,
    oldRoleName: 'Guest',
    newRoleId: 5,
    newRoleName: 'Admin',
    description: 'Guest → Admin',
    createdAt: mk(8),
  },
  {
    actionType: 'ChangeRank',
    actorId: 10,
    actorName: 'CompromisedMod',
    targetId: 8,
    targetName: 'RaidAlt_03',
    oldRoleId: 1,
    oldRoleName: 'Guest',
    newRoleId: 5,
    newRoleName: 'Admin',
    description: 'Guest → Admin',
    createdAt: mk(7),
  },
  {
    actionType: 'RemoveMember',
    actorId: 10,
    actorName: 'CompromisedMod',
    targetId: 9,
    targetName: 'HonestPlayer',
    oldRoleId: 2,
    oldRoleName: 'Member',
    description: 'removed HonestPlayer',
    createdAt: mk(6),
  },
  {
    actionType: 'AcceptJoinRequest',
    actorId: 2,
    actorName: 'Shedletsky',
    targetId: 11,
    targetName: 'NewRecruit',
    newRoleId: 2,
    newRoleName: 'Member',
    description: 'Member',
    createdAt: mk(40),
  },
  {
    actionType: 'ChangeRank',
    actorId: 2,
    actorName: 'Shedletsky',
    targetId: 1,
    targetName: 'Builderman',
    oldRoleId: 2,
    oldRoleName: 'Member',
    newRoleId: 3,
    newRoleName: 'Staff',
    description: 'Member → Staff',
    createdAt: mk(120),
  },
];

for (const entry of entries) {
  store.insertAction(GROUP_ID, { ...entry, source: 'demo' });
}

store.addAlert({
  groupId: GROUP_ID,
  severity: 'critical',
  kind: 'mass-rank',
  title: 'CompromisedMod is mass-ranking members',
  detail: '3 rank changes in the last 5 min (threshold 5). Three Guest accounts pushed straight to Admin.',
  createdAt: mk(7),
});
store.addAlert({
  groupId: GROUP_ID,
  severity: 'warning',
  kind: 'join-wave',
  title: 'Join wave detected (31 joins in 5 min)',
  detail: 'Possible raid in progress. Threshold 25.',
  createdAt: mk(11),
});
store.addAlert({
  groupId: GROUP_ID,
  severity: 'critical',
  kind: 'rank-above-ceiling',
  title: 'CompromisedMod gave a rank at or above the protection ceiling (180)',
  detail: 'Protected ranks start at 200. RaidAlt_01 was set to Admin.',
  createdAt: mk(9),
});

store.updateGroupState(GROUP_ID, { lastPolledAt: nowIso() });
console.log(`Seeded demo group ${GROUP_ID} into ${config.dbFile}`);
console.log('Start the server with DEMO=1 to silence outbound webhooks.');
store.close();
