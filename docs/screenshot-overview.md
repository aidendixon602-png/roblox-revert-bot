# Dashboard screenshots

The dashboard is a single self-contained page. These are the views you get after
adding a group:

**Overview** — group health, 24h action counts, recent alerts and reverts, monitor status.

**Audit log** — every action Roblox recorded, with filters (action type, actor, target,
flagged only, date range), one-click revert per row, bulk revert by actor, and CSV export.

**Members** — cached member directory synced from Roblox, searchable, with per-row rank
and kick actions.

**Ranking** — bulk rank up to 100 users at once and a visual rank ladder.

**Alerts** — everything the detector has raised, with severities and acknowledgement.

**Protection** — response mode (off / alert / auto-revert), dry run, detection thresholds,
trusted actors and watch list.

**Settings** — per-group API key and cookie, webhook, test buttons, bot API token,
poll interval, password change.

> Screenshots are intentionally omitted from the repo to keep it dependency-free.
> Run `node scripts/demo.js && DEMO=1 npm start` and open http://localhost:8080 to see
> the dashboard populated with a simulated raid.
