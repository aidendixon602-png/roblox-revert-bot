// A fake Roblox API used by the integration tests. Implements just enough of
// the groups/audit-log/membership surface to exercise the monitor end to end.
import http from 'node:http';

export const ROLES = [
  { id: 1, name: 'Guest', rank: 1, memberCount: 10 },
  { id: 2, name: 'Member', rank: 5, memberCount: 10 },
  { id: 3, name: 'Staff', rank: 80, memberCount: 3 },
  { id: 4, name: 'Admin', rank: 180, memberCount: 2 },
  { id: 5, name: 'Co-Owner', rank: 240, memberCount: 1 },
  { id: 6, name: 'Owner', rank: 255, memberCount: 1 },
];

export function createMockRoblox({ groupId = 555 } = {}) {
  const state = {
    auditEntries: [],
    auditCalls: [],
    publicRoleRequests: [],
    rankCalls: [],
    assignCalls: [],
    unassignCalls: [],
    roleWriteAttempts: 0,
    kickCalls: [],
    members: new Map([
      [1, { userId: 1, roleId: 2 }],
      [2, { userId: 2, roleId: 3 }],
      [10, { userId: 10, roleId: 4 }],
    ]),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    // --- public group info ---
    if (url.pathname === `/v1/groups/${groupId}` && req.method === 'GET') {
      return json(200, { id: groupId, name: 'Mock Group', owner: { userId: 1, username: 'Owner' }, memberCount: 20 });
    }

    // --- roles ---
    if (url.pathname === `/v1/groups/${groupId}/roles`) {
      state.publicRoleRequests.push({ cookie: Boolean(req.headers.cookie), apiKey: Boolean(req.headers['x-api-key']) });
      return json(200, { roles: state.emptyRoles ? [] : ROLES });
    }
    if (url.pathname === `/cloud/v2/groups/${groupId}/roles`) {
      if (state.roleReadStatus) return json(state.roleReadStatus, { message: 'Invalid API Key' });
      return json(200, {
        groupRoles: (state.emptyRoles ? [] : ROLES).map((r) => ({
          id: String(r.id),
          displayName: r.name,
          rank: r.rank,
          memberCount: r.memberCount,
          path: `groups/${groupId}/roles/${r.id}`,
        })),
      });
    }

    // --- audit log: Open Cloud key and legacy cookie paths ---
    const cloudAudit = url.pathname === `/legacy-groups/v1/groups/${groupId}/audit-log`;
    const cookieAudit = url.pathname === `/v1/groups/${groupId}/audit-log`;
    if (cloudAudit || cookieAudit) {
      state.auditCalls.push({ cloudAudit, cookie: Boolean(req.headers.cookie), apiKey: Boolean(req.headers['x-api-key']) });
      if (cloudAudit && (!req.headers['x-api-key'] || state.auditKeyStatus)) return json(state.auditKeyStatus || 401, { message: 'Invalid API Key' });
      if (cookieAudit && (!req.headers.cookie || state.auditCookieStatus)) return json(state.auditCookieStatus || 401, { message: 'Invalid cookie' });
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const actor = url.searchParams.get('userId');
      const entries = actor ? state.auditEntries.filter((e) => String(e.actor?.user?.userId) === actor) : state.auditEntries;
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      return json(200, {
        data: entries.slice(offset, offset + limit),
        nextPageCursor: offset + limit < entries.length ? String(offset + limit) : null,
        previousPageCursor: offset ? String(Math.max(0, offset - limit)) : null,
      });
    }

    // --- memberships (Open Cloud) ---
    if (url.pathname === `/cloud/v2/groups/${groupId}/memberships` && req.method === 'GET') {
      const filter = url.searchParams.get('filter');
      const filterId = filter && /users\/(\d+)/.exec(filter)?.[1];
      const groupMemberships = [...state.members.values()].filter((m) => !filterId || m.userId === Number(filterId)).map((m) => ({
        path: `groups/${groupId}/memberships/${state.opaqueMembershipIds ? `member_${m.userId}` : m.userId}`,
        user: `users/${m.userId}`,
        role: `groups/${groupId}/roles/${m.roleId}`,
        ...(state.omitMembershipRoles ? {} : { roles: (m.roles ?? [m.roleId]).map((id) => `groups/${groupId}/roles/${id}`) }),
      }));
      return json(200, { groupMemberships, nextPageToken: null });
    }

    // Add/remove a role without replacing other roles.
    const roleMatch = new RegExp(`^/cloud/v2/groups/${groupId}/memberships/(?:member_)?(\\d+):(assignRole|unassignRole)$`).exec(url.pathname);
    if (roleMatch && req.method === 'POST') {
      if (!req.headers['x-api-key']) return json(401, { message: 'api key required' });
      const userId = Number(roleMatch[1]);
      const body = await readBody(req);
      const roleId = Number(String(body.role ?? '').split('/').pop());
      state.roleWriteAttempts++;
      if (state.roleWriteStatus) return json(state.roleWriteStatus, { message: 'simulated failure' });
      if (!state.members.has(userId)) return json(404, { message: 'not a member' });
      const member = state.members.get(userId);
      const roles = member.roles ?? [member.roleId];
      if (roleMatch[2] === 'assignRole') {
        state.assignCalls.push({ userId, roleId, body });
        member.roles = [...new Set([...roles, roleId])];
      } else {
        state.unassignCalls.push({ userId, roleId, body });
        member.roles = roles.filter((r) => r !== roleId);
      }
      return json(200, {});
    }

    // --- rank via Open Cloud PATCH ---
    const membershipMatch = new RegExp(`^/cloud/v2/groups/${groupId}/memberships/(?:member_)?(\\d+)$`).exec(url.pathname);
    if (membershipMatch && req.method === 'PATCH') {
      if (!req.headers['x-api-key']) return json(401, { message: 'api key required' });
      const userId = Number(membershipMatch[1]);
      if (!state.members.has(userId)) return json(404, { message: 'not a member' });
      const body = await readBody(req);
      const roleId = Number(String(body.role ?? '').split('/').pop());
      state.rankCalls.push({ userId, roleId });
      if (state.members.has(userId)) state.members.get(userId).roleId = roleId;
      else state.members.set(userId, { userId, roleId });
      return json(200, { path: `groups/${groupId}/memberships/${userId}`, role: `groups/${groupId}/roles/${roleId}` });
    }

    // --- legacy rank via cookie ---
    const legacyRank = new RegExp(`^/v1/groups/${groupId}/users/(\\d+)$`).exec(url.pathname);
    if (legacyRank && req.method === 'PATCH') {
      const body = await readBody(req);
      state.rankCalls.push({ userId: Number(legacyRank[1]), roleId: Number(body.roleId) });
      return json(200, {});
    }
    if (legacyRank && req.method === 'DELETE') {
      state.kickCalls.push({ userId: Number(legacyRank[1]) });
      state.members.delete(Number(legacyRank[1]));
      return json(200, {});
    }

    // --- join requests ---
    if (url.pathname === `/cloud/v2/groups/${groupId}/join-requests`) {
      return json(200, { groupJoinRequests: [] });
    }
    if (url.pathname === `/v1/groups/${groupId}/join-requests/users/10` && req.method === 'POST') {
      return json(200, {});
    }

    // --- members list ---
    if (url.pathname === `/v1/groups/${groupId}/users`) {
      return json(200, {
        data: [...state.members.values()].map((m) => ({
          user: { userId: m.userId, username: `User${m.userId}`, displayName: `User${m.userId}` },
          role: ROLES.find((r) => r.id === m.roleId),
        })),
        nextPageCursor: null,
      });
    }

    // --- thumbnails / users ---
    if (url.pathname === '/v1/users' && req.method === 'POST') {
      const body = await readBody(req);
      return json(200, {
        data: (body.userIds ?? []).map((id) => ({
          id: Number(id),
          name: `User${id}`,
          displayName: `User${id}`,
          created: state.userCreated?.(Number(id)) ?? '2020-01-01T00:00:00Z',
        })),
      });
    }
    if (url.pathname === '/v1/users/avatar-headshot') return json(200, { data: [] });
    if (url.pathname === '/v1/groups/icons') return json(200, { data: [{ targetId: groupId, imageUrl: 'https://example.test/icon.png' }] });
    const userMatch = /^\/v1\/users\/(\d+)$/.exec(url.pathname);
    if (userMatch) {
      const id = Number(userMatch[1]);
      return json(200, { id, name: `User${id}`, displayName: `User${id}`, created: state.userCreated?.(id) ?? '2020-01-01T00:00:00Z' });
    }
    if (url.pathname === '/v1/usernames/users') {
      const body = await readBody(req);
      const names = body.usernames ?? [];
      const known = { Owner: 1, Builderman: 1, User1: 1, User2: 2 };
      return json(200, {
        data: names
          .filter((n) => known[n] !== undefined)
          .map((n) => ({ id: known[n], name: n, displayName: n, requestedUsername: n })),
      });
    }

    json(404, { message: `mock: no route ${req.method} ${url.pathname}` });
  });

  return {
    server,
    state,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return `http://127.0.0.1:${port}`;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        resolve({});
      }
    });
  });
}
