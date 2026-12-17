# Roblox Revert Bot

A self-hosted Roblox group security console. It watches your group's audit log, detects raids
and admin abuse, reverts the damage, and gives you a dashboard to review every action, re-rank
members, and lock things down.

Built to replace the paid tools ([RankGun](https://www.rankgun.works/)) and one-off scripts
([Quenty/roblox-group-autoranker](https://github.com/Quenty/roblox-group-autoranker),
[polaris-rbx/group-defender](https://github.com/polaris-rbx/group-defender)) with something you
run yourself.

```
  Roblox audit log
         │  poll every 20s
         ▼
     ┌────────┐     ┌─────────────┐
     │detector│────>│alerts + hook│
     └────┬───┘     └─────────────┘
          │
          ▼
   ┌─────────────┐
   │revert engine│──> Roblox Open Cloud API
   └─────────────┘
```

## What it does

| Feature | Detail |
| --- | --- |
| **Raid detection** | Mass ranks, mass kicks, join waves, single-action rank jumps, ranks above a protection ceiling, coordinated multi-actor attacks, and activity storms. |
| **Join gate** | *Preventive:* screens new members against account-age / approved-request rules and removes the ones that fail, before they can act. |
| **Audit log viewer** | Every action Roblox records, searchable and filterable, with one-click revert. CSV export. |
| **Revert engine** | Restores the previous role from an audited `ChangeRank`. Restores kicked members via the recovery queue (Roblox has no un-kick API — see below). |
| **Panic button** | Reverts *everything* in the last N minutes that wasn't done by a trusted actor. |
| **Re-ranking** | Single-member ranking is immediate. Bulk set-rank requests go through a second-administrator approval; bulk kicks use the same queue. |
| **Protection policy** | Per-group thresholds, trusted actors, watch list, dry-run mode, auto-revert on/off. |
| **Recovery queue** | Members removed during a raid are tracked so you can put them back. |
| **Member profiles** | Look up a member’s current Open Cloud roles, using numeric user IDs and clearly marking when Roblox omits the full roles list. |
| **Group snapshots** | Captures member-sync history, labels incomplete syncs, and compares added, removed, and changed visible role assignments. |
| **Diagnostics** | Reports monitor health, per-group connection status, database integrity, cache counts, and credential-encryption configuration. |
| **Connection recovery** | Detects rejected credentials, pauses repeated authentication attempts, backs off after interruptions, and surfaces manual reauthentication requirements. | 
| **Audit deduplication** | Stable fingerprints prevent repeated audit pages, including records with missing actor or target IDs, from creating duplicate live history. | 
| **Release updater** | Checks stable GitHub releases and supports an owner-run install with a verified database backup, test gate, and code rollback. |
| **Database backups** | Creates consistent SQLite snapshots, verifies integrity, and applies configurable local retention. |
| **Scoped API tokens** | Create revocable integration credentials limited to selected groups and read/write scopes, with optional expiration. |
| **Multi-user access control** | Separate Owner, Administrator, Moderator, and Auditor accounts with server-enforced permissions and an access history. |
| **Incident Center** | Correlates repeated detections into persistent incidents with timelines, responder notes, and resolution states. |
| **Staff activity** | Audit-backed summaries of staff actions, rank changes, removals, flagged events, and reverts. |
| **Two-person approvals** | Bulk additive role changes, bulk set-rank, and bulk kicks require a different administrator to review and execute the request. |
| **Bot API** | Bearer-token REST API so a Discord bot or script can rank people. |
| **Zero dependencies** | Pure Node.js 22+ (built-in `node:sqlite`, `fetch`, `node:test`). No `npm install` needed. |

## Updates and rollback

The dashboard also checks stable releases in the background every six hours and lets the Owner request an immediate check. Check manually with `npm run update:check`. Stop the running bot and make sure the Git working tree is clean before installing with `npm run update:install`. The updater fetches release tags, creates and verifies a SQLite backup, fast-forwards the current branch only, and runs the test suite. If tests fail, it resets the code to the previous commit. After a successful install, restart the bot.

To roll back the most recent successful code update, run `npm run update:rollback` from the repository root and restart the bot. The database backup is retained separately. Code rollback does not restore the database; do not restore an older database unless you have separately reviewed the data-loss impact. The updater requires Git, npm, a published stable GitHub release, and a clean working tree. It does not modify Roblox credentials or attempt to refresh API keys/cookies.

## Quick start

Requirements: **Node.js 22.5 or newer** (for the built-in SQLite driver).

```bash
git clone <this repo>
cd roblox-revert-bot

# Optional: set your own admin password and poll interval
cp .env.example .env

npm start
```

Open <http://localhost:8080>. On first boot the server prints a generated admin password in the
console; or set `ADMIN_PASSWORD` in `.env` to choose your own.

### 1. Get a Roblox Open Cloud API key

1. Go to <https://create.roblox.com/dashboard/credentials>.
2. Create an API key **as a user account** (not as a group) — group-owned keys are rejected by
   the group writing endpoints.
3. Add the **Groups** API with the `group:read` and `group:write` scopes, and restrict it to your
   group id.
4. The user who created the key must be able to manage the ranks you want the bot to change.
   Roblox will not let a key rank someone above the key owner's own rank.

Paste the key into **Settings → Credentials** in the dashboard. That single key covers the audit
log, role listing, membership lookup and ranking.

### 2. (Optional) Add a `.ROBLOSECURITY` cookie

Roblox has no Open Cloud endpoint for kicking a member, and no way to un-kick one. If you want the
bot to be able to kick raid accounts or restore kicked members, add a **bot account's**
`.ROBLOSECURITY` cookie and make sure that account has kick permission in the group.

The cookie can also authenticate legacy audit-log reads when Roblox permits it;
roles and member lists can be read from public endpoints. If an Open Cloud key is
rejected with HTTP 401/403 and a cookie is configured, read-only member sync,
audit polling, and incident searches automatically use public roles and the
cookie where needed. Public roles may omit private roles; the existing role cache
is preserved. Automatic protection reverts are paused for that fallback poll;
actions recorded during it are not automatically retried when the key works again,
so review them manually. The separately configured join gate is unchanged and may
still perform its configured actions. The bot does not change the saved key or
policy, and a healthy key restores normal behavior for future polls. If a saved Open Cloud
key is invalid and you prefer cookie-based reads, choose **Settings → Remove
Open Cloud key**. This switches protection monitoring to alert-only to avoid automatic reverts
when polling resumes. The separately configured join gate is unchanged and may
still act if enabled. Test credentials afterward; a cookie may
expire or lack the group's audit permission. Additive multi-role recovery still
requires an Open Cloud key: do not use the legacy set-rank action for it, because
that can replace a member's other roles.

The cookie is an account session credential stored in the local SQLite database and never sent to the browser. Configure `CREDENTIAL_ENCRYPTION_KEY` to encrypt saved API keys and cookies at rest with AES-256-GCM; without that setting, credentials remain plaintext in the database. Keep the encryption key separate from database backups. Only use a cookie on a host you control, protect backups, and never share or commit it.

Roblox Open Cloud API keys and `.ROBLOSECURITY` cookies do not expose a general refresh-token endpoint to this application. The monitor validates them through normal API calls, detects HTTP 401/403 rejections, retries authentication failures on a longer cooldown, and marks the group as requiring manual credential replacement. Temporary network/rate-limit failures use progressive backoff. A rejected Open Cloud key can use a configured cookie for supported read-only audit fallback, but the dashboard continues to flag the rejected key.

### 3. Pick a mode

| Mode | Behaviour |
| --- | --- |
| `off` | The bot records actions but never alerts or reverts. |
| `alert` | Detects and alerts (dashboard + webhook). You revert manually. **Start here.** |
| `revert` | Detects, alerts, and automatically undoes dangerous actions. |

Turn on **Dry run** first if you want to see what auto-revert *would* do without writing to Roblox.

## How detection works

Every poll (default 20s) the bot pulls the newest audit-log page and stores any entries it hasn't
seen before. Each new entry is evaluated immediately against the group's policy:

| Code | Trigger | Default |
| --- | --- | --- |
| `rank-above-ceiling` | Someone set a rank at or above `protectedRank` | ≥ 200 |
| `rank-jump` | One rank change moved a member `rankJumpThreshold` or more ranks | ≥ 2 |
| `mass-rank` | One actor changed `massRankThreshold` ranks inside the window | ≥ 5 / 5 min |
| `mass-kick` | One actor removed `massKickThreshold` members inside the window | ≥ 3 / 5 min |
| `join-wave` | `massJoinThreshold` joins inside the window | ≥ 25 / 5 min |
| `compromised-chain` | 3+ different actors re-ranked the same target 4+ times | any |
| `activity-storm` | Total writes far above the trailing baseline | 25+ and 4× baseline |
| `protected-target` | Any moderation action against a watch-listed user | — |

The **group owner** and anyone in `trustedActorIds` are exempt. Anyone in `watchTargetIds` is
never modified by automation.

Thresholds, trusted actors, and the watch list live under **Protection** in the dashboard.

## Join gate (preventive)

Detection is reactive — it reads the audit log after a change lands. The join gate is the
opposite: it screens accounts at the door.

Each pass it looks at recently accepted members and removes anyone who fails an enabled rule:

| Rule | Default | Notes |
| --- | --- | --- |
| Minimum account age | off (0 days) | 7–14 days is the usual anti-raid setting |
| Require an approved join request | off | Kicks accounts that appeared without a request |
| Remove moderated/banned accounts | off | Uses Roblox's `isBanned` flag |
| Ignore anyone at or above rank | 80 | Staff who join high are never gated |

It is **disabled and in dry-run by default** — dry run logs exactly who it *would* remove so you
can watch it for a week before letting it kick anyone. Owned by the dashboard's **Join gate** tab.

Two design notes:

- Passes run in a **worker thread** per group. Verifying "did this account have an approved
  request?" costs one request per pending application, and a raid with hundreds of applications
  would otherwise stall the poller. Workers never receive credentials — the main process does
  the writes, so the API key and cookie stay in one place.
- If the join-request list comes back empty or unreadable, the gate **skips** rather than treating
  every join as unapproved. A false positive here would mean mass-kicking real members.

The gate needs a cookie to kick (same limitation as the rest of the bot).

## Reverting a raid

1. Secure the group and review Roblox's audit log.
2. Use **Raid recovery** to search older pages, choose verified affected members,
   and preview a role addition before applying it.
3. **Avoid Revert burst, Panic revert, and automatic rank reverts for multi-role
   groups:** they use set-rank and can remove other roles.

Kicks are handled differently because Roblox cannot un-kick a user: the bot puts them in the
**recovery queue** and tries to accept an existing join request (which restores their old rank).
If they have to rejoin manually, the queue remembers the rank to give them back.

## Bot API

Get the token from **Settings → Bot API token**. It grants access to every
configured group, including live writes; keep it secret and use HTTPS when
connecting remotely. **Rotate token** immediately revokes the old token and
invalidates its pending previews. The token is stored in the local database,
which is not encrypted.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/bot/groups` | List configured groups |
| `GET /api/bot/groups/:id/roles` | List cached group roles |
| `GET /api/bot/groups/:id/members/:userId/roles` | Read a member's current Open Cloud roles |
| `GET /api/bot/groups/:id/audit` | Read locally cached audit entries (up to 100 per page) |
| `POST /api/bot/groups/:id/role-operations/preview` | Preview adding or removing one role for up to 25 users |
| `POST /api/bot/groups/:id/role-operations/execute` | Apply the preview after explicit confirmation |
| `POST /api/bot/rank` | **Legacy set-rank:** replaces other roles; use with care |

See [API documentation](docs/api.md) for requests, results, and safety limits.
The dashboard's **Ranking → Add or remove a role** offers the same previewed
operations without replacing other roles. Preview does not write; execution is a
real write regardless of the group's dry-run policy. Test on one user first.

## Dashboard access control

The first-run administrator is migrated to the **Owner** account. From **Access control**, the Owner can create Administrator, Moderator, and Auditor accounts, change roles, disable accounts, reset temporary passwords, and review administrative access history.

Permissions are checked by the server on every request. Hiding a dashboard control is not treated as authorization. The Owner account cannot be disabled or demoted from the account-management page. New staff accounts require a temporary password of at least 12 characters.

| Role | Access |
| --- | --- |
| Owner | Full access, including account administration |
| Administrator | Group configuration, protection, ranking, incidents, recovery, and settings |
| Moderator | Dashboard and audit review, alerts, incident viewing, and recovery permissions explicitly granted by route policy |
| Auditor | Read-only dashboard, audit, and incident review |

Every account should use its own login. Do not share the Owner credentials.

### Recovering dashboard access

If `ADMIN_PASSWORD` is set, it overrides the Owner password in the database at every startup. Change that environment value (and `ADMIN_USER` if needed), then restart the bot to recover access. For Docker, update `.env` and run `docker compose up -d`.

If `ADMIN_PASSWORD` is not set, stop the bot and reset the account from the app host. The command asks for the new password without echoing it and requires at least 12 characters:

```bash
npm run account:reset-password -- <current-username>
```

The reset re-enables the selected account and records the local-console reset in access history. Restart the bot afterward. Keep the database backup safe; do not delete the database volume as a password recovery method.

## Incident Center and staff activity

Security findings are correlated into persistent incidents. Repeated findings for the same actor or target update the active incident instead of creating an unrelated entry each time. The Incident Center records severity, status, actor/target IDs, first and last seen times, detection events, responder notes, and resolution summaries.

Available incident statuses are Open, Investigating, Contained, Resolved, and False Positive. Incident notes and status changes are attributed to the dashboard account that made them.

## Two-person approvals

Bulk additive role changes, bulk set-rank, and bulk kicks must be submitted to the **Approvals** queue. The requester cannot approve their own request. A different Administrator or Owner reviews the operation, and the system rebuilds the role preview and rechecks the target list, membership, credentials, role details, and watchlist before executing. Requests expire after 24 hours. Set-rank can replace a member’s other roles, so the approval preview displays a warning. Use additive role operations whenever you need to preserve multi-role memberships.

**Staff activity** summarizes actions already present in the Roblox audit cache. It reports rank changes, removals, flagged actions, reverts, and last activity. High activity is a review signal, not proof of misconduct.

## Platform expansion plan

The remaining staged plan, including additive snapshot restoration, richer multi-role member profiles, scheduled backups and restoration, and a Discord companion, is maintained in [docs/PLATFORM_EXPANSION.md](docs/PLATFORM_EXPANSION.md). Features not shown in the current dashboard should be treated as planned, not available.

## Configuration

All settings are environment variables (or `.env`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `ADMIN_USER` | `admin` | Dashboard username |
| `ADMIN_PASSWORD` | generated | Dashboard password (env value always wins) |
| `SESSION_SECRET` | derived | Cookie signing secret |
| `CREDENTIAL_ENCRYPTION_KEY` | unset | Optional 32-byte base64 or 64-character hex key for AES-256-GCM credential encryption |
| `DATA_DIR` | `./data` | Where the SQLite database lives |
| `DEMO` | – | `1` disables outbound webhooks |
| `POLL_INTERVAL_SECONDS` | `20` | Audit-log poll interval |
| `BACKUP_INTERVAL_HOURS` | `24` | Scheduled SQLite backup interval; `0` disables scheduled backups | 
| `BACKUP_RETENTION` | `10` | Number of recent backups to retain (1–100) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `LOG_JSON` | – | `1` for structured logs |
| `COOKIE_SECURE` | – | `1` when serving over HTTPS |

## Saving and backing up data

The bot stores group configuration, cached audit records, alerts, role/member
cache, recovery search settings, matching entries from fetched incident pages,
and recovery results in
its SQLite database (normally `data/revert-bot.db`). Keep running from the same
folder and keep the `data` directory when updating or reinstalling. Docker
Compose stores it in the `revert-bot-data` named volume; deleting the volume
removes the saved data. The database is local to the server, not automatically
synced across computers or backed up.

For a simple backup, **stop the bot first**, then copy the whole `data` folder
(or back up the Docker volume) to a secure location. Also keep a separate,
secure copy of your `.env` if you customized it. Restore to the same data
location before restarting. If you set `DB_FILE` or `DATA_DIR`, back up that
custom location instead. The database contains sensitive operational data. With `CREDENTIAL_ENCRYPTION_KEY` configured, saved Roblox API keys and cookies are encrypted at rest; without it, legacy credentials remain plaintext. Protect the database, `.env`, and encryption key. Never upload or share them.
Searches and previews that are still in progress are not persisted as executable
operations; repeat the search and review before making any changes. A dashboard
polling interval is saved; `POLL_INTERVAL_SECONDS` supplies the initial default.
If `ADMIN_PASSWORD` is set in the environment or `.env`, it takes precedence
over dashboard password changes when the bot restarts.

## Security notes

- Multi-user dashboard authentication with Owner, Administrator, Moderator, and Auditor roles. Passwords use scrypt hashing; sessions use HttpOnly, SameSite=Lax cookies and login is rate-limited per IP.
- Access-control changes and successful dashboard sign-ins are recorded in a separate administrative history. Disabled accounts are rejected on their next request.
- State-changing requests are rejected when the `Origin` header doesn't match the host.
- Credentials (API key, cookie) are never returned to the browser — the API masks them.
- The shared bot API token is visible and rotatable only by the Owner account. Administrators can use group settings without seeing that token.
- Scoped API tokens are hashed at rest, limited to an explicit group allowlist and `read`/`write` scopes, and can be expired or revoked. The legacy shared token remains supported for compatibility.
- The Diagnostics page exposes database integrity and connection metadata, but never returns Roblox credential values.
- Set `CREDENTIAL_ENCRYPTION_KEY` to encrypt saved Roblox API keys and session cookies at rest with AES-256-GCM. On startup, existing plaintext credentials are migrated automatically. Keep the key outside the repository and with secure backups; without it, legacy credentials remain plaintext.
- The dashboard has no third-party scripts, CDNs, or fonts. It is fully self-contained.
- Run behind HTTPS (a reverse proxy) if exposed to the internet, and set `COOKIE_SECURE=1`.

## Deployment

### Docker

```bash
cp .env.example .env      # at minimum, set ADMIN_PASSWORD
docker compose up -d --build
```

The container runs as a non-root user with a read-only root filesystem, and the SQLite database
lives in a named volume. Port 8080 is bound to `127.0.0.1` — front it with a reverse proxy.

### systemd + nginx

```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/revert-bot
sudo ln -s /etc/nginx/sites-available/revert-bot /etc/nginx/sites-enabled/
sudo certbot --nginx -d bot.example.com
```

Then set `COOKIE_SECURE=1` in the app's environment. The supplied nginx config sets a strict
CSP and proxies to the app on loopback.

## Development

```bash
npm test                          # 50 unit + integration tests, no network needed
node scripts/demo.js              # seed a fake group with a simulated raid
DEMO=1 npm start                  # then sign in and look around
node scripts/ui-smoke.js          # render every view headlessly and check for errors
```

The test suite includes a mock Roblox API (`tests/mock-roblox.js`) so the full
poll → detect → revert pipeline is exercised offline.

### Layout

```
src/
  server.js          HTTP server, static files, lifecycle
  config.js          env configuration
  db.js              SQLite schema + Store (groups, roles, members, actions, alerts, reverts)
  monitor.js         poll loop, detection dispatch, automated remediation
  joinGateWorker.js  worker-thread join gate pass
  joinGateHost.js    worker lifecycle + credential-free message bus
  joinGateConfig.js  join gate defaults
  detector.js        raid/abuse heuristics
  revert.js          revert engine + recovery queue
  notify.js          webhook notifications
  roblox/client.js   Roblox API client, throttling, retries, audit-log parsing
  http/router.js     tiny http router
  http/auth.js       sessions, CSRF, bot tokens
  http/routes.js     REST API
public/              dashboard (vanilla JS, no build step)
deploy/              nginx sample config
scripts/             demo seeder, headless UI smoke test
tests/               node:test suites + mock Roblox
```

## Limitations

- Roblox provides no Open Cloud endpoint for kicking or un-kicking; those paths (and the join
  gate) need a cookie.
- The audit log only goes back so far, and the API page size caps at 500. The bot stores what it
  sees, so history before you installed it is limited to what Roblox still returns.
- Open Cloud ranking rejects writes above the API key owner's own rank.
- Reverting a `ChangeRank` requires the old role to still exist in the group.

## License

MIT

## Raid recovery (reviewed role assignment)

Roblox now supports multiple roles per member. **The older Ranking, rank
revert, panic revert, and automatic rank-revert features use a set-role API
that can remove a member's other roles. Do not use them for multi-role recovery.**
Roblox documents this behavior in its [multiple-roles announcement](https://devforum.roblox.com/t/level-up-your-community-assign-multiple-roles-per-member/4525605).

Use **Raid recovery** instead to review an actor's history one page at a time:

1. Add the group with a user-owned Open Cloud API key that can read the audit
   log and assign the relevant role. Alternatively, a valid group-authorized
   cookie can search the audit log in read-only mode; adding roles still requires
   an Open Cloud key. Get the actor's numeric user ID. Use the
   current-time buttons or quick ranges (last hour, 24 hours, today, 7 days or
   30 days), or choose the incident start and end in your device's local time.
   The selected end minute is included in full.
2. Search, and compare each entry with Roblox's audit log. Select only targets
   you have independently verified should receive the chosen role. Audit action
   names and fields vary; this tool does **not** infer that a selected event
   removed the role or that a later removal was illegitimate. Display names are
   not reliable identifiers; use user IDs. No entries are preselected.
3. Choose the role, preview up to 25 targets, review every entry and type
   `RESTORE` to add that role. This is a real write, regardless of the policy's
   dry-run setting. It uses Open Cloud `:assignRole`, not the old role-replacing
   PATCH. Check the individual results and verify in Roblox. The API key owner
   must have sufficient permissions and role hierarchy.
4. Repeat for the rest of the current page, then load the next older page.
   Search settings, the selected role, matching entries from fetched pages and
   recovery results are saved in the bot's database per group and survive a
   server restart. View saved entries and past results on the recovery screen.
   Archived entries
   are read-only; search again to make a new preview. Checkboxes, active search
   sessions and confirmation previews expire for safety. The tool only saves
   matching entries from pages you actually load and cannot guarantee Roblox
   returned all history.
   Memberships are looked up by user ID; missing members are skipped rather
   than guessed. A timeout can have an unknown outcome:
   verify in Roblox before retrying. Results are recorded in the local reverts
   log. Importing history does not trigger the live monitor's automation.

Do not share API keys or cookies. Credentials remain unencrypted in the local
SQLite database; protect that database and the computer it runs on. This flow
has offline mock tests but has not been tested against a live Roblox group.
