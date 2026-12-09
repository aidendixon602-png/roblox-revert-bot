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
| **Audit log viewer** | Every action Roblox records, searchable and filterable, with one-click revert. CSV export. |
| **Revert engine** | Restores the previous role from an audited `ChangeRank`. Restores kicked members via the recovery queue (Roblox has no un-kick API — see below). |
| **Panic button** | Reverts *everything* in the last N minutes that wasn't done by a trusted actor. |
| **Re-ranking** | Single or bulk rank up to 100 users at once, by username or user id. Kick from the member list. |
| **Protection policy** | Per-group thresholds, trusted actors, watch list, dry-run mode, auto-revert on/off. |
| **Recovery queue** | Members removed during a raid are tracked so you can put them back. |
| **Bot API** | Bearer-token REST API so a Discord bot or script can rank people. |
| **Zero dependencies** | Pure Node.js 22+ (built-in `node:sqlite`, `fetch`, `node:test`). No `npm install` needed. |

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

The cookie is stored in your local SQLite database and never sent to the browser. Only use it from
a host you control, and never commit it.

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

## Reverting a raid

1. **Audit log** → filter by the attacker's user id, or click `flagged`.
2. Either revert rows individually, or use **Revert burst** with the attacker's user id to undo
   everything they did in a window.
3. Or hit **⚠ Panic revert** in the top bar to revert the last 15 minutes wholesale.

Kicks are handled differently because Roblox cannot un-kick a user: the bot puts them in the
**recovery queue** and tries to accept an existing join request (which restores their old rank).
If they have to rejoin manually, the queue remembers the rank to give them back.

## Bot API

Get the token from **Settings → Bot API token**, then:

```bash
curl -X POST http://localhost:8080/api/bot/rank \
  -H "Authorization: Bearer rb_xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{"groupId": 1234567, "username": "Builderman", "rank": 80}'
```

| Endpoint | Purpose |
| --- | --- |
| `GET /api/bot/groups` | List configured groups |
| `POST /api/bot/rank` | Rank by `roleId`, `rank`, or `role` name with `userId`/`username` |

## Configuration

All settings are environment variables (or `.env`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `ADMIN_USER` | `admin` | Dashboard username |
| `ADMIN_PASSWORD` | generated | Dashboard password (env value always wins) |
| `SESSION_SECRET` | derived | Cookie signing secret |
| `DATA_DIR` | `./data` | Where the SQLite database lives |
| `DEMO` | – | `1` disables outbound webhooks |
| `POLL_INTERVAL_SECONDS` | `20` | Audit-log poll interval |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `LOG_JSON` | – | `1` for structured logs |
| `COOKIE_SECURE` | – | `1` when serving over HTTPS |

## Security notes

- Single-admin authentication with scrypt password hashing and HttpOnly, SameSite=Lax session
  cookies. Login is rate-limited per IP.
- State-changing requests are rejected when the `Origin` header doesn't match the host.
- Credentials (API key, cookie) are never returned to the browser — the API masks them.
- The dashboard has no third-party scripts, CDNs, or fonts. It is fully self-contained.
- Run behind HTTPS (a reverse proxy) if exposed to the internet, and set `COOKIE_SECURE=1`.

## Development

```bash
npm test          # 28 unit + integration tests, no network needed
node scripts/demo.js   # seed a fake group with a simulated raid
DEMO=1 npm start       # then sign in and look around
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
  detector.js        raid/abuse heuristics
  revert.js          revert engine + recovery queue
  notify.js          webhook notifications
  roblox/client.js   Roblox API client, throttling, retries, audit-log parsing
  http/router.js     tiny http router
  http/auth.js       sessions, CSRF, bot tokens
  http/routes.js     REST API
public/              dashboard (vanilla JS, no build step)
tests/               node:test suites + mock Roblox
```

## Limitations

- Roblox provides no Open Cloud endpoint for kicking or un-kicking; those paths need a cookie.
- The audit log only goes back so far, and the API page size caps at 500. The bot stores what it
  sees, so history before you installed it is limited to what Roblox still returns.
- Open Cloud ranking rejects writes above the API key owner's own rank.
- Reverting a `ChangeRank` requires the old role to still exist in the group.

## License

MIT
