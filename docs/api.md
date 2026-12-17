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


## Dashboard account administration

The first-run legacy administrator is migrated to the Owner role. The Owner can manage local dashboard accounts through the authenticated dashboard API:

- `GET /api/admin/users` lists accounts without password hashes.
- `POST /api/admin/users` creates an Administrator, Moderator, or Auditor account. Usernames must be 3–32 characters; temporary passwords must be at least 12 characters.
- `PATCH /api/admin/users/:id` changes a non-Owner account's role, username, active state, or password. Disabling an account makes its next authenticated request fail.
- `GET /api/admin/access-log` lists sign-ins and account/incident administration events.

All account-management endpoints require the Owner role. Server-side route permissions are evaluated on every authenticated request using the account's current role. Roles are:

- Owner: unrestricted.
- Administrator: group, member, security, recovery, alert, incident, and settings administration.
- Moderator: dashboard/audit review, alerts, incident viewing, and recovery actions permitted by route policy.
- Auditor: read-only dashboard, audit, and incident review.

The Owner account is intentionally excluded from ordinary account changes. Change its password through the authenticated password endpoint or its configured environment credential.

## Incident Center

- `GET /api/incidents?groupId=123&status=open&severity=critical` lists correlated incidents.
- `GET /api/incidents/:id` returns an incident and its timeline.
- `PATCH /api/incidents/:id` updates status, assignee, or resolution summary.
- `POST /api/incidents/:id/notes` records a responder note.

Incident status writes and notes require the `manage_incidents` permission. The current built-in Administrator and Owner roles have this permission. Incident event timelines link detections back to cached audit action IDs where available.

## Staff activity

- `GET /api/groups/:id/staff-activity?days=30` returns audit-backed staff activity counts for a bounded 1–365 day window.

The endpoint reports observed actions only. Activity volume is not a misconduct determination.


## Operation approvals

Bulk additive role changes and bulk kicks are submitted through the two-person approval queue:

- `POST /api/groups/:id/approvals` creates an approval request. Supported operations are `add`, `remove`, `rank`, and `kick`. Add/remove operations accept up to 25 targets, approved set-rank accepts up to 100 targets, and kick requests accept up to 50. The requester must have `request_approval`.
- `GET /api/approvals?groupId=123&status=pending` lists requests.
- `POST /api/approvals/:id/approve` approves and executes a request. The approver must have `approve_operations` and must be a different account from the requester.
- `POST /api/approvals/:id/reject` rejects a pending request.
- `POST /api/approvals/:id/cancel` lets the original requester cancel a pending request.

Approvals expire after 24 hours. Role previews are regenerated at approval time and role, credentials, membership, and watchlist conditions are rechecked. Bulk role operations are rejected by the normal execute endpoint unless invoked through an approved request. Bulk set-rank is also approval-gated. It uses the set-role operation and can replace a member’s other roles, so the preview marks this behavior explicitly. Prefer `add` or `remove` when preserving multiple roles is required. The direct dashboard set-rank endpoint accepts only one member at a time. Bulk kicks require a group cookie with kick permission.

The queue records per-target success, failure, and unknown outcomes. An unknown outcome may mean Roblox applied the write but the response was lost. Verify the member's state on Roblox before considering another attempt. Approval does not bypass Roblox role hierarchy or group permissions.

## Credential encryption

Set `CREDENTIAL_ENCRYPTION_KEY` to a 32-byte base64 value or 64-character hex value. Generate a base64 key with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

When configured, existing plaintext API keys and cookies are migrated automatically and future credential writes use AES-256-GCM. Store the key outside the repository and preserve it securely with backups. An encrypted database cannot decrypt those credentials without the original key. Deployments without the setting continue to read legacy plaintext values for compatibility.


## Group snapshots

A group sync now saves a snapshot of the member records returned by the member-list endpoint. The sync response includes `snapshotId` and `snapshotComplete`. A snapshot is complete only when the sync reaches the end of the member-list cursor; a page-limited sync is saved as partial.

- `GET /api/groups/:id/snapshots` lists saved snapshots for the selected group.
- `GET /api/groups/:id/snapshots/:snapshotId` returns the recorded snapshot and its role/member rows.
- `GET /api/groups/:id/snapshots/compare?from=1&to=2` compares two snapshots and reports added members, removed members, changed visible role fields, and unchanged members.

Snapshot identity is numeric Roblox user ID. Usernames are display metadata. The member-list endpoint exposes a role field but does not enumerate every role on multi-role memberships. Therefore, these snapshots are suitable for historical comparison of the returned member-list data, not as a complete multi-role restoration source. Partial snapshots must not be interpreted as complete group membership. Additive snapshot restoration is not yet included.


## Diagnostics

- `GET /api/diagnostics` returns monitor status/counters, per-group health and credential-presence flags, database quick-check results, local record counts, and whether credential encryption is configured.

This endpoint requires the Administrator or Owner role. It does not return API keys, cookies, or other credential values.


## Database backups

- `GET /api/backups` lists locally saved backups.
- `POST /api/backups` creates a consistent SQLite backup, verifies it with `PRAGMA quick_check`, applies retention (1–100, default 10), and records the action in the access history.

Both endpoints are Owner-only. Files are stored in a `backups/` folder beside the database and are written with restrictive local file permissions. Backups include the database's sensitive group credentials and operational history. They do not include the `.env` file or the credential-encryption key. Keep those separately.

Scheduled backups run every `BACKUP_INTERVAL_HOURS` hours (default 24; set 0 to disable) and retain `BACKUP_RETENTION` files (default 10). The Diagnostics endpoint reports scheduler status. Restore validation is not yet available.


## Scoped API tokens

Owner-only endpoints:

- `GET /api/admin/api-tokens` lists token metadata. Hashes and secrets are never returned.
- `POST /api/admin/api-tokens` creates a token and returns its secret once. Provide a `name`, 1–50 configured `groupIds`, `scopes` containing `read` and/or `write`, and `expiresInDays` (0 for no expiry, or 1–365).
- `POST /api/admin/api-tokens/:id/revoke` immediately revokes a token.

Scoped tokens are stored as SHA-256 hashes, with a six-character hint for identification. The middleware filters `GET /api/bot/groups` to the token's group allowlist and blocks requests outside that allowlist. GET/HEAD requests require `read`; state-changing API calls require `write`. Token use timestamps are recorded.

The legacy shared Bot API token remains active for backward compatibility and is still unrestricted across configured groups. Rotate or retire it after integrations have moved to scoped tokens.


The Members page includes a profile view that calls `GET /api/groups/:id/members/:userId/roles` and displays the highest role plus all roles returned by Open Cloud. `rolesListReturned: false` means Roblox omitted the roles array; an empty `roles` array in that case is not proof that the member has no additional roles.
