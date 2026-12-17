# Platform Expansion Plan

This document is the implementation blueprint for evolving Revert Bot into a complete Roblox group security and management platform. The work is intentionally staged so the existing monitor, audit pipeline, recovery tools, and API remain usable throughout development.

## Product direction

Keep the current project and its self-hosted, zero-runtime-dependency approach. Expand it around five connected areas:

1. Group security and policy enforcement.
2. Incident response and evidence.
3. Group/member administration.
4. Discord operations.
5. Deployment, access control, and data security.

The current dashboard remains the control plane. New features must use the existing group-scoped data model and must never bypass the Roblox API's permission and multi-role behavior.

## Existing capabilities to preserve

The implementation must retain the current audit poller, raid heuristics, protection modes, join gate, audit viewer, one-action and burst recovery, recovery queue, additive multi-role operations, bulk tools, webhook notifications, bot REST API, SQLite persistence, Docker deployment, and offline mock-based test suite.

Do not replace the current architecture wholesale. Extend it in small modules and keep the vanilla JavaScript dashboard and Node built-ins unless a concrete limitation requires otherwise.

---

## Release 1.1: Access control and approvals

### Multi-user dashboard accounts

Replace the single-login assumption with a local account directory while preserving the existing first-run administrator as the initial Owner.

Built-in roles:

| Role | Intended access |
| --- | --- |
| Owner | All settings, accounts, groups, credentials, policies, approvals, and operations |
| Administrator | Group configuration, security policy, incidents, recovery, and member management |
| Moderator | Audit review, alerts, incident notes, and explicitly permitted recovery actions |
| Auditor | Read-only access to dashboards, audit history, incidents, and reports |
| Custom | Explicit per-permission grants, with no implicit access |

Requirements:
- Unique normalized usernames.
- Scrypt password hashes using the existing helper.
- Disabled-account support and immediate session invalidation.
- Account creation, role changes, password resets, and deactivation restricted to the Owner by default.
- Per-route server-side authorization. Hiding a dashboard button is not authorization.
- Re-check the account and permission on every authenticated request so role changes and deactivation take effect immediately.
- Record the acting account, target account, timestamp, operation, and outcome for every access-control change.
- Never expose password hashes, session tokens, API secrets, or Roblox credentials in responses or logs.
- Preserve environment-based first-run password behavior and provide a documented migration for existing SQLite databases.

### Two-person approval queue

Add configurable approval requirements for high-impact actions:
- Bulk additive role additions/removals, plus bulk set-rank with an explicit role-replacement warning.
- Mass kicks or bans.
- Panic or burst recovery.
- Changes to protected role policies.
- Disabling monitoring or changing automatic-revert settings.
- Credential changes and API-token administration.

A request must capture the exact group, operation, role IDs, numeric target user IDs, requesting account, reason, before-state evidence, preview result, and expiry. A different authorized account must approve it. The system must re-check credentials, role metadata, group membership, watchlists, permissions, and request expiry at approval time.

Approval is not a blind replay: regenerate or validate the preview immediately before executing. A requester cannot approve their own request. Record rejected, expired, cancelled, successful, failed, and unknown outcomes. Unknown Roblox write outcomes must be surfaced for manual verification, never automatically retried.

Low-risk single-member operations may remain immediate when policy permits.

---

## Release 1.2: Incident Center and staff activity

### Incident Center

Create a durable incident record for each correlated security event. Avoid opening a new incident for every duplicate alert.

Each incident should include:
- Stable incident ID, group ID, severity, status, first/last seen timestamps.
- Detection categories and correlated audit-action IDs.
- Actors and targets identified by numeric Roblox user IDs.
- A chronological event timeline.
- Automated actions and their per-target outcomes.
- Operator notes and resolution summary.
- Assigned responder, acknowledgement, and timestamps.

Statuses: Open, Investigating, Contained, Resolved, and False Positive.

Add filters for severity, status, actor, target, group, and date range. Incidents must link to the original audit entries and recovery records. The alert list remains available but should link into the corresponding incident.

