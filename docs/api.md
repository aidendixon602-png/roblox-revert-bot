# Bot and role-management API

All `/api/bot/*` routes require `Authorization: Bearer <token>` (or
`X-Api-Token`). Create/view or rotate the token in **Settings**. This is a
single unrestricted token for all configured groups, not a Roblox API key;
keep it private. Use HTTPS remotely, bind to a trusted interface, and protect the
local unencrypted database. Rotating the token revokes the old one and makes its
outstanding bot previews unusable.

## Read endpoints

- `GET /api/bot/groups` lists group IDs, names and policy modes.
- `GET /api/bot/groups/:id/roles` lists cached `{id, name, rank}` roles. Sync
  the group first if they are stale.
- `GET /api/bot/groups/:id/members/:userId/roles` asks Open Cloud for one member.
  It returns `{userId, highestRole, roles, rolesListReturned}`. If Roblox omits
  `roles`, `rolesListReturned` is false and `roles` is empty: don't interpret
  that as having no roles. Even when present, Roblox may omit hidden/base roles.
- `GET /api/bot/groups/:id/audit?actorId=123&actionType=ChangeRank&limit=50&offset=0`
  returns `{total, actions}` from the local cache, not a live historical search.
  `limit` is capped at 100, `offset` at 10000. Raw audit payloads are omitted.

The dashboard-session equivalent of the member-role endpoint is
`GET /api/groups/:id/members/:userId/roles`.

## Preview and apply a single role

Use these endpoints for adding/removing a single role while preserving other
roles. An Open Cloud user API key with sufficient group permissions is required.
All actions are explicit; nothing runs merely because a preview was created.

```sh
# Replace GROUP_ID, ROLE_ID and TOKEN in your own shell. Do not share your token.
curl -X POST "http://localhost:8080/api/bot/groups/GROUP_ID/role-operations/preview" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"operation":"add","roleId":123,"users":[456,"SomeUsername"]}'
```

`operation` is `add` or `remove`; `roleId` is a numeric Roblox role ID; `users`
is an array of 1–25 numeric user IDs, usernames, or objects with `userId` or
`username`. The response lists each entry as ready or skipped and contains a
`previewId` if at least one is ready. Duplicate, missing, invalid, and
watch-listed targets are skipped. Review the exact role, operation, user IDs,
and skipped entries before sending a live request:

```sh
curl -X POST "http://localhost:8080/api/bot/groups/GROUP_ID/role-operations/execute" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"previewId":"COPY_FROM_PREVIEW","confirmation":"APPLY"}'
```

The preview is bound to its group and token/session, expires after five minutes,
and is single-use. The server checks the role, credentials, membership and watch
list again before writes. Results contain `success`, `failed`, or `unknown` per
member and are recorded in the local reverts log. `unknown` means Roblox may
have applied the change even though the response was lost; **verify in Roblox
before retrying**. There is no automatic retry for these writes. Execution makes
real changes regardless of the group's dry-run setting. The API cannot prove
that a role assignment is appropriate; it is the operator's responsibility.

Dashboard clients use the same bodies at
`/api/groups/:id/role-operations/preview` and `/execute`, authenticated by an
admin session and subject to the CSRF guard. Preview IDs cannot be transferred
between sessions or between dashboard and bot API.

`POST /api/bot/rank` is the older set-rank endpoint and may replace **all** of a
member's other roles. It is not a substitute for adding/removing a single role.
Automated rank reverts and panic rank reverts have the same limitation. Avoid
those operations for multi-role groups.

All APIs and Roblox connectivity are covered by offline mocks, not a live group
integration test. Roblox APIs and permissions can change; verify on a test
account before using live bulk actions.