### Staff activity profiles

Create a staff activity view based on the audit data already collected. Show configurable time windows and counts for:
- Promotions, demotions, and other rank changes.
- Member removals and bans.
- Protected-target interactions.
- Flagged and reverted actions.
- Activity by hour/day and unusual spikes.

Do not label activity as misconduct solely because a staff member is active. Show the underlying audit entries, policy thresholds, and context. Exclude trusted/owner actions only from protection findings, not from neutral activity statistics.

### Historical policy replay

Allow an operator to select an archived incident or a set of historical audit entries and run the current or a saved policy against them in simulation mode.

Replay must be read-only. It must never call Roblox write endpoints, create executable previews, or add imported history to the live monitor queue. Clearly show the policy version used and any differences from the live policy.

---

## Release 1.3: Group snapshots and advanced member directory

**Status:** Snapshot capture after member sync and read-only comparison of recorded members/visible role fields are implemented. The Members page also exposes current Open Cloud role details per member and marks omitted role arrays. Additive restoration, full account metadata, and full multi-role snapshot capture remain planned.

### Group snapshots

Take operator-triggered and scheduled snapshots of cached group membership and role assignments. Store:
- Group and capture timestamp.
- Numeric user IDs, usernames as display metadata.
- Every observed role ID, role name, and rank.
- Snapshot completeness and source metadata.

Provide snapshot comparison for added members, departed members, and role changes. Incomplete API pages or partial syncs must never be presented as a complete snapshot.

Restoration must be additive and previewed. For each target, show the current roles, snapshot roles, proposed additions/removals, and any unresolvable roles. Never silently use a set-rank operation in a multi-role group. Require explicit confirmation and re-check membership and role existence before writing.

### Advanced member directory

Improve the existing member page with:
- Numeric user ID as the primary identity.
- Username and display name.
- Current observed roles, including multi-role membership when returned by Roblox (the current profile view displays this response and marks omitted role arrays).
- Group join date where Roblox provides it.
- Account age where available and clearly labelled as an estimate/source field.
- Watchlist/protected status.
- Recent moderation actions and relevant incident links.
- Snapshot comparison history.

Use profile data only when available. Missing or omitted Roblox fields must be labelled unavailable, not inferred.

### Multi-group operations overview

Add a fleet view across configured groups:
- Group health and enabled state.
- Last successful audit poll and last full sync.
- Credential/API health.
- Active/open incidents and critical alerts.
- Member and action counts.
- Current protection mode.

Per-group context must remain explicit on every write. Never allow a bulk action to accidentally span groups.

---

## Release 1.4: Discord companion

Build the Discord integration as a separate optional service/package so the self-hosted dashboard can run without Discord.

Initial slash commands:
- `/group status`
- `/group audit`
- `/group member`
- `/group alerts`
- `/group incident`
- `/group recovery`
- `/group preview`
- `/group approve`

Requirements:
- Discord user and role mapping to dashboard permissions.
- Explicit Discord server-to-Roblox-group mapping.
- Separate bot token and deployment configuration.
- No Roblox credentials in Discord messages, embeds, or logs.
- Destructive commands require the same preview and approval path as the dashboard.
- Ephemeral responses for sensitive results.
- Rate limits, command audit records, and clear error handling.
- Optional notification routing by severity and incident type.
- Discord must not become an authorization bypass for the dashboard.

---

## Release 1.5: Security, reliability, and operations

**Status:** A read-only diagnostics endpoint and dashboard page are implemented, including SQLite quick-check, monitor status, configured group connection metadata, and encryption-key status. Owner-triggered SQLite backups with integrity verification and retention are also implemented. Scoped, hashed, revocable API tokens with group allowlists, read/write scopes, and expiry are implemented. Scheduled backups, restore validation, and advanced delivery diagnostics remain planned.

### Credential protection

The current database stores Roblox credentials locally without encryption. Add authenticated encryption at rest using a dedicated key supplied outside the database (environment variable or protected secret file).

Requirements:
- Never commit encryption keys or secrets.
- Include a tested migration path for existing plaintext credentials.
- Fail closed when encrypted data cannot be decrypted.
- Do not silently overwrite or discard credentials during migration.
- Redact secrets from API responses, exception messages, diagnostic output, and exports.

### API token scopes

Replace the single unrestricted bot API token with independently managed tokens:
- Per-token label and owner.
- Per-token group allowlist.
- Read/write permission scopes.
- Expiration and revocation.
- Last-used timestamp and safe metadata.
- Hash tokens at rest; show the secret only once at creation.
- Preserve a documented rotation/migration path for existing integrations.

### Backups and recovery

Add:
- Consistent SQLite backup operation.
- Scheduled backup retention settings.
- Backup integrity checks.
- Restore validation and pre-restore backup.
- Versioned backup metadata and clear failure reporting.

Backups contain sensitive information and must be protected like the live database.

### Health and diagnostics

Add a diagnostics screen for:
- Audit poll status and last successful fetch.
- API authentication and permissions.
- Rate-limit responses and retry-after windows.
- Role/member cache freshness.
- Worker health and join-gate status.
- Database integrity and disk space where available.
- Webhook and Discord delivery status.

Do not treat HTTP 401/403, partial pages, empty responses, or stale cache as successful syncs. Distinguish unavailable, stale, partial, and healthy states.

---

## Dashboard and product design

Keep the current dark, responsive dashboard and existing visual language. Improve navigation as the platform grows:

- Overview
- Groups
- Incidents
- Audit log
- Members
- Staff activity
- Snapshots
- Recovery
- Approvals
- Protection
- Join gate
- Access control
- Integrations
- Settings

Add a consistent page header, filters, loading/empty/error states, clear destructive-action warnings, and mobile-friendly tables. Avoid dashboard-only permission checks; every write must be authorized by the server.

Branding can be refined after the core features work. The product should remain recognizable as Revert Bot until a deliberate rename is approved.

## Cross-cutting safety rules

1. Numeric Roblox user IDs are authoritative. Usernames and display names are presentation metadata only.
2. Never infer a member's role or identity from a display name.
3. Additive multi-role endpoints are the default for role operations. Do not substitute set-rank for multi-role assignment.
4. All bulk/destructive operations require an exact preview, target list, bounded batch size, and explicit confirmation.
5. Re-check role hierarchy, permissions, membership, watchlists, and credentials immediately before writes.
6. A timeout or server error may have an unknown write outcome. Require verification on Roblox before retry.
7. Imported historical records are read-only and cannot trigger live automation.
8. Dry-run, simulation, and replay modes must not call Roblox write endpoints.
9. Never kick or remove members based solely on an ambiguous or incomplete data response.
10. Keep tests offline with the mock Roblox API; add regression cases before enabling each live-write path.

## Definition of done for each release

- Existing tests pass.
- New unit, route, integration, migration, permission, and failure-path tests are added.
- Dashboard smoke test covers every new view and destructive modal.
- README and API documentation are updated.
- Existing database upgrades without losing groups, policies, audit records, or credentials.
- No secrets appear in API responses or logs.
- Mock tests cover missing, stale, partial, rate-limited, unauthorized, and unknown-outcome responses.
- Manual test instructions use a disposable test group before production use.

## Suggested implementation order

1. Database migrations and multi-user authentication.
2. Server-side permission enforcement and administrator action history.
3. Approval queue and high-risk operation integration.
4. Incident data model and alert correlation.
5. Incident Center UI and responder workflow.
6. Staff activity analytics and read-only policy replay.
7. Snapshots, comparison, and additive restoration.
8. Member directory enrichment and fleet overview.
9. Credential encryption, scoped API tokens, backup/restore, diagnostics.
10. Separate Discord companion and notification routing.

This order prioritizes authorization and write safety before adding more automation or external control surfaces.
