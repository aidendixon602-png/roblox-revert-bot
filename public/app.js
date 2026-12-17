// Revert Bot dashboard. Vanilla ES modules, no build step.
import { formatLocalDateTime, parseLocalDateTime, incidentRange } from './incidentTime.js';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  user: null,
  groupId: null,
  groups: [],
  page: 'overview',
  policy: null,
  roles: [],
};

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const message = data?.error ?? `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(message, kind = 'info', ms = 3800) {
  const host = $('#toast-host');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

function timeAgo(iso) {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return '—';
  const s = Math.round(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
function openModal({ title, bodyHtml, footerHtml = '', onMount }) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = bodyHtml;
  $('#modal-foot').innerHTML = footerHtml;
  $('#modal-root').classList.remove('hidden');
  onMount?.($('#modal-body'), $('#modal-foot'));
}

function closeModal() {
  $('#modal-root').classList.add('hidden');
}

$$('[data-close-modal]').forEach((el) => el.addEventListener('click', closeModal));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

// Mobile navigation uses the same sidebar as desktop, so all controls remain available.
const menuButton = $('#menu-btn');
function setMenuOpen(open, restoreFocus = false) {
  $('#app-view').classList.toggle('menu-open', open);
  document.body.classList.toggle('nav-open', open);
  menuButton.setAttribute('aria-expanded', String(open));
  menuButton.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  if (open) $('#group-select').focus();
  else if (restoreFocus) menuButton.focus();
}
menuButton.addEventListener('click', () => setMenuOpen(!$('#app-view').classList.contains('menu-open')));
$('#nav-backdrop').addEventListener('click', () => setMenuOpen(false, true));
$('.nav').addEventListener('click', (event) => {
  if (event.target.closest('a')) setMenuOpen(false);
});
$('#sidebar').addEventListener('keydown', (event) => {
  if (event.key !== 'Tab' || !$('#app-view').classList.contains('menu-open')) return;
  const focusable = $$('button:not(:disabled), select:not(:disabled), a[href]', $('#sidebar'));
  if (!focusable.length) return;
  if (event.shiftKey && document.activeElement === focusable[0]) {
    event.preventDefault();
    focusable[focusable.length - 1].focus();
  } else if (!event.shiftKey && document.activeElement === focusable[focusable.length - 1]) {
    event.preventDefault();
    focusable[0].focus();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('#app-view').classList.contains('menu-open')) setMenuOpen(false, true);
});
window.addEventListener('resize', () => {
  if (window.innerWidth > 800 && $('#app-view').classList.contains('menu-open')) setMenuOpen(false);
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
async function boot() {
  const me = await api('/api/me').catch(() => ({ authenticated: false }));
  if (!me.authenticated) {
    showLogin();
    return;
  }
  state.user = me.user;
  applyNavigationAccess();
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  await loadGroups();
  await refreshBadge();
  route();
}

function applyNavigationAccess() {
  const role = state.user?.role;
  const isOwner = role === 'owner';
  const isAdministrator = isOwner || role === 'administrator';
  const hidden = {
    access: !isOwner,
    diagnostics: !isAdministrator,
    backups: !isOwner,
    'api-tokens': !isOwner,
    settings: !isAdministrator,
    ranking: !isAdministrator,
    protection: !isAdministrator,
    joingate: !isAdministrator,
  };
  for (const [page, shouldHide] of Object.entries(hidden)) {
    const link = document.querySelector('[data-nav="' + page + '"]');
    if (link) link.classList.toggle('hidden', shouldHide);
  }
  $('#panic-btn').classList.toggle('hidden', !isAdministrator);
}

function showLogin() {
  setMenuOpen(false);
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  const saved = localStorage.getItem('rb:lastUser');
  if (saved) $('#login-user').value = saved;
  $('#login-pass').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('#login-user').value.trim();
  const password = $('#login-pass').value;
  const errEl = $('#login-error');
  errEl.classList.add('hidden');
  try {
    await api('/api/login', { method: 'POST', body: { username, password } });
    localStorage.setItem('rb:lastUser', username);
    $('#login-pass').value = '';
    await boot();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

$('#logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------
async function loadGroups() {
  state.groups = await api('/api/groups').catch(() => []);
  const select = $('#group-select');
  select.innerHTML = state.groups.length
    ? state.groups
        .map((g) => `<option value="${g.id}">${esc(g.name ?? `Group ${g.id}`)}${g.enabled ? '' : ' (paused)'}</option>`)
        .join('')
    : '<option value="">No groups yet</option>';
  const stored = Number(localStorage.getItem('rb:groupId'));
  if (stored && state.groups.some((g) => g.id === stored)) state.groupId = stored;
  else state.groupId = state.groups[0]?.id ?? null;
  if (state.groupId) select.value = String(state.groupId);
  select.onchange = () => {
    state.groupId = Number(select.value) || null;
    localStorage.setItem('rb:groupId', String(state.groupId));
    route();
  };
}

$('#add-group-btn').addEventListener('click', () => openAddGroup());

function openAddGroup() {
  openModal({
    title: 'Add a Roblox group',
    bodyHtml: `
      <div class="field">
        <label>Group ID</label>
        <input id="ag-id" type="number" placeholder="e.g. 1234567" />
        <span class="hint">Found in the group's URL: roblox.com/groups/<b>1234567</b>/...</span>
      </div>
      <div class="field">
        <label>Open Cloud API key <span class="muted">(recommended)</span></label>
        <input id="ag-key" type="password" placeholder="optional but needed for writes + audit log" />
        <span class="hint">Create at create.roblox.com → Credentials. Scopes: group:read, group:write. The key must be created by a user who can manage the ranks you want to change.</span>
      </div>
      <div class="field">
        <label>.ROBLOSECURITY cookie <span class="muted">(optional)</span></label>
        <input id="ag-cookie" type="password" placeholder="for legacy audit reads and kicking members" />
        <span class="hint">A cookie can authenticate legacy audit reads and kicks. It is a sensitive account session, stored unencrypted on this server. Additive multi-role recovery requires an Open Cloud key.</span>
      </div>
      <div class="field">
        <label>Discord/Slack webhook <span class="muted">(optional)</span></label>
        <input id="ag-webhook" type="url" placeholder="https://discord.com/api/webhooks/..." />
      </div>
    `,
    footerHtml: `<button class="btn" data-close-modal>Cancel</button><button class="btn btn-primary" id="ag-save">Add group</button>`,
    onMount: () => {
      $$('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
      $('#ag-save').addEventListener('click', async () => {
        const payload = {
          groupId: Number($('#ag-id').value),
          apiKey: $('#ag-key').value.trim() || undefined,
          cookie: $('#ag-cookie').value.trim() || undefined,
          webhookUrl: $('#ag-webhook').value.trim() || undefined,
        };
        if (!payload.groupId) return toast('Enter a group id', 'error');
        try {
          const group = await api('/api/groups', { method: 'POST', body: payload });
          toast(`Added ${group.name ?? 'group'}`, 'success');
          closeModal();
          await loadGroups();
          state.groupId = group.id;
          $('#group-select').value = String(group.id);
          localStorage.setItem('rb:groupId', String(group.id));
          route();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------
const ROUTES = {
  overview: { title: 'Overview', sub: 'Health, activity and recent alerts', render: renderOverview },
  incidents: { title: 'Incident Center', sub: 'Correlated security events, response timelines, and resolution', render: renderIncidents },
  approvals: { title: 'Approvals', sub: 'Review bulk actions before they reach Roblox', render: renderApprovals },
  audit: { title: 'Audit log', sub: 'Every group action, revertible in one click', render: renderAudit },
  incident: { title: 'Raid recovery', sub: 'Review historical actions and restore roles in small batches', render: renderIncident },
  members: { title: 'Members', sub: 'Search, filter and act on group members', render: renderMembers },
  staff: { title: 'Staff activity', sub: 'Review staff actions and audit-backed activity patterns', render: renderStaffActivity },
  snapshots: { title: 'Group snapshots', sub: 'Compare recorded membership and visible role assignments', render: renderSnapshots },
  ranking: { title: 'Ranking', sub: 'Bulk rank and kick tools', render: renderRanking },
  alerts: { title: 'Alerts', sub: 'Raid and abuse detections', render: renderAlerts },
  protection: { title: 'Protection', sub: 'Detection thresholds and automation', render: renderProtection },
  joingate: { title: 'Join gate', sub: 'Preventive screening for new members', render: renderJoinGate },
  settings: { title: 'Settings', sub: 'Credentials, API token and maintenance', render: renderSettings },
  access: { title: 'Access control', sub: 'Manage dashboard accounts and review administrative access', render: renderAccessControl },
  diagnostics: { title: 'Diagnostics', sub: 'Monitor health, group connections, and database integrity', render: renderDiagnostics },
  backups: { title: 'Database backups', sub: 'Create and review consistent local SQLite backups', render: renderBackups },
  'api-tokens': { title: 'API tokens', sub: 'Create restricted credentials for integrations and scripts', render: renderApiTokens },
};

function route() {
  const page = (location.hash.replace(/^#\//, '') || 'overview').split('?')[0];
  state.page = ROUTES[page] ? page : 'overview';
  $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === state.page));
  const def = ROUTES[state.page];
  $('#page-title').textContent = def.title;
  $('#page-sub').textContent = def.sub;
  def.render().catch((err) => {
    $('#view').innerHTML = `<div class="danger-box">${esc(err.message)}</div>`;
  });
}

window.addEventListener('hashchange', route);
$('#refresh-btn').addEventListener('click', () => route());

// Refresh read-heavy dashboard views automatically. Do not interrupt forms,
// filters, dialogs, hidden tabs, or an in-flight request.
let pageRefreshInFlight = false;
const AUTO_REFRESH_PAGES = new Set([
  'overview', 'incidents', 'audit', 'incident', 'staff', 'snapshots', 'alerts', 'diagnostics',
]);
async function refreshVisiblePage() {
  if (pageRefreshInFlight || document.hidden || !state.user) return;
  if ($('#app-view').classList.contains('hidden') || !AUTO_REFRESH_PAGES.has(state.page)) return;
  if ($('#modal-root').innerHTML.trim()) return;
  const active = document.activeElement;
  if (active?.matches?.('input, textarea, select, [contenteditable="true"]')) return;

  const page = state.page;
  const renderer = ROUTES[page]?.render;
  if (!renderer) return;
  pageRefreshInFlight = true;
  const scrollY = window.scrollY;
  try {
    await renderer();
    if (state.page === page) window.scrollTo({ top: scrollY, behavior: 'instant' });
  } catch (err) {
    console.warn('Automatic dashboard refresh failed:', err);
  } finally {
    pageRefreshInFlight = false;
  }
}
setInterval(refreshVisiblePage, 15_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refreshVisiblePage();
    refreshBadge();
  }
});

$('#panic-btn').addEventListener('click', async () => {
  if (!state.groupId) return toast('Add a group first', 'error');
  openModal({
    title: '⚠ Panic revert',
    bodyHtml: `
      <div class="danger-box">This reverts <b>every</b> rank change and kick in the window below, unless the actor is trusted. Rank reverts can replace and remove other roles. Use with extreme care.</div>
      <div class="field">
        <label>Revert actions from the last</label>
        <select id="panic-window">
          <option value="5m">5 minutes</option>
          <option value="15m" selected>15 minutes</option>
          <option value="1h">1 hour</option>
          <option value="6h">6 hours</option>
          <option value="24h">24 hours</option>
        </select>
      </div>
    `,
    footerHtml: `<button class="btn" data-close-modal>Cancel</button><button class="btn btn-danger" id="panic-go">Run panic revert</button>`,
    onMount: (body, foot) => {
      $$('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
      $('#panic-go').addEventListener('click', async () => {
        const window = $('#panic-window').value;
        try {
          const result = await api(`/api/groups/${state.groupId}/panic`, { method: 'POST', body: { window } });
          toast(`Reverted ${result.reverted}/${result.results.length} action(s)`, 'success', 6000);
          closeModal();
          route();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    },
  });
});

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------
async function renderOverview() {
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';
  const data = await api('/api/overview');
  const status = await api('/api/health').catch(() => ({}));

  // The overview payload carries the live per-group stats; state.groups is the
  // configuration list used by the picker.
  const groupSelect = data.groups.find((g) => g.id === state.groupId) ?? state.groups.find((g) => g.id === state.groupId);
  const critical = data.recentAlerts.filter((a) => a.severity === 'critical' && !a.acknowledged).length;
  

  view.innerHTML = `
    ${
      status.demo
        ? `<div class="warn-box" style="margin-bottom:16px">DEMO=1 only suppresses webhooks. Real Roblox credentials can still make live changes.</div>`
        : ''
    }
    ${
      !state.groups.length
        ? `<div class="card"><h3>No groups configured</h3><p class="muted">Add a group with a Roblox Open Cloud API key to start monitoring the audit log.</p><button class="btn btn-primary" id="empty-add">Add group</button></div>`
        : ''
    }
    <div class="grid grid-4">
      ${statCard('Groups monitored', data.groups.length, `${data.groups.filter((g) => g.enabled).length} active`)}
      ${statCard('Open alerts', data.recentAlerts.filter((a) => !a.acknowledged).length, `${critical} critical`, critical ? 'bad' : '')}
      ${statCard('Actions (24h)', data.groups.reduce((acc, g) => acc + g.actions24h, 0), 'across all groups')}
      ${statCard('Reverts', data.recentReverts.length, 'recently recorded')}
    </div>

    ${
      groupSelect
        ? `<div class="grid grid-2" style="margin-top:16px">
      <div class="card">
        <div class="row-between"><h3>${esc(groupSelect.name ?? `Group ${groupSelect.id}`)}</h3><span class="chip ${groupSelect.enabled ? 'good' : ''}">${groupSelect.enabled ? 'monitoring' : 'paused'}</span></div>
        <div class="grid grid-2" style="margin-top:12px;gap:10px">
          <div class="stat"><span class="label">Members cached</span><span class="value" style="font-size:20px">${groupSelect.memberCount}</span></div>
          <div class="stat"><span class="label">Actions 24h</span><span class="value" style="font-size:20px">${groupSelect.actions24h}</span></div>
          <div class="stat"><span class="label">Mode</span><span><span class="chip ${groupSelect.mode === 'revert' ? 'good' : groupSelect.mode === 'alert' ? 'info' : ''}">${groupSelect.mode}</span></span></div>
          <div class="stat"><span class="label">Last poll</span><span>${timeAgo(groupSelect.lastPolledAt)}</span></div>
        </div>
        <div class="row-between" style="margin-top:12px">
          <span class="chip ${groupSelect.connection?.status === 'connected' ? 'good' : groupSelect.connection?.status === 'credential_warning' ? 'warning' : 'bad'}">Roblox: ${esc((groupSelect.connection?.status ?? 'pending').replaceAll('_', ' '))}</span>
          ${groupSelect.connection?.retryInSeconds ? `<span class="muted small">Retry in ${Math.ceil(groupSelect.connection.retryInSeconds)}s</span>` : ''}
        </div>
        ${groupSelect.connection?.manualActionRequired ? '<div class="warn-box" style="margin-top:10px">Roblox rejected the saved credentials or none are configured. Update the API key or cookie in Settings. Roblox does not provide a silent refresh flow for these credentials.</div>' : ''}
        ${groupSelect.lastError ? `<div class="danger-box" style="margin-top:12px">${esc(groupSelect.lastError)}</div>` : ''}
        <div class="row" style="margin-top:14px">
          <a class="btn btn-sm" href="#/audit">Open audit log</a>
          <a class="btn btn-sm" href="#/protection">Tune protection</a>
        </div>
      </div>
      <div class="card">
        <h3>Monitor</h3>
        <p class="muted small">Polling every ${data.monitor.intervalSeconds}s · last run ${timeAgo(data.monitor.lastRun)} · ${data.monitor.alertsSinceStart} alert(s) this session</p>
        ${data.updates ? `<div class="row-between" style="margin-top:10px;gap:10px"><span class="muted small">Release check: ${data.updates.error ? 'unavailable' : data.updates.updateAvailable ? 'update available: ' + esc(data.updates.latestVersion) : 'up to date'} · ${data.updates.checkedAt ? timeAgo(data.updates.checkedAt) : 'checking'}</span>${state.user?.role === 'owner' ? '<button class="btn btn-sm" id="check-updates">Check now</button>' : ''}</div>${data.updates.updateAvailable && data.updates.releaseUrl ? `<p class="small"><a href="${esc(data.updates.releaseUrl)}" target="_blank" rel="noopener">View stable release</a>. Install from the deployment console after stopping the bot.</p>` : ''}` : ''}
        <div class="section-title" style="margin-top:16px">Recent reverts</div>
        ${
          data.recentReverts.length
            ? `<div class="stack" style="gap:8px">${data.recentReverts
                .slice(0, 5)
                .map(
                  (r) => `<div class="row-between small">
                    <span><span class="chip ${r.status === 'success' ? 'good' : r.status === 'failed' ? 'bad' : 'warning'}">${esc(r.status)}</span> ${esc(r.target_name ?? r.target_user_id ?? '')}</span>
                    <span class="muted">${timeAgo(r.created_at)}</span>
                  </div>`,
                )
                .join('')}</div>`
            : '<p class="muted small">Nothing reverted yet.</p>'
        }
      </div>
    </div>`
        : ''
    }

    <div class="card" style="margin-top:16px">
      <div class="row-between"><h3>Latest alerts</h3><a class="btn btn-sm btn-ghost" href="#/alerts">View all</a></div>
      <div class="stack" style="margin-top:12px;gap:8px">
        ${
          data.recentAlerts.length
            ? data.recentAlerts
                .slice(0, 6)
                .map(
                  (a) => `<div class="alert-item ${esc(a.severity)} ${a.acknowledged ? 'ack' : ''}">
                    <div class="bar"></div>
                    <div><h4>${esc(a.title)}</h4><p>${esc(a.detail ?? '')}</p></div>
                    <div class="when">${timeAgo(a.created_at)}</div>
                  </div>`,
                )
                .join('')
            : '<div class="empty">No alerts. Quiet is good.</div>'
        }
      </div>
    </div>
  `;

  const emptyAdd = $('#empty-add');
  if (emptyAdd) emptyAdd.addEventListener('click', openAddGroup);
  updateMonitorStatus(data, status);
  updateAlertBadge(data.recentAlerts.filter((a) => !a.acknowledged).length);
  const checkUpdates = $('#check-updates');
  if (checkUpdates) checkUpdates.addEventListener('click', async () => {
    checkUpdates.disabled = true;
    checkUpdates.textContent = 'Checking…';
    try {
      const result = await api('/api/updates/check', { method: 'POST', body: {} });
      toast(result.updateAvailable ? 'A stable update is available: ' + result.latestVersion : result.error ? 'Update check unavailable' : 'You are up to date', result.error ? 'error' : 'success');
      await renderOverview();
    } catch (err) {
      toast(err.message, 'error');
      checkUpdates.disabled = false;
      checkUpdates.textContent = 'Check now';
    }
  });
}

function statCard(label, value, sub, kind = '') {
  return `<div class="card stat">
    <span class="label">${esc(label)}</span>
    <span class="value ${kind === 'bad' ? 'value-bad' : ''}">${esc(value)}</span>
    <span class="sub">${esc(sub)}</span>
  </div>`;
}

function updateMonitorStatus(data, health) {
  const el = $('#monitor-status');
  const last = data.monitor.lastRun;
  const age = last ? (Date.now() - new Date(last).getTime()) / 1000 : Infinity;
  const interval = data.monitor.intervalSeconds ?? 20;
  const cls = age < interval * 3 ? 'ok' : age < interval * 10 ? 'warn' : 'err';
  el.innerHTML = `<span class="dot ${cls}"></span> <span>${last ? `polled ${timeAgo(last)}` : 'waiting for first poll'}</span>`;
}

function updateAlertBadge(count) {
  const badge = $('#alert-badge');
  if (!count) return badge.classList.add('hidden');
  badge.textContent = count > 99 ? '99+' : String(count);
  badge.classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------
const ACTION_TYPES = [
  'ChangeRank',
  'RemoveMember',
  'BanMember',
  'AcceptJoinRequest',
  'DeclineJoinRequest',
  'JoinGroup',
  'LeaveGroup',
  'UpdateRolesetRank',
  'UpdateRolesetData',
];

async function renderAudit() {
  if (!state.groupId) return needGroup();
  const view = $('#view');
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const filters = {
    actionType: params.get('actionType') ?? '',
    search: params.get('search') ?? '',
    flagged: params.get('flagged') ?? '',
    days: params.get('days') ?? '',
    offset: Number(params.get('offset') ?? 0),
  };

  view.innerHTML = `
    <div class="danger-box" style="margin-bottom:14px">Warning: existing rank reverts replace all of a member’s roles. For multi-role recovery, use Raid recovery instead.</div>
    <div class="filters">
      <input id="f-search" type="text" placeholder="Search actor, target, description" value="${esc(filters.search)}" />
      <select id="f-type">
        <option value="">All actions</option>
        ${ACTION_TYPES.map((t) => `<option value="${t}" ${filters.actionType === t ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <select id="f-days">
        <option value="">All time</option>
        ${[1, 7, 30]
          .map((d) => `<option value="${d}" ${String(filters.days) === String(d) ? 'selected' : ''}>Last ${d}d</option>`)
          .join('')}
      </select>
      <label class="switch"><input type="checkbox" id="f-flagged" ${filters.flagged === '1' ? 'checked' : ''} /><span class="track"></span> Flagged only</label>
      <span class="spacer"></span>
      <button class="btn btn-sm" id="a-pull">↻ Pull now</button>
      <a class="btn btn-sm" id="a-export" href="/api/groups/${state.groupId}/audit/export">⤓ CSV</a>
    </div>
    <div id="audit-table"><div class="loading"><span class="spinner"></span> Loading…</div></div>
  `;

  const apply = () => {
    const next = new URLSearchParams();
    if ($('#f-search').value.trim()) next.set('search', $('#f-search').value.trim());
    if ($('#f-type').value) next.set('actionType', $('#f-type').value);
    if ($('#f-days').value) next.set('days', $('#f-days').value);
    if ($('#f-flagged').checked) next.set('flagged', '1');
    location.hash = `#/audit${next.toString() ? `?${next}` : ''}`;
  };

  let debounce;
  $('#f-search').addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(apply, 350);
  });
  ['#f-type', '#f-days', '#f-flagged'].forEach((sel) => $(sel).addEventListener('change', apply));

  $('#a-pull').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Pulling…';
    try {
      const res = await api(`/api/groups/${state.groupId}/audit/pull`, { method: 'POST' });
      toast(res.readOnlyFallback ? `Pulled ${res.total} actions with cookie; auto-reverts are paused.` : `Pulled audit log — ${res.total} total actions`, res.readOnlyFallback ? 'error' : 'success');
      renderAudit();
    } catch (err) {
      toast(err.message, 'error');
      e.target.disabled = false;
      e.target.textContent = '↻ Pull now';
    }
  });

  const limit = 50;
  const qs = new URLSearchParams({ limit, offset: filters.offset });
  if (filters.actionType) qs.set('actionType', filters.actionType);
  if (filters.search) qs.set('search', filters.search);
  if (filters.flagged === '1') qs.set('flagged', '1');
  if (filters.days) qs.set('days', filters.days);

  const { actions, total } = await api(`/api/groups/${state.groupId}/audit?${qs}`);
  $('#a-export').href = `/api/groups/${state.groupId}/audit/export?${qs}`;

  const host = $('#audit-table');
  if (!actions.length) {
    host.innerHTML = '<div class="table-wrap"><div class="empty">No audited actions yet. Hit “Pull now” to fetch the live Roblox audit log.</div></div>';
    return;
  }

  host.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th style="width:110px">When</th><th>Action</th><th>Actor</th><th>Target</th><th>Detail</th><th style="width:100px">Status</th><th style="width:90px"></th>
        </tr></thead>
        <tbody>
          ${actions
            .map(
              (a) => `
            <tr>
              <td class="mono" title="${esc(fmtDateTime(a.created_at))}">${timeAgo(a.created_at)}</td>
              <td><span class="chip">${esc(a.action_type)}</span>${a.flagged ? ` <span class="chip critical" title="${esc(a.flag_reason ?? '')}">flagged</span>` : ''}</td>
              <td><div class="who"><span>${esc(a.actor_name ?? a.actor_id ?? '—')}</span></div></td>
              <td><div class="who"><span>${esc(a.target_name ?? a.target_id ?? '—')}</span></div></td>
              <td class="small muted">${esc(a.description ?? '')}</td>
              <td>${
                a.revert_status
                  ? `<span class="chip ${a.revert_status === 'reverted' || a.revert_status === 'success' ? 'good' : a.revert_status === 'failed' ? 'bad' : 'warning'}">${esc(a.revert_status)}</span>`
                  : '<span class="muted small">—</span>'
              }</td>
              <td>${
                ['ChangeRank', 'RemoveMember', 'BanMember', 'JoinGroup', 'AcceptJoinRequest'].includes(a.action_type) && !a.revert_status
                  ? `<button class="btn btn-sm" data-revert="${a.id}">Revert</button>`
                  : ''
              }</td>
            </tr>
          `,
            )
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="row-between" style="margin-top:12px">
      <span class="muted small">${total} action(s) · showing ${filters.offset + 1}–${Math.min(filters.offset + limit, total)}</span>
      <div class="row">
        <button class="btn btn-sm" id="prev-page" ${filters.offset <= 0 ? 'disabled' : ''}>← Newer</button>
        <button class="btn btn-sm" id="next-page" ${filters.offset + limit >= total ? 'disabled' : ''}>Older →</button>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <div class="row-between">
        <div><h3>Bulk revert an actor</h3><p class="muted small">Undo everything one account did in a time window — the usual raid response.</p></div>
        <div class="row">
          <input id="burst-actor" type="number" placeholder="actor user id" style="width:150px" />
          <select id="burst-window" style="width:auto"><option value="15m">15m</option><option value="1h" selected>1h</option><option value="6h">6h</option><option value="24h">24h</option></select>
          <button class="btn btn-sm btn-danger" id="burst-go">Revert burst</button>
        </div>
      </div>
    </div>
  `;

  const navigate = (offset) => {
    const next = new URLSearchParams(location.hash.split('?')[1] ?? '');
    next.set('offset', String(Math.max(0, offset)));
    location.hash = `#/audit?${next}`;
  };
  $('#prev-page').addEventListener('click', () => navigate(filters.offset - limit));
  $('#next-page').addEventListener('click', () => navigate(filters.offset + limit));

  $$('[data-revert]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '…';
      try {
        const result = await api(`/api/groups/${state.groupId}/audit/${btn.dataset.revert}/revert`, { method: 'POST', body: {} });
        toast(result.message, 'success');
        renderAudit();
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
        btn.textContent = 'Revert';
      }
    }),
  );

  $('#burst-go').addEventListener('click', async () => {
    const actorId = Number($('#burst-actor').value);
    if (!actorId) return toast('Enter the actor user id', 'error');
    try {
      const res = await api(`/api/groups/${state.groupId}/revert-actor`, {
        method: 'POST',
        body: { actorId, window: $('#burst-window').value },
      });
      toast(`Reverted ${res.reverted}/${res.results.length} action(s)`, 'success');
      renderAudit();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Historical incident recovery. Nothing is selected or written automatically.
// ---------------------------------------------------------------------------
const incidentDraftQueues = new Map();
async function renderIncident() {
  if (!state.groupId) return needGroup();
  const groupId = state.groupId;
  const view = $('#view');
  let token = null;
  let roles = [];
  let page = null;
  let canRestoreRoles = false;
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading saved recovery settings…</div>';
  let draft;
  let previousSaveFailed = false;
  try {
    await (incidentDraftQueues.get(groupId) ?? Promise.resolve()).catch(() => { previousSaveFailed = true; });
    draft = await api(`/api/groups/${groupId}/incident/draft`);
  }
  catch (err) { view.innerHTML = `<div class="danger-box">Could not load saved recovery settings: ${esc(err.message)}</div>`; return; }
  if (state.groupId !== groupId || state.page !== 'incident') return;
  let savedRoleId = draft?.roleId ?? '';
  view.innerHTML = `
    <div class="stack" style="max-width:1000px">
      <div class="warn-box"><strong>Review carefully.</strong> This tool adds the role you choose to every selected target. It does not prove that an entry removed that role, or that a later change was illegitimate. Check the Roblox audit log first. Other roles are not intentionally removed.</div>
      <form id="incident-search" class="card stack">
        <h3>Find an incident</h3>
        <div class="grid grid-3">
          <div class="field"><label for="incident-actor">Actor’s numeric user ID</label><input id="incident-actor" type="number" min="1" required /></div>
          <div class="field"><label for="incident-from">From (your local time)</label><input id="incident-from" type="datetime-local" required /><button type="button" class="btn btn-sm" id="incident-from-now">Use current time</button></div>
          <div class="field"><label for="incident-to">To (your local time)</label><input id="incident-to" type="datetime-local" required /><button type="button" class="btn btn-sm" id="incident-to-now">Use current time</button></div>
        </div>
        <div><span class="muted small">Quick range (ends at current time)</span><div class="row" style="margin-top:6px">
          <button type="button" class="btn btn-sm" id="incident-hour">Last hour</button><button type="button" class="btn btn-sm" id="incident-day">Last 24 hours</button><button type="button" class="btn btn-sm" id="incident-today">Today</button><button type="button" class="btn btn-sm" id="incident-week">Last 7 days</button><button type="button" class="btn btn-sm" id="incident-month">Last 30 days</button>
        </div></div>
        <button class="btn btn-primary" type="submit">Search audit history</button>
        <p class="muted small">Times use this device’s timezone. The end includes the whole selected minute. Matching entries from each fetched page are saved to this bot; Roblox may have incomplete or unavailable history.</p>
        <p id="incident-save-status" class="muted small" aria-live="polite">${previousSaveFailed ? 'The previous save failed; check these settings and save again.' : draft ? 'Search settings loaded from this bot.' : 'Choose a quick range; settings save when changed.'}</p>
      </form>
      <div id="incident-page"></div>
      <div id="incident-results" aria-live="polite"></div>
      <div class="card stack"><div><h3>Saved audit history</h3><p class="muted small">Matching entries from pages you have fetched are saved on this bot. They are read-only: search Roblox again and review before making changes. Selected checkboxes and previews expire for safety.</p></div><button type="button" class="btn" id="incident-archive-show">View saved audit history</button><div id="incident-archive"></div></div>
      <div class="card"><h3>Recent recovery results</h3><p class="muted small">Recorded on this bot, including failed attempts.</p><div id="incident-history"></div></div>
    </div>`;

  const actorInput = $('#incident-actor');
  const fromInput = $('#incident-from');
  const toInput = $('#incident-to');
  const saveStatus = $('#incident-save-status');
  const defaults = incidentRange('day');
  actorInput.value = draft?.actorId ?? '';
  fromInput.value = draft ? (draft.since ? formatLocalDateTime(new Date(draft.since)) : '') : defaults.from;
  toInput.value = draft ? (draft.until ? formatLocalDateTime(new Date(draft.until)) : '') : defaults.to;
  let saveVersion = 0;
  function saveDraft() {
    const version = ++saveVersion;
    const since = parseLocalDateTime(fromInput.value);
    const until = parseLocalDateTime(toInput.value);
    const snapshot = { actorId: actorInput.value, since: since ? since.toISOString() : null, until: until ? until.toISOString() : null, roleId: savedRoleId };
    saveStatus.textContent = 'Saving search settings…';
    const previous = incidentDraftQueues.get(groupId) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => api(`/api/groups/${groupId}/incident/draft`, { method: 'PUT', body: snapshot }));
    incidentDraftQueues.set(groupId, pending);
    pending.then(() => { if (version === saveVersion) saveStatus.textContent = 'Search settings saved to this bot.'; })
      .catch(() => { if (version === saveVersion) saveStatus.textContent = 'Could not save search settings. Check your connection and try again.'; });
    return pending;
  }
  [actorInput, fromInput, toInput].forEach((input) => input.addEventListener('change', () => { saveDraft().catch(() => {}); }));
  // Capture an actor ID as it is typed; ordered writes avoid stale responses overwriting newer values.
  actorInput.addEventListener('input', () => { saveDraft().catch(() => {}); });
  for (const [button, preset] of [['incident-hour', 'hour'], ['incident-day', 'day'], ['incident-today', 'today'], ['incident-week', 'week'], ['incident-month', 'month']]) {
    $(`#${button}`).addEventListener('click', () => {
      const range = incidentRange(preset);
      fromInput.value = range.from; toInput.value = range.to;
      saveDraft().catch(() => {});
    });
  }
  $('#incident-from-now').addEventListener('click', () => { fromInput.value = formatLocalDateTime(new Date()); saveDraft().catch(() => {}); });
  $('#incident-to-now').addEventListener('click', () => { toInput.value = formatLocalDateTime(new Date()); saveDraft().catch(() => {}); });

  async function loadHistory(offset = 0) {
    const host = $('#incident-history');
    try {
      const data = await api(`/api/groups/${groupId}/incident/history?limit=50&offset=${offset}`);
      if (state.groupId !== groupId || state.page !== 'incident') return;
      host.innerHTML = data.rows.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Member</th><th>Role</th><th>Status</th><th>Detail</th></tr></thead><tbody>${data.rows.map((r) => `<tr><td>${esc(fmtDateTime(r.created_at))}</td><td>${esc(r.target_name ?? 'Unknown')} · ${esc(r.target_user_id ?? '—')}</td><td>${esc(r.to_role ?? '—')}</td><td>${esc(r.status)}</td><td>${esc(r.message ?? '')}</td></tr>`).join('')}</tbody></table></div><div class="row" style="margin-top:10px"><span class="muted small">${data.offset + 1}–${Math.min(data.offset + data.rows.length, data.total)} of ${data.total}</span><button type="button" class="btn btn-sm" id="history-newer" ${data.offset <= 0 ? 'disabled' : ''}>← Newer</button><button type="button" class="btn btn-sm" id="history-older" ${data.offset + data.rows.length >= data.total ? 'disabled' : ''}>Older →</button></div>` : '<p class="muted small">No recovery attempts yet.</p>';
      if (data.rows.length) {
        $('#history-newer').addEventListener('click', () => loadHistory(Math.max(0, data.offset - data.limit)));
        $('#history-older').addEventListener('click', () => loadHistory(data.offset + data.limit));
      }
    } catch (err) { host.innerHTML = `<div class="danger-box">Could not load recovery results: ${esc(err.message)}</div>`; }
  }
  async function loadArchive(offset = 0) {
    const host = $('#incident-archive');
    host.innerHTML = '<div class="loading">Loading saved history…</div>';
    try {
      const data = await api(`/api/groups/${groupId}/incident/archive?limit=50&offset=${offset}`);
      if (state.groupId !== groupId || state.page !== 'incident') return;
      host.innerHTML = data.rows.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Actor</th><th>Target</th><th>Action</th><th>Details</th></tr></thead><tbody>${data.rows.map((r) => `<tr><td>${esc(fmtDateTime(r.created_at))}</td><td>${esc(r.actor_name ?? r.actor_id)} · ${esc(r.actor_id)}</td><td>${esc(r.target_name ?? 'Unknown')} · ${esc(r.target_id ?? '—')}</td><td>${esc(r.action_type)}</td><td>${esc(r.description ?? '')}<br>${esc(JSON.stringify(r.details ?? {}))}</td></tr>`).join('')}</tbody></table></div><div class="row" style="margin-top:10px"><span class="muted small">${data.offset + 1}–${Math.min(data.offset + data.rows.length, data.total)} of ${data.total}</span><button type="button" class="btn btn-sm" id="archive-newer" ${data.offset <= 0 ? 'disabled' : ''}>← Newer</button><button type="button" class="btn btn-sm" id="archive-older" ${data.offset + data.rows.length >= data.total ? 'disabled' : ''}>Older →</button></div>` : '<p class="muted small">No saved pages yet. Search and load pages to save them.</p>';
      if (data.rows.length) {
        $('#archive-newer').addEventListener('click', () => loadArchive(Math.max(0, data.offset - data.limit)));
        $('#archive-older').addEventListener('click', () => loadArchive(data.offset + data.limit));
      }
    } catch (err) { host.innerHTML = `<div class="danger-box">Could not load saved history: ${esc(err.message)}</div>`; }
  }
  $('#incident-archive-show').addEventListener('click', () => loadArchive());
  loadHistory();

  function renderPage() {
    const host = $('#incident-page');
    host.innerHTML = `
      <div class="card stack">
        ${canRestoreRoles ? '' : '<div class="warn-box">This search is read-only because the Open Cloud key is missing or rejected. Public roles may omit private roles. Adding roles without replacing other roles requires a valid key.</div>'}
        <div><h3>Review this page</h3><p class="muted small">Select only entries you verified. Up to 25 different targets per batch. Names may be display names; user IDs identify the account.</p><p class="muted small">Fetched ${page.fetchedCount ?? page.entries.length} record(s); newly archived ${page.newlyArchivedCount ?? 0}. Previously archived records remain available in Saved History and are not duplicated.</p></div>
        <div class="table-wrap"><table><thead><tr><th>Select</th><th>When</th><th>Target / ID</th><th>Action</th><th>Details</th></tr></thead><tbody>
        ${page.entries.length ? page.entries.map((e) => `<tr>
          <td><input class="incident-select" type="checkbox" value="${e.index}" ${!canRestoreRoles || !e.targetId || e.processed ? 'disabled' : ''} aria-label="Select target ${esc(e.targetId ?? 'unavailable')}" /></td>
          <td>${esc(fmtDateTime(e.createdAt))}</td><td>${esc(e.targetName ?? 'Unknown')}<br><span class="mono">${esc(e.targetId ?? 'No user ID')}</span>${e.processed ? ' · processed' : ''}</td>
          <td>${esc(e.actionType)}</td><td>${esc(e.description ?? 'No details')}<br><span class="small muted">${esc(JSON.stringify(e.details ?? {}))}</span></td></tr>`).join('') : '<tr><td colspan="5">No matching entries on this page.</td></tr>'}
        </tbody></table></div>
        <div class="field"><label for="incident-role">Role to add to selected members</label><select id="incident-role"><option value="">Choose a role</option>${roles.filter((r) => r.rank > 1 && r.rank < 255).map((r) => `<option value="${r.id}">${esc(r.name)} (${r.rank})</option>`).join('')}</select></div>
        <div class="row"><button class="btn btn-primary" id="incident-preview" ${canRestoreRoles ? '' : 'disabled'}>Preview selected</button><button class="btn" id="incident-next" ${page.hasNext ? '' : 'disabled'}>Load older page →</button></div>
        <p class="muted small">Loading the next page replaces this page. Selected entries are not carried over.</p>
      </div>`;
    $('#incident-role').value = savedRoleId;
    $('#incident-role').addEventListener('change', () => { savedRoleId = $('#incident-role').value; saveDraft().catch(() => {}); });
    $('#incident-next').addEventListener('click', async (event) => {
      event.currentTarget.disabled = true;
      try {
        page = await api(`/api/groups/${groupId}/incident/${token}/next`, { method: 'POST', body: {} });
        renderPage();
      } catch (err) {
        token = null; page = null;
        host.innerHTML = '<div class="danger-box">Could not load the next page. Search again before making changes; the page may have advanced.</div>';
        toast(err.message, 'error');
      }
    });
    $('#incident-preview').addEventListener('click', async (event) => {
      const indexes = $$('.incident-select:checked', host).map((el) => Number(el.value));
      const roleId = Number($('#incident-role').value);
      if (!indexes.length || !roleId) return toast('Select entries and choose a role', 'error');
      event.currentTarget.disabled = true;
      try {
        const preview = await api(`/api/groups/${groupId}/incident/${token}/preview`, { method: 'POST', body: { indexes, roleId } });
        openModal({
          title: 'Confirm role recovery',
          bodyHtml: `<div class="danger-box">This will add <strong>${esc(preview.role.name)}</strong> to ${preview.entries.length} member(s). This grants the role’s permissions. Verify every person and the incident details below; later legitimate removals may be undone.</div>
            <div class="table-wrap"><table><thead><tr><th>Target / ID</th><th>Action</th><th>Details</th></tr></thead><tbody>${preview.entries.map((e) => `<tr><td>${esc(e.targetName ?? 'Unknown')}<br>${esc(e.targetId)}</td><td>${esc(e.actionType)}</td><td>${esc(e.description ?? '')}<br>${esc(JSON.stringify(e.details ?? {}))}<br>${esc(fmtDateTime(e.createdAt))}</td></tr>`).join('')}</tbody></table></div>
            <div class="field"><label for="incident-confirm">Type RESTORE to confirm</label><input id="incident-confirm" type="text" autocomplete="off" /></div>`,
          footerHtml: '<button class="btn" data-close-modal>Cancel</button><button class="btn btn-danger" id="incident-execute">Add role to selected</button>',
          onMount: () => {
            $$('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
            $('#incident-execute').addEventListener('click', async (click) => {
              const confirmation = $('#incident-confirm').value;
              if (confirmation !== 'RESTORE') return toast('Type RESTORE to confirm', 'error');
              click.currentTarget.disabled = true;
              try {
                const outcome = await api(`/api/groups/${groupId}/incident/${token}/execute`, { method: 'POST', body: { previewId: preview.previewId, confirmation } });
                closeModal();
                loadHistory();
                const succeeded = new Set(outcome.results.filter((r) => r.status === 'success').map((r) => r.targetId));
                page.entries.forEach((e) => { if (succeeded.has(e.targetId)) e.processed = true; });
                renderPage();
                $('#incident-results').innerHTML = `<div class="card"><h3>Batch results</h3><div class="table-wrap"><table><thead><tr><th>Target</th><th>Status</th><th>Detail</th></tr></thead><tbody>${outcome.results.map((r) => `<tr><td>${esc(r.targetName ?? r.targetId)} · ${esc(r.targetId)}</td><td>${esc(r.status)}</td><td>${esc(r.message)}</td></tr>`).join('')}</tbody></table></div></div>`;
              } catch (err) { closeModal(); toast(`${err.message} Check Roblox before retrying.`, 'error'); }
            });
          },
        });
      } catch (err) { toast(err.message, 'error'); }
      finally { event.currentTarget.disabled = false; }
    });
  }
  $('#incident-search').addEventListener('submit', async (event) => {
    event.preventDefault();
    const from = parseLocalDateTime(fromInput.value), to = parseLocalDateTime(toInput.value);
    if (!from || !to || from > to) return toast('Choose a valid start and end time', 'error');
    const actorId = Number(actorInput.value);
    const btn = $('#incident-search button[type="submit"]');
    btn.disabled = true;
    token = null; page = null;
    $('#incident-page').innerHTML = '';
    $('#incident-results').innerHTML = '';
    try {
      await saveDraft();
      const res = await api(`/api/groups/${groupId}/incident/search`, { method: 'POST', body: { actorId, since: from.toISOString(), until: new Date(to.getTime() + 59_999).toISOString() } });
      token = res.token; roles = res.roles; page = res; canRestoreRoles = res.canRestoreRoles;
      $('#incident-results').innerHTML = '';
      renderPage();
    } catch (err) { toast(err.message, 'error'); }
    finally { btn.disabled = false; }
  });
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------
async function renderMembers() {
  if (!state.groupId) return needGroup();
  const view = $('#view');
  view.innerHTML = `
    <div class="filters">
      <input id="m-search" type="text" placeholder="Search username or id" />
      <select id="m-rank"><option value="">All ranks</option></select>
      <span class="spacer"></span>
      <button class="btn btn-sm" id="m-sync">↻ Sync from Roblox</button>
    </div>
    <div id="members-table"><div class="loading"><span class="spinner"></span> Loading…</div></div>
  `;

  const group = await api(`/api/groups/${state.groupId}`);
  state.roles = group.roleList ?? [];
  $('#m-rank').innerHTML = `<option value="">All ranks</option>${state.roles
    .map((r) => `<option value="${r.rank}">${esc(r.name)} (${r.rank})</option>`)
    .join('')}`;

  const load = async () => {
    const qs = new URLSearchParams({ limit: 100 });
    if ($('#m-search').value.trim()) qs.set('search', $('#m-search').value.trim());
    if ($('#m-rank').value) qs.set('rank', $('#m-rank').value);
    const { members, total } = await api(`/api/groups/${state.groupId}/members?${qs}`);
    const host = $('#members-table');
    if (!members.length) {
      host.innerHTML = `<div class="table-wrap"><div class="empty">No cached members. Run “Sync from Roblox” to populate the directory.</div></div>`;
      return;
    }
    host.innerHTML = `
      <div class="table-wrap">
        <table>
          <thead><tr><th>Member</th><th>User ID</th><th>Rank</th><th>Last synced</th><th style="width:230px"></th></tr></thead>
          <tbody>
            ${members
              .map(
                (m) => `<tr>
                  <td><div class="who">${m.thumb ? `<img class="avatar" src="${esc(m.thumb)}" alt="" loading="lazy" />` : '<span class="avatar"></span>'}<span>${esc(m.username ?? m.displayName ?? m.userId)}</span></div></td>
                  <td class="mono">${m.userId}</td>
                  <td>${esc(m.roleName ?? '—')} <span class="tag-rank">${m.rank ?? ''}</span></td>
                  <td class="small muted">${timeAgo(m.lastSyncedAt)}</td>
                  <td>
                    <button class="btn btn-sm" data-profile-user="${m.userId}" data-name="${esc(m.username ?? m.displayName ?? m.userId)}">Profile</button>
                    <button class="btn btn-sm" data-rank-user="${m.userId}" data-name="${esc(m.username ?? '')}">Rank</button>
                    <button class="btn btn-sm btn-danger" data-kick-user="${m.userId}" data-name="${esc(m.username ?? '')}">Kick</button>
                  </td>
                </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>
      <p class="muted small" style="margin-top:10px">${total} cached member(s)${total > members.length ? ` · showing first ${members.length}` : ''}</p>
    `;

    $('[data-profile-user]', host).forEach((btn) =>
      btn.addEventListener('click', () => openMemberProfile(Number(btn.dataset.profileUser), btn.dataset.name)),
    );
        $('[data-rank-user]', host).forEach((btn) =>
      btn.addEventListener('click', () => openRankDialog([{ userId: Number(btn.dataset.rankUser) }], btn.dataset.name)),
    );
    $$('[data-kick-user]', host).forEach((btn) =>
      btn.addEventListener('click', () => kickUser(Number(btn.dataset.kickUser), btn.dataset.name)),
    );
  };

  let debounce;
  $('#m-search').addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(load, 300);
  });
  $('#m-rank').addEventListener('change', load);

  $('#m-sync').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Syncing…';
    try {
      const res = await api(`/api/groups/${state.groupId}/sync`, { method: 'POST', body: {} });
      toast(res.readOnlyFallback ? `Synced ${res.members} member(s) using public roles; private roles may be missing.` : `Synced ${res.members} member(s) and ${res.roles} role(s)`, res.readOnlyFallback ? 'error' : 'success');
      await load();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      e.target.disabled = false;
      e.target.textContent = '↻ Sync from Roblox';
    }
  });

  await load();
}

async function openMemberProfile(userId, name) {
  try {
    const data = await api(`/api/groups/${state.groupId}/members/${userId}/roles`);
    const roleRows = data.rolesListReturned
      ? data.roles
      : (data.highestRole ? [data.highestRole] : []);
    openModal({
      title: 'Member profile',
      bodyHtml: `
        <div class="row-between" style="gap:12px;flex-wrap:wrap">
          <h3>${esc(name ?? 'Roblox member')}</h3>
          <span class="chip">${data.rolesListReturned ? 'Roles returned by Open Cloud' : 'Role list unavailable'}</span>
        </div>
        <div class="card" style="margin-top:12px">
          <div class="muted small">Roblox user ID</div>
          <strong class="mono">${esc(data.userId)}</strong>
          <div class="muted small" style="margin-top:10px">Highest role</div>
          <strong>${esc(data.highestRole?.name ?? (data.highestRole ? 'Role ' + data.highestRole.id : 'Unavailable'))}</strong>
        </div>
        <div style="margin-top:16px">
          <h4>Group roles</h4>
          <div class="stack" style="margin-top:8px;gap:8px">
            ${roleRows.length ? roleRows.map((role) => `
              <div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--line)">
                <div><strong>${esc(role.name ?? 'Role ' + role.id)}</strong><div class="muted small">Role ID ${esc(role.id)}</div></div>
                <span class="tag-rank">${role.rank === null ? 'Rank unavailable' : 'Rank ' + esc(role.rank)}</span>
              </div>`).join('') : '<div class="empty">Roblox did not return a role list for this member.</div>'}
          </div>
        </div>
        ${!data.rolesListReturned ? '<div class="warn-box" style="margin-top:12px">Open Cloud did not include the full roles array. This view cannot confirm that the member has no additional roles.</div>' : ''}
      `,
      footerHtml: '<button class="btn" data-close-modal>Close</button>',
      onMount: () => {
        $('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
      },
    });
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function kickUser(userId, name) {
  if (!confirm(`Kick ${name || userId} from the group?`)) return;
  try {
    const res = await api(`/api/groups/${state.groupId}/kick`, { method: 'POST', body: { users: [userId] } });
    const result = res.results[0];
    if (result.ok) toast(`Kicked ${name || userId}`, 'success');
    else toast(result.error, 'error');
    renderMembers();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------
async function renderRanking() {
  if (!state.groupId) return needGroup();
  const group = await api(`/api/groups/${state.groupId}`);
  state.roles = (group.roleList ?? []).filter((r) => r.rank > 0);
  const view = $('#view');
  view.innerHTML = `
    <div class="grid grid-2">
      <div class="card">
        <h3>Add or remove a role</h3>
        <p class="muted small">Change one role without replacing other roles. Preview up to 25 users before applying. These are live changes, even if protection dry run is on.</p>
        <div class="field"><label for="role-users">Usernames or user IDs, one per line or comma-separated</label><textarea id="role-users" rows="5" placeholder="Builderman&#10;1234567"></textarea></div>
        <div class="field" style="margin-top:12px"><label for="role-action">Action</label><select id="role-action"><option value="add">Add role</option><option value="remove">Remove role</option></select></div>
        <div class="field" style="margin-top:12px"><label for="role-choice">Role</label><select id="role-choice"><option value="">Choose a role</option>${state.roles.filter((r) => r.rank > 1 && r.rank < 255).map((r) => `<option value="${r.id}">${esc(r.name)} (${r.rank})</option>`).join('')}</select></div>
        <button class="btn btn-primary btn-block" id="role-preview" style="margin-top:14px">Preview role changes</button>
        <div id="role-results" aria-live="polite" style="margin-top:14px"></div>
      </div>
      <div class="card">
        <h3>Bulk rank</h3>
        <div class="danger-box">Warning: setting a rank replaces a member’s other roles. For role removals, use Raid recovery instead.</div>
        <p class="muted small">Paste usernames or user IDs (one per line, or comma separated).</p>
        <div class="field" style="margin-top:12px">
          <textarea id="bulk-users" rows="6" placeholder="Builderman&#10;1234567"></textarea>
        </div>
        <div class="field" style="margin-top:12px">
          <label>Target rank</label>
          <select id="bulk-role">${state.roles.map((r) => `<option value="${r.id}">${esc(r.name)} (${r.rank})</option>`).join('')}</select>
        </div>
        <button class="btn btn-primary btn-block" id="bulk-go" style="margin-top:14px">Rank members</button>
        <div id="bulk-results" style="margin-top:14px"></div>
      </div>
      <div class="card">
        <h3>Rank ladder</h3>
        <p class="muted small">Cached from Roblox · protected ranks are never touched by automation.</p>
        <div style="margin-top:12px;max-height:420px;overflow-y:auto">
          ${state.roles
            .map(
              (r) => `<div class="role-bar">
                <span style="width:34px" class="mono">${r.rank}</span>
                <span style="flex:0 0 150px">${esc(r.name)}</span>
                <span class="fill"><span style="width:${r.member_count ? Math.min(100, Math.round((r.member_count / Math.max(1, state.roles[0]?.member_count || 1)) * 100)) : 0}%"></span></span>
                <span class="muted small">${r.member_count ?? '—'}</span>
              </div>`,
            )
            .join('')}
        </div>
      </div>
    </div>
  `;

  $('#role-preview').addEventListener('click', async (event) => {
    const users = $('#role-users').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const roleId = Number($('#role-choice').value);
    const operation = $('#role-action').value;
    if (!users.length || users.length > 25 || !roleId) return toast('Choose a role and 1–25 users', 'error');
    const groupId = state.groupId;
    event.currentTarget.disabled = true;
    try {
      const preview = await api(`/api/groups/${groupId}/role-operations/preview`, { method: 'POST', body: { users, roleId, operation } });
      const ready = preview.entries.filter((e) => e.ready);
      if (!ready.length) {
        $('#role-results').innerHTML = `<div class="danger-box">No users are ready. ${esc(preview.entries.map((e) => `${e.input}: ${e.reason}`).join(' · '))}</div>`;
        return;
      }
      openModal({
        title: 'Confirm role changes',
        bodyHtml: `<div class="danger-box">This will ${esc(operation)} <strong>${esc(preview.role.name)}</strong> ${operation === 'add' ? 'to' : 'from'} ${ready.length} member(s). This is a live change. Verify all users below.</div>
          <div class="table-wrap"><table><thead><tr><th>User</th><th>Preview</th></tr></thead><tbody>${preview.entries.map((e) => `<tr><td>${esc(e.username ?? e.input ?? e.userId)}${e.userId ? ` · ${esc(e.userId)}` : ''}</td><td>${e.ready ? 'Ready' : `Skipped: ${esc(e.reason)}`}</td></tr>`).join('')}</tbody></table></div>
          <div class="field"><label for="role-confirm">Type APPLY to confirm</label><input id="role-confirm" type="text" autocomplete="off" /></div>`,
        footerHtml: '<button class="btn" data-close-modal>Cancel</button><button class="btn btn-danger" id="role-execute">Apply changes</button>',
        onMount: () => {
          $$('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
          $('#role-execute').addEventListener('click', async (click) => {
            if ($('#role-confirm').value !== 'APPLY') return toast('Type APPLY to confirm', 'error');
            click.currentTarget.disabled = true;
            try {
              const outcome = await api(`/api/groups/${groupId}/role-operations/execute`, { method: 'POST', body: { previewId: preview.previewId, confirmation: 'APPLY' } });
              closeModal();
              $('#role-results').innerHTML = `<div class="table-wrap"><table><thead><tr><th>User</th><th>Result</th></tr></thead><tbody>${outcome.results.map((r) => `<tr><td>${esc(r.username ?? r.userId)} · ${esc(r.userId)}</td><td>${esc(r.status)}: ${esc(r.message)}</td></tr>`).join('')}</tbody></table></div>`;
            } catch (err) { closeModal(); toast(`${err.message} Verify on Roblox before retrying.`, 'error'); }
          });
        },
      });
    } catch (err) { toast(err.message, 'error'); }
    finally { event.currentTarget.disabled = false; }
  });

  $('#bulk-go').addEventListener('click', async () => {
    const raw = $('#bulk-users').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (!raw.length) return toast('Add at least one user', 'error');
    const users = raw.map((v) => (/^\d+$/.test(v) ? { userId: Number(v) } : { username: v }));
    const roleId = Number($('#bulk-role').value);
    try {
      const res = await api(`/api/groups/${state.groupId}/rank`, { method: 'POST', body: { users, roleId } });
      const ok = res.results.filter((r) => r.ok).length;
      toast(`Ranked ${ok}/${res.results.length} to ${res.role.name}`, ok ? 'success' : 'error');
      $('#bulk-results').innerHTML = `
        <div class="table-wrap"><table><tbody>
        ${res.results
          .map(
            (r) => `<tr><td>${esc(r.username ?? r.userId ?? r.username ?? '')}</td><td>${
              r.ok ? `<span class="chip good">${esc(r.role)}</span>` : `<span class="chip bad">${esc(r.error)}</span>`
            }</td></tr>`,
          )
          .join('')}
        </tbody></table></div>`;
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function openRankDialog(users, label) {
  if (!state.roles.length) return toast('Open the Ranking page once to load roles', 'error');
  openModal({
    title: `Rank ${label || 'user'}`,
    bodyHtml: `
      <div class="field">
        <div class="danger-box">Setting a rank replaces the member’s other roles.</div>
        <label>New rank</label>
        <select id="rd-role">${state.roles
          .filter((r) => r.rank > 0)
          .map((r) => `<option value="${r.id}">${esc(r.name)} (${r.rank})</option>`)
          .join('')}</select>
      </div>
    `,
    footerHtml: `<button class="btn" data-close-modal>Cancel</button><button class="btn btn-primary" id="rd-go">Apply</button>`,
    onMount: () => {
      $$('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
      $('#rd-go').addEventListener('click', async () => {
        try {
          const res = await api(`/api/groups/${state.groupId}/rank`, {
            method: 'POST',
            body: { users, roleId: Number($('#rd-role').value) },
          });
          const result = res.results[0];
          if (result.ok) toast(`Ranked to ${res.role.name}`, 'success');
          else toast(result.error, 'error');
          closeModal();
          if (state.page === 'members') renderMembers();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------
async function renderAlerts() {
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';
  const qs = new URLSearchParams({ limit: 100 });
  if (state.groupId) qs.set('groupId', state.groupId);
  const alerts = await api(`/api/alerts?${qs}`);
  const open = alerts.filter((a) => !a.acknowledged);

  view.innerHTML = `
    <div class="row-between" style="margin-bottom:14px">
      <span class="muted small">${open.length} open · ${alerts.length} shown</span>
      <button class="btn btn-sm" id="ack-all">Acknowledge all</button>
    </div>
    <div class="stack" style="gap:8px">
      ${
        alerts.length
          ? alerts
              .map(
                (a) => `<div class="alert-item ${esc(a.severity)} ${a.acknowledged ? 'ack' : ''}">
                  <div class="bar"></div>
                  <div>
                    <h4>${esc(a.title)}</h4>
                    <p>${esc(a.detail ?? '')}</p>
                    <p class="small" style="color:var(--text-faint);margin-top:6px">
                      group ${a.group_id} · ${esc(a.kind)} · ${fmtDateTime(a.created_at)}
                    </p>
                  </div>
                  <div class="when">
                    ${
                      a.acknowledged
                        ? '<span class="chip">ack</span>'
                        : `<button class="btn btn-sm" data-ack="${a.id}">Ack</button>`
                    }
                  </div>
                </div>`,
              )
              .join('')
          : '<div class="card"><div class="empty">No alerts recorded.</div></div>'
      }
    </div>
  `;

  $$('[data-ack]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      await api(`/api/alerts/${btn.dataset.ack}/ack`, { method: 'POST', body: {} }).catch((e) => toast(e.message, 'error'));
      renderAlerts();
    }),
  );
  $('#ack-all').addEventListener('click', async () => {
    await api('/api/alerts/ack-all', { method: 'POST', body: { groupId: state.groupId } }).catch((e) => toast(e.message, 'error'));
    renderAlerts();
  });
}

// ---------------------------------------------------------------------------
// Protection settings
// ---------------------------------------------------------------------------
async function renderProtection() {
  if (!state.groupId) return needGroup();
  const group = await api(`/api/groups/${state.groupId}`);
  const p = group.policy;
  state.policy = p;
  const view = $('#view');

  view.innerHTML = `
    <form id="policy-form" class="stack" style="max-width:820px">
      <div class="card">
        <h3>Response mode</h3>
        <div class="danger-box">Automatic rank reverts can replace and remove a member’s other roles. Use alert mode for multi-role groups.</div>
        <p class="muted small">What the bot does when it detects abuse.</p>
        <div class="row" style="margin-top:12px">
          ${['off', 'alert', 'revert']
            .map(
              (m) => `<label class="switch" style="margin-right:18px">
              <input type="radio" name="mode" value="${m}" ${p.mode === m ? 'checked' : ''} />
              <span class="track"></span>
              <span>${m === 'off' ? 'Off (monitor only)' : m === 'alert' ? 'Alert only' : 'Auto-revert'}</span>
            </label>`,
            )
            .join('')}
        </div>
        <label class="switch" style="margin-top:14px"><input type="checkbox" name="dryRun" ${p.dryRun ? 'checked' : ''} /><span class="track"></span> Dry run (log what would happen, never write)</label>
      </div>

      <div class="card">
        <h3>Detection thresholds</h3>
        <div class="grid grid-2" style="margin-top:12px">
          ${numField('windowMinutes', 'Detection window (minutes)', p.windowMinutes)}
          ${numField('massRankThreshold', 'Mass-rank threshold', p.massRankThreshold)}
          ${numField('massKickThreshold', 'Mass-kick threshold', p.massKickThreshold)}
          ${numField('massJoinThreshold', 'Join-wave threshold', p.massJoinThreshold)}
          ${numField('rankJumpThreshold', 'Rank jump threshold', p.rankJumpThreshold)}
          ${numField('protectedRank', 'Protected rank ceiling (0-255)', p.protectedRank)}
        </div>
        <p class="muted small" style="margin-top:10px">Ranks at or above the ceiling are treated as high-risk and never assigned by automation.</p>
      </div>

      <div class="card">
        <h3>Automation</h3>
        <label class="switch" style="margin-top:8px"><input type="checkbox" name="autoRevertRanks" ${p.autoRevertRanks ? 'checked' : ''} /><span class="track"></span> Auto-revert dangerous rank changes</label>
        <label class="switch" style="margin-top:10px"><input type="checkbox" name="autoRevertKicks" ${p.autoRevertKicks ? 'checked' : ''} /><span class="track"></span> Auto-restore kicked members</label>
        <label class="switch" style="margin-top:10px"><input type="checkbox" name="rejoinKicked" ${p.rejoinKicked ? 'checked' : ''} /><span class="track"></span> Re-accept join requests for kicked members</label>
        <label class="switch" style="margin-top:10px"><input type="checkbox" name="notifyWebhook" ${p.notifyWebhook ? 'checked' : ''} /><span class="track"></span> Send alerts to webhook</label>
      </div>

      <div class="card">
        <h3>Trusted actors &amp; watch list</h3>
        <div class="grid grid-2" style="margin-top:12px">
          <div class="field">
            <label>Trusted user IDs (comma separated)</label>
            <input name="trustedActorIds" type="text" value="${esc((p.trustedActorIds ?? []).join(', '))}" />
            <span class="hint">Their mass actions won't trip alarms (owner is always trusted).</span>
          </div>
          <div class="field">
            <label>Watch list (never modified by automation)</label>
            <input name="watchTargetIds" type="text" value="${esc((p.watchTargetIds ?? []).join(', '))}" />
            <span class="hint">Co-owners, founders, anyone whose rank must never be touched.</span>
          </div>
        </div>
      </div>

      <div class="row">
        <button class="btn btn-primary" type="submit">Save protection settings</button>
        <span id="policy-saved" class="muted small"></span>
      </div>
    </form>
  `;

  $('#policy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const policy = {
      mode: form.querySelector('input[name="mode"]:checked')?.value ?? p.mode,
      dryRun: form.dryRun.checked,
      autoRevertRanks: form.autoRevertRanks.checked,
      autoRevertKicks: form.autoRevertKicks.checked,
      rejoinKicked: form.rejoinKicked.checked,
      notifyWebhook: form.notifyWebhook.checked,
    };
    for (const key of ['windowMinutes', 'massRankThreshold', 'massKickThreshold', 'massJoinThreshold', 'rankJumpThreshold', 'protectedRank']) {
      policy[key] = Number(form[key].value);
    }
    policy.trustedActorIds = form.trustedActorIds.value.split(/[,\s]+/).map(Number).filter(Boolean);
    policy.watchTargetIds = form.watchTargetIds.value.split(/[,\s]+/).map(Number).filter(Boolean);
    try {
      await api(`/api/groups/${state.groupId}`, { method: 'PATCH', body: { policy } });
      toast('Protection settings saved', 'success');
      $('#policy-saved').textContent = `Saved ${new Date().toLocaleTimeString()}`;
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function numField(name, label, value) {
  return `<div class="field"><label>${esc(label)}</label><input name="${name}" type="number" min="0" value="${esc(value)}" /></div>`;
}

// ---------------------------------------------------------------------------
// Join gate
// ---------------------------------------------------------------------------
async function renderJoinGate() {
  if (!state.groupId) return needGroup();
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';
  const data = await api(`/api/groups/${state.groupId}/join-gate`);
  const g = data.config;

  view.innerHTML = `
    ${
      !g.enabled
        ? `<div class="warn-box" style="margin-bottom:16px">
            The join gate is <b>off</b>. It is the only feature here that acts before damage happens —
            it screens new members against rules and removes the ones that fail.
          </div>`
        : g.dryRun
          ? `<div class="warn-box" style="margin-bottom:16px">
              <b>Dry run is on.</b> The gate logs who it <i>would</i> remove without kicking anyone. Turn dry run off once the rules look right.
            </div>`
          : `<div class="danger-box" style="margin-bottom:16px">
              <b>Live.</b> Accounts that fail these rules are kicked from the group immediately.
            </div>`
    }

    <form id="gate-form" class="stack" style="max-width:820px">
      <div class="card">
        <h3>Gate status</h3>
        <label class="switch" style="margin-top:10px">
          <input type="checkbox" name="enabled" ${g.enabled ? 'checked' : ''} /><span class="track"></span>
          Enable the join gate
        </label>
        <label class="switch" style="margin-top:12px">
          <input type="checkbox" name="dryRun" ${g.dryRun ? 'checked' : ''} /><span class="track"></span>
          Dry run (log only, never kick)
        </label>
      </div>

      <div class="card">
        <h3>Rules</h3>
        <p class="muted small">An account is removed if it fails any enabled rule.</p>
        <div class="grid grid-2" style="margin-top:12px">
          <div class="field">
            <label>Minimum account age (days)</label>
            <input name="minAccountAgeDays" type="number" min="0" value="${esc(g.minAccountAgeDays)}" />
            <span class="hint">0 disables this rule. 7–14 is typical for raid-prone groups.</span>
          </div>
          <div class="field">
            <label>Ignore anyone at or above this rank</label>
            <input name="protectedRank" type="number" min="0" max="255" value="${esc(g.protectedRank)}" />
            <span class="hint">Staff who join at a high rank are never gated.</span>
          </div>
          <div class="field">
            <label>Look-back window (minutes)</label>
            <input name="windowMinutes" type="number" min="1" value="${esc(g.windowMinutes)}" />
            <span class="hint">How far back to scan for new joins each pass.</span>
          </div>
        </div>
        <label class="switch" style="margin-top:14px">
          <input type="checkbox" name="requireJoinRequest" ${g.requireJoinRequest ? 'checked' : ''} /><span class="track"></span>
          Require an approved join request
        </label>
        <p class="muted small" style="margin:6px 0 0 48px">
          Removes accounts that joined without an approved request — the usual raid entry path.
          Costs one request per pending application, so it is slower on busy groups.
        </p>
        <label class="switch" style="margin-top:12px">
          <input type="checkbox" name="flagBanned" ${g.flagBanned ? 'checked' : ''} /><span class="track"></span>
          Remove moderated / banned accounts
        </label>
      </div>

      <div class="row">
        <button class="btn btn-primary" type="submit">Save gate settings</button>
        <button class="btn" type="button" id="gate-run">Run a pass now</button>
        <span id="gate-saved" class="muted small"></span>
      </div>
    </form>

    <div class="card" style="margin-top:16px;max-width:820px">
      <div class="row-between">
        <h3>Recent gate activity</h3>
        <span class="muted small">${
          data.lastResult
            ? `last pass ${timeAgo(data.lastResult.at)} · ${data.lastResult.checked} checked, ${data.lastResult.kicked} kicked`
            : 'no passes yet'
        }</span>
      </div>
      <div class="stack" style="margin-top:12px;gap:8px">
        ${
          data.recent.length
            ? data.recent
                .map(
                  (a) => `<div class="alert-item ${esc(a.severity)}">
                    <div class="bar"></div>
                    <div><h4>${esc(a.title)}</h4><p>${esc(a.detail ?? '')}</p></div>
                    <div class="when">${timeAgo(a.created_at)}</div>
                  </div>`,
                )
                .join('')
            : '<div class="empty">Nothing yet. The gate records every decision it makes here.</div>'
        }
      </div>
    </div>
  `;

  $('#gate-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const joinGate = {
      enabled: form.enabled.checked,
      dryRun: form.dryRun.checked,
      requireJoinRequest: form.requireJoinRequest.checked,
      flagBanned: form.flagBanned.checked,
      minAccountAgeDays: Number(form.minAccountAgeDays.value) || 0,
      protectedRank: Number(form.protectedRank.value) || 0,
      windowMinutes: Number(form.windowMinutes.value) || 15,
    };
    try {
      await api(`/api/groups/${state.groupId}`, { method: 'PATCH', body: { policy: { joinGate } } });
      toast('Join gate settings saved', 'success');
      renderJoinGate();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#gate-run').addEventListener('click', async () => {
    try {
      await api(`/api/groups/${state.groupId}/join-gate/run`, { method: 'POST', body: {} });
      toast('Gate pass queued — check back in a few seconds', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
async function renderSettings() {
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';
  const settings = await api('/api/settings');
  const group = state.groupId ? await api(`/api/groups/${state.groupId}`) : null;

  view.innerHTML = `
    <div class="stack" style="max-width:820px">
      ${
        group
          ? `<div class="card">
        <h3>Credentials · ${esc(group.name ?? `Group ${group.id}`)}</h3>
        ${group.connection?.manualActionRequired ? '<div class="warn-box" style="margin-top:12px">Manual authentication required. Roblox rejected the saved credentials or none are configured. Replace the API key or cookie, save, then run Test credentials.</div>' : ''}
        <div class="grid grid-2" style="margin-top:12px">
          <div class="field">
            <label>Open Cloud API key ${group.hasApiKey ? '<span class="chip good">configured</span>' : '<span class="chip warning">missing</span>'}</label>
            <input id="s-key" type="password" placeholder="${group.hasApiKey ? '•••••••• (leave blank to keep)' : 'paste API key'}" />
            <span class="hint">Optional for cookie-based audit reads. Required for additive multi-role recovery; the key must have the relevant Roblox permissions.</span>
          </div>
          <div class="field">
            <label>.ROBLOSECURITY ${group.hasCookie ? '<span class="chip good">configured</span>' : '<span class="chip">optional</span>'}</label>
            <input id="s-cookie" type="password" placeholder="${group.hasCookie ? '•••••••• (leave blank to keep)' : 'cookie for legacy audit/kicks'}" />
          </div>
        </div>
        <div class="grid grid-2" style="margin-top:12px">
          <div class="field">
            <label>Webhook URL</label>
            <input id="s-webhook" type="url" value="${esc(group.webhookUrl ?? '')}" placeholder="https://discord.com/api/webhooks/..." />
          </div>
          <div class="field">
            <label>Monitoring</label>
            <label class="switch" style="margin-top:6px"><input type="checkbox" id="s-enabled" ${group.enabled ? 'checked' : ''} /><span class="track"></span> Enabled</label>
          </div>
        </div>
        <div class="row" style="margin-top:14px">
          <button class="btn btn-primary" id="s-save">Save</button>
          <button class="btn" id="s-test">Test credentials</button>
          ${group.hasApiKey ? '<button class="btn" id="s-remove-key">Remove Open Cloud key</button>' : ''}
          <button class="btn" id="s-testhook">Test webhook</button>
        </div>
        <div id="s-results" style="margin-top:14px"></div>
      </div>`
          : ''
      }

      ${state.user?.role === 'owner' ? `
      <div class="card">
        <h3>Bot API token</h3>
        <p class="muted small">Use this to rank members from a Discord bot or script. Send it as <code>Authorization: Bearer &lt;token&gt;</code>.</p>
        <div class="row" style="margin-top:10px">
          <input id="api-token" type="text" readonly value="${esc(settings.apiToken)}" class="mono" />
          <button class="btn btn-sm" id="copy-token">Copy</button>
          <button class="btn btn-danger btn-sm" id="rotate-token">Rotate token</button>
        </div>
        <pre class="mono small" style="background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto;margin-top:12px">curl -X POST ${location.origin}/api/bot/rank \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"groupId": ${state.groupId ?? 0}, "username": "Builderman", "rank": 5}'</pre>
      </div>      ` : ''}

      <div class="card">
        <h3>Poll interval</h3>
        <div class="row" style="margin-top:10px">
          <input id="poll-seconds" type="number" min="10" value="${settings.pollIntervalSeconds}" style="width:120px" />
          <span class="muted small">seconds between audit-log polls</span>
          <button class="btn btn-sm" id="save-poll">Save</button>
        </div>
      </div>

      <div class="card">
        <h3>Change password</h3>
        ${settings.passwordFromEnvironment ? '<div class="warn-box">ADMIN_PASSWORD is set in the server environment. It overrides dashboard password changes when the bot restarts. Update the environment or .env to change it permanently.</div>' : ''}
        <div class="grid grid-3" style="margin-top:12px">
          <div class="field"><label>Current</label><input id="pw-current" type="password" /></div>
          <div class="field"><label>New</label><input id="pw-new" type="password" /></div>
          <div class="field"><label>Confirm</label><input id="pw-confirm" type="password" /></div>
        </div>
        <button class="btn" id="pw-save" style="margin-top:12px">Update password</button>
      </div>

      ${
        group
          ? `<div class="card">
        <h3>Danger zone</h3>
        <p class="muted small">Removing a group deletes its cached audit log, saved incident history, search settings, members and recovery queue.</p>
        <button class="btn btn-danger" id="s-delete" style="margin-top:10px">Remove group ${group.id}</button>
      </div>`
          : ''
      }
    </div>
  `;

  if (group) {
    $('#s-save').addEventListener('click', async () => {
      const body = {
        webhookUrl: $('#s-webhook').value.trim(),
        enabled: $('#s-enabled').checked,
      };
      if ($('#s-key').value.trim()) body.apiKey = $('#s-key').value.trim();
      if ($('#s-cookie').value.trim()) body.cookie = $('#s-cookie').value.trim();
      try {
        await api(`/api/groups/${state.groupId}`, { method: 'PATCH', body });
        toast('Credentials saved', 'success');
        renderSettings();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    if (group.hasApiKey) $('#s-remove-key').addEventListener('click', async (e) => {
      if (!confirm('Remove the saved Open Cloud key for this group? Protection monitoring will switch to alert-only; join gate settings are unchanged. Cookie-based audit reads can continue if the cookie works, but additive role recovery requires a valid Open Cloud key.')) return;
      e.currentTarget.disabled = true;
      try {
        await api(`/api/groups/${group.id}`, { method: 'PATCH', body: { apiKey: null, policy: { mode: 'alert' } } });
        const listedGroup = state.groups.find((item) => item.id === group.id);
        if (listedGroup) listedGroup.apiKey = null;
        toast('Key removed; protection monitoring is now alert-only', 'success');
        renderSettings();
      } catch (err) { e.currentTarget.disabled = false; toast(err.message, 'error'); }
    });

    $('#s-test').addEventListener('click', async (e) => {
      e.target.disabled = true;
      const host = $('#s-results');
      host.innerHTML = '<div class="loading"><span class="spinner"></span> Testing…</div>';
      try {
        const res = await api(`/api/groups/${state.groupId}/test`, { method: 'POST', body: {} });
        host.innerHTML = `<div class="table-wrap"><table><tbody>${res.results
          .map(
            (r) => `<tr><td>${esc(r.label)}</td><td>${
              r.ok === null ? '<span class="chip">not configured</span>' : r.ok ? '<span class="chip good">ok</span>' : '<span class="chip bad">fail</span>'
            }</td><td class="small muted">${esc(typeof r.detail === 'string' ? r.detail : JSON.stringify(r.detail))}</td></tr>`,
          )
          .join('')}</tbody></table></div>`;
      } catch (err) {
        host.innerHTML = `<div class="danger-box">${esc(err.message)}</div>`;
      } finally {
        e.target.disabled = false;
      }
    });

    $('#s-testhook').addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/test-webhook', {
          method: 'POST',
          body: { groupId: state.groupId, webhookUrl: $('#s-webhook').value.trim() || undefined },
        });
        toast(res.ok ? 'Webhook delivered' : 'Webhook was rejected', res.ok ? 'success' : 'error');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#s-delete').addEventListener('click', async () => {
      if (!confirm(`Remove group ${state.groupId} and all cached data?`)) return;
      await api(`/api/groups/${state.groupId}`, { method: 'DELETE' });
      toast('Group removed', 'success');
      state.groupId = null;
      await loadGroups();
      location.hash = '#/overview';
      route();
    });
  }

  if ($('#copy-token')) $('#copy-token').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('#api-token').value);
    toast('Token copied', 'success');
  });

  if ($('#rotate-token')) $('#rotate-token').addEventListener('click', async () => {
    if (!confirm('Rotate the bot API token? Existing bots and scripts will stop working until updated.')) return;
    try {
      const result = await api('/api/settings/token/rotate', { method: 'POST', body: {} });
      $('#api-token').value = result.apiToken;
      toast('Token rotated. Update your bots and scripts.', 'success');
    } catch (err) { toast(err.message, 'error'); }
  });

  $('#save-poll').addEventListener('click', async () => {
    try {
      await api('/api/settings/poll-interval', { method: 'POST', body: { seconds: Number($('#poll-seconds').value) } });
      toast('Poll interval updated', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#pw-save').addEventListener('click', async () => {
    if ($('#pw-new').value !== $('#pw-confirm').value) return toast('Passwords do not match', 'error');
    try {
      await api('/api/password', {
        method: 'POST',
        body: { currentPassword: $('#pw-current').value, newPassword: $('#pw-new').value },
      });
      toast('Password updated — please sign in again', 'success');
      setTimeout(() => location.reload(), 1200);
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Approval queue
// ---------------------------------------------------------------------------
async function renderApprovals() {
  if (!state.groupId) return needGroup();
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading approvals…</div>';
  const data = await api('/api/approvals?groupId=' + state.groupId + '&limit=100');
  const canRequest = ['owner', 'administrator', 'moderator'].includes(state.user?.role);
  const canApprove = ['owner', 'administrator'].includes(state.user?.role);
  const approvals = data.approvals ?? [];
  const statusChip = (status) => ['completed','approved'].includes(status) ? 'good' : ['failed','rejected','stale','expired','unknown'].includes(status) ? 'bad' : status === 'pending' ? 'warning' : '';
  view.innerHTML = `
    ${canRequest ? `
      <div class="card" style="margin-bottom:16px">
        <h3>Submit an operation for approval</h3>
        <p class="muted small">Bulk role changes and kicks require a second administrator. The exact target list is reviewed again before execution.</p><p class="warn-box small">Set-rank can replace a member’s other roles. Use Add or Remove a role whenever you need to preserve multi-role memberships.</p>
        <form id="approval-create" style="margin-top:12px">
          <div class="grid grid-2">
            <div class="field"><label>Operation</label><select name="operation"><option value="add">Add a role to members</option><option value="remove">Remove a role from members</option><option value="rank">Set a member's rank (may replace other roles)</option><option value="kick">Kick members</option></select></div>
            <div class="field"><label>Role ID <span class="muted">(for add/remove/set-rank)</span></label><input name="roleId" type="number" min="1" placeholder="Roblox group role ID" /></div>
          </div>
          <div class="field"><label>Members</label><textarea name="users" rows="4" placeholder="Enter Roblox user IDs or usernames, one per line or comma-separated" required></textarea></div>
          <div class="row"><button class="btn btn-primary" type="submit">Submit for approval</button><span class="muted small">Up to 25 add/remove operations, 100 set-rank operations, or 50 kicks per request.</span></div>
        </form>
      </div>
    ` : ''}
    <div class="card">
      <div class="row-between"><h3>Operation requests</h3><span class="muted small">${approvals.length} shown</span></div>
      <div class="stack" style="margin-top:12px;gap:12px">
        ${approvals.length ? approvals.map((approval) => {
          const users = approval.payload?.users ?? [];
          const targets = approval.preview?.entries ?? [];
          const notes = targets.filter((entry) => !entry.ready);
          return `
            <div class="card" style="padding:14px">
              <div class="row-between" style="gap:12px;flex-wrap:wrap">
                <div><strong>Request #${approval.id} · ${esc(approval.operation.toUpperCase())}</strong><div class="muted small">${esc(approval.group_name ?? 'Group ' + approval.group_id)} · Requested by ${esc(approval.requester_username)}</div></div>
                <span class="chip ${statusChip(approval.status)}">${esc(approval.status.replaceAll('_',' '))}</span>
              </div>
              <div class="muted small" style="margin-top:8px">${users.length} target(s) · ${approval.operation === 'kick' ? 'Member removal' : 'Role ID ' + esc(approval.payload?.roleId)} · Expires ${timeAgo(approval.expires_at)}</div>
              <div class="small" style="margin-top:8px">Targets: ${targets.filter((entry) => entry.ready).map((entry) => esc(entry.username ?? entry.userId)).join(', ') || users.map(esc).join(', ')}</div>
              ${approval.preview?.warning ? '<div class="warn-box small" style="margin-top:8px">' + esc(approval.preview.warning) + '</div>' : ''}
              ${notes.length ? '<div class="warn-box small" style="margin-top:8px">Some submitted entries were skipped during the original preview.</div>' : ''}
              ${approval.approver_username ? '<div class="muted small" style="margin-top:6px">Reviewed by ' + esc(approval.approver_username) + (approval.decision_note ? ' · ' + esc(approval.decision_note) : '') + '</div>' : ''}
              ${approval.result?.results ? '<div class="muted small" style="margin-top:6px">Results: ' + approval.result.results.map((result) => esc(result.username ?? result.userId) + ' ' + esc(result.status ?? (result.ok ? 'success' : 'failed'))).join(' · ') + '</div>' : ''}
              ${approval.status === 'pending' ? `
                <div class="row" style="margin-top:10px">
                  ${canApprove && approval.requester_id !== state.user?.id ? '<button class="btn btn-primary btn-sm approval-approve" data-id="' + approval.id + '">Approve and execute</button><button class="btn btn-sm approval-reject" data-id="' + approval.id + '">Reject</button>' : ''}
                  ${approval.requester_id === state.user?.id ? '<button class="btn btn-sm approval-cancel" data-id="' + approval.id + '">Cancel request</button>' : ''}
                </div>
              ` : ''}
            </div>`;
        }).join('') : '<div class="empty">No operation requests for this group.</div>'}
      </div>
    </div>
    <div class="warn-box" style="margin-top:12px">Approval does not guarantee success. Roblox permissions, group membership, watchlists, credentials, and role details are checked again. Unknown outcomes must be verified on Roblox before retrying.</div>
  `;

  const form = $('#approval-create');
  if (form) form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form).entries());
    const users = String(values.users).split(/[\n,]+/).map((value) => value.trim()).filter(Boolean);
    const payload = { operation: values.operation, users };
    if (values.operation !== 'kick') payload.roleId = Number(values.roleId);
    try {
      await api('/api/groups/' + state.groupId + '/approvals', { method: 'POST', body: payload });
      toast('Approval request submitted', 'success');
      await renderApprovals();
    } catch (err) { toast(err.message, 'error'); }
  });

  $('.approval-approve').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Approve this request and execute the reviewed operation on Roblox?')) return;
    const note = prompt('Optional approval note:') ?? '';
    try {
      const result = await api('/api/approvals/' + button.dataset.id + '/approve', { method: 'POST', body: { note } });
      toast('Approval processed: ' + result.approval.status, result.approval.status === 'completed' ? 'success' : 'error', 6000);
      await renderApprovals();
    } catch (err) { toast(err.message, 'error'); await renderApprovals(); }
  }));

  $('.approval-reject').forEach((button) => button.addEventListener('click', async () => {
    const note = prompt('Reason for rejecting this request:') ?? '';
    if (!confirm('Reject this operation request?')) return;
    try {
      await api('/api/approvals/' + button.dataset.id + '/reject', { method: 'POST', body: { note } });
      toast('Request rejected', 'success');
      await renderApprovals();
    } catch (err) { toast(err.message, 'error'); }
  }));

  $('.approval-cancel').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Cancel this pending request?')) return;
    try {
      await api('/api/approvals/' + button.dataset.id + '/cancel', { method: 'POST', body: {} });
      toast('Request cancelled', 'success');
      await renderApprovals();
    } catch (err) { toast(err.message, 'error'); }
  }));
}

// ---------------------------------------------------------------------------
// Group snapshots
// ---------------------------------------------------------------------------
async function renderSnapshots() {
  if (!state.groupId) return needGroup();
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading group snapshots…</div>';
  const data = await api('/api/groups/' + state.groupId + '/snapshots?limit=100');
  const snapshots = data.snapshots ?? [];
  const canCapture = ['owner', 'administrator'].includes(state.user?.role);
  const selectedFrom = snapshots[1]?.id ?? '';
  const selectedTo = snapshots[0]?.id ?? '';
  view.innerHTML = `
    <div class="row-between" style="gap:12px;flex-wrap:wrap;margin-bottom:14px">
      <p class="muted small">A snapshot is created after a group member sync. Partial syncs are labelled incomplete and should not be treated as a full membership record.</p>
      ${canCapture ? '<button class="btn btn-primary" id="snapshot-capture">↻ Sync and capture</button>' : ''}
    </div>
    <div class="card">
      <div class="row-between"><h3>Snapshot history</h3><span class="muted small">${snapshots.length} saved</span></div>
      <div class="table-wrap" style="margin-top:12px">
        <table>
          <thead><tr><th>Snapshot</th><th>Captured</th><th>Members</th><th>Roles</th><th>Status</th><th>Source</th></tr></thead>
          <tbody>
            ${snapshots.length ? snapshots.map((snapshot) => `
              <tr>
                <td><strong>#${snapshot.id}</strong><div class="muted small">${esc(snapshot.note ?? '')}</div></td>
                <td class="small">${esc(fmtDateTime(snapshot.created_at))}</td>
                <td>${esc(snapshot.member_count)}</td>
                <td>${esc(snapshot.role_count)}</td>
                <td><span class="chip ${snapshot.complete ? 'good' : 'warning'}">${snapshot.complete ? 'Complete member list' : 'Partial member list'}</span></td>
                <td class="small muted">${esc(snapshot.source)}</td>
              </tr>`).join('') : '<tr><td colspan="6"><div class="empty">No snapshots yet. Run a group sync to capture the first snapshot.</div></td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <h3>Compare snapshots</h3>
      <p class="muted small">Compare members added or removed and changes to the highest visible role assignment.</p>
      ${snapshots.length >= 2 ? `
        <div class="grid grid-2" style="margin-top:12px">
          <div class="field"><label>Older snapshot</label><select id="snapshot-from">${snapshots.map((snapshot) => '<option value="' + snapshot.id + '" ' + (snapshot.id === selectedFrom ? 'selected' : '') + '>#' + snapshot.id + ' · ' + esc(fmtDateTime(snapshot.created_at)) + '</option>').join('')}</select></div>
          <div class="field"><label>Newer snapshot</label><select id="snapshot-to">${snapshots.map((snapshot) => '<option value="' + snapshot.id + '" ' + (snapshot.id === selectedTo ? 'selected' : '') + '>#' + snapshot.id + ' · ' + esc(fmtDateTime(snapshot.created_at)) + '</option>').join('')}</select></div>
        </div>
        <button class="btn btn-primary" id="snapshot-compare" style="margin-top:12px">Compare selected snapshots</button>
        <div id="snapshot-diff" style="margin-top:14px"></div>
      ` : '<div class="empty" style="margin-top:12px">At least two snapshots are needed to compare group changes.</div>'}
    </div>
    <div class="warn-box" style="margin-top:14px">Role coverage is the highest role exposed by the member-list endpoint. Roblox multi-role memberships may contain additional roles that this snapshot does not enumerate. Do not use these snapshots as a complete multi-role restore source.</div>
  `;

  if ($('#snapshot-capture')) $('#snapshot-capture').addEventListener('click', async () => {
    if (!confirm('Sync the selected group and capture a new membership snapshot? This performs read-only Roblox API requests.')) return;
    const button = $('#snapshot-capture');
    button.disabled = true;
    button.textContent = 'Syncing…';
    try {
      const result = await api('/api/groups/' + state.groupId + '/sync?pages=100', { method: 'POST', body: {} });
      toast(result.snapshotComplete ? 'Complete member snapshot captured' : 'Partial snapshot captured. More pages remain.', result.snapshotComplete ? 'success' : 'info', 6000);
      await renderSnapshots();
    } catch (err) {
      toast(err.message, 'error', 6000);
      button.disabled = false;
      button.textContent = '↻ Sync and capture';
    }
  });

  if ($('#snapshot-compare')) $('#snapshot-compare').addEventListener('click', async () => {
    const from = $('#snapshot-from').value;
    const to = $('#snapshot-to').value;
    if (from === to) return toast('Choose two different snapshots', 'error');
    const result = await api('/api/groups/' + state.groupId + '/snapshots/compare?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
    const incomplete = !result.from.complete || !result.to.complete;
    $('#snapshot-diff').innerHTML = `
      ${incomplete ? '<div class="warn-box small">At least one snapshot is partial. The comparison covers only members captured in those sync pages.</div>' : ''}
      <div class="grid grid-4" style="margin-top:10px">
        ${statCard('Added', result.totals.added, 'members')}
        ${statCard('Removed', result.totals.removed, 'members')}
        ${statCard('Role changes', result.totals.changed, 'highest visible role')}
        ${statCard('Unchanged', result.totals.unchanged, 'members')}
      </div>
      <div class="stack" style="margin-top:12px;gap:12px">
        ${result.added.length ? '<div><h4>Added members</h4><div class="small">' + result.added.map((member) => esc(member.username ?? member.userId) + ' · ' + esc(member.userId)).join('<br>') + '</div></div>' : ''}
        ${result.removed.length ? '<div><h4>Removed members</h4><div class="small">' + result.removed.map((member) => esc(member.username ?? member.userId) + ' · ' + esc(member.userId)).join('<br>') + '</div></div>' : ''}
        ${result.changed.length ? '<div><h4>Visible role changes</h4><div class="stack small">' + result.changed.map((item) => '<div>' + esc(item.username ?? item.userId) + ' · ' + esc(item.userId) + '<div class="muted">' + esc(item.before.roleName ?? item.before.roleId ?? 'Unknown') + ' → ' + esc(item.after.roleName ?? item.after.roleId ?? 'Unknown') + '</div></div>').join('') + '</div></div>' : ''}
        ${!result.totals.added && !result.totals.removed && !result.totals.changed ? '<div class="empty">No membership or visible-role differences were found.</div>' : ''}
      </div>
    `;
  });
}

// ---------------------------------------------------------------------------
// Staff activity
// ---------------------------------------------------------------------------
async function renderStaffActivity() {
  if (!state.groupId) return needGroup();
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading staff activity…</div>';
  const days = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('days')) || 30;
  const data = await api('/api/groups/' + state.groupId + '/staff-activity?days=' + days);
  view.innerHTML = `
    <div class="row-between" style="margin-bottom:14px;flex-wrap:wrap">
      <p class="muted small">Activity is calculated from recorded Roblox audit entries. High activity alone is not evidence of abuse.</p>
      <select id="staff-days"><option value="7" ${days===7?'selected':''}>Last 7 days</option><option value="30" ${days===30?'selected':''}>Last 30 days</option><option value="90" ${days===90?'selected':''}>Last 90 days</option><option value="365" ${days===365?'selected':''}>Last year</option></select>
    </div>
    <div class="grid grid-4">
      ${statCard('Staff accounts', data.staff.length, 'with recorded activity')}
      ${statCard('Total actions', data.totals.actions, 'recorded in window')}
      ${statCard('Rank changes', data.totals.rankChanges, 'promotions and demotions')}
      ${statCard('Flagged actions', data.totals.flagged, 'matched a protection finding', data.totals.flagged ? 'bad' : '')}
    </div>
    <div class="card" style="margin-top:16px">
      <h3>Staff activity</h3>
      <div class="table-wrap" style="margin-top:12px">
        <table><thead><tr><th>Actor</th><th>Total actions</th><th>Rank changes</th><th>Removals</th><th>Flagged</th><th>Reverted</th><th>Last action</th><th></th></tr></thead>
        <tbody>${data.staff.length ? data.staff.map((row) => `
          <tr>
            <td><strong>${esc(row.actor_name ?? 'Unknown actor')}</strong><div class="muted small">User ID ${esc(row.actor_id)}</div></td>
            <td>${esc(row.total_actions)}</td><td>${esc(row.rank_changes)}</td><td>${esc(row.removals)}</td>
            <td><span class="chip ${row.flagged_actions ? 'warning' : ''}">${esc(row.flagged_actions)}</span></td>
            <td>${esc(row.reverted_actions)}</td><td class="small muted">${timeAgo(row.last_action_at)}</td>
            <td><button class="btn btn-sm staff-audit" data-id="${row.actor_id}">View audit</button></td>
          </tr>`).join('') : '<tr><td colspan="8"><div class="empty">No staff actions found in this period.</div></td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;
  $('#staff-days').addEventListener('change', (event) => { location.hash = '#/staff?days=' + event.target.value; });
  $('.staff-audit').forEach((button) => button.addEventListener('click', () => {
    location.hash = '#/audit?actorId=' + button.dataset.id;
  }));
}

// ---------------------------------------------------------------------------
// Incident Center
// ---------------------------------------------------------------------------
async function renderIncidents() {
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading incidents…</div>';
  const params = new URLSearchParams();
  if (state.groupId) params.set('groupId', state.groupId);
  const [data, statusFilter, severityFilter] = await Promise.all([
    api('/api/incidents' + (params.toString() ? '?' + params.toString() : '')),
    Promise.resolve(''),
    Promise.resolve(''),
  ]);
  const incidents = data.incidents ?? [];
  view.innerHTML = `
    <div class="row-between" style="margin-bottom:14px;gap:12px;flex-wrap:wrap">
      <div class="muted small">${data.total} incident(s) recorded for the selected scope.</div>
      <div class="row">
        <select id="incident-status-filter">
          <option value="">All statuses</option><option value="open">Open</option><option value="investigating">Investigating</option><option value="contained">Contained</option><option value="resolved">Resolved</option><option value="false_positive">False positive</option>
        </select>
        <select id="incident-severity-filter">
          <option value="">All severity</option><option value="critical">Critical</option><option value="warning">Warning</option><option value="info">Info</option>
        </select>
      </div>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Incident</th><th>Group</th><th>Severity</th><th>Status</th><th>Last activity</th><th></th></tr></thead>
          <tbody id="incident-table-body">
            ${incidents.length ? incidents.map((incident) => `
              <tr>
                <td><strong>#${incident.id} · ${esc(incident.title)}</strong><div class="muted small">${incident.actor_id ? 'Actor ' + esc(incident.actor_id) : 'Group activity'}${incident.target_id ? ' · Target ' + esc(incident.target_id) : ''}</div></td>
                <td>${esc(incident.group_name ?? 'Group ' + incident.group_id)}</td>
                <td><span class="chip ${incident.severity === 'critical' ? 'bad' : incident.severity === 'warning' ? 'warning' : ''}">${esc(incident.severity)}</span></td>
                <td><span class="chip ${['resolved','false_positive'].includes(incident.status) ? 'good' : ''}">${esc(incident.status.replaceAll('_',' '))}</span></td>
                <td class="small muted">${timeAgo(incident.last_seen)}</td>
                <td><button class="btn btn-sm incident-open" data-id="${incident.id}">Review</button></td>
              </tr>`).join('') : '<tr><td colspan="6"><div class="empty">No incidents yet. New detections will be grouped here automatically.</div></td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const applyFilters = () => {
    const status = $('#incident-status-filter').value;
    const severity = $('#incident-severity-filter').value;
    $('#incident-table-body tr').forEach((row) => {
      const text = row.textContent.toLowerCase();
      const statusOk = !status || text.includes(status.replaceAll('_', ' '));
      const severityOk = !severity || text.includes(severity);
      row.classList.toggle('hidden', !statusOk || !severityOk);
    });
  };
  $('#incident-status-filter').addEventListener('change', applyFilters);
  $('#incident-severity-filter').addEventListener('change', applyFilters);
  $('.incident-open').forEach((button) => button.addEventListener('click', () => openIncidentDetail(Number(button.dataset.id))));
}

async function openIncidentDetail(id) {
  try {
    const data = await api('/api/incidents/' + id);
    const incident = data.incident;
    const canManage = ['owner', 'administrator'].includes(state.user?.role);
    openModal({
      title: 'Incident #' + incident.id,
      bodyHtml: `
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <span class="chip ${incident.severity === 'critical' ? 'bad' : incident.severity === 'warning' ? 'warning' : ''}">${esc(incident.severity)}</span>
          <span class="chip">${esc(incident.status.replaceAll('_',' '))}</span>
        </div>
        <h3 style="margin-top:12px">${esc(incident.title)}</h3>
        <p class="muted small">${esc(incident.group_name ?? 'Group ' + incident.group_id)} · First seen ${esc(fmtDateTime(incident.first_seen))} · Last seen ${esc(fmtDateTime(incident.last_seen))}</p>
        <div class="card" style="margin-top:12px">
          <div class="small">${esc(incident.detail ?? 'No additional detail.')}</div>
          <div class="muted small" style="margin-top:8px">${incident.actor_id ? 'Actor ID: ' + esc(incident.actor_id) : ''}${incident.target_id ? ' · Target ID: ' + esc(incident.target_id) : ''}</div>
          ${incident.assigned_username ? '<div class="muted small" style="margin-top:6px">Assigned to ' + esc(incident.assigned_username) + '</div>' : ''}
        </div>
        ${canManage ? `
          <div class="field" style="margin-top:12px">
            <label>Incident status</label>
            <select id="incident-detail-status">
              <option value="open" ${incident.status === 'open' ? 'selected' : ''}>Open</option>
              <option value="investigating" ${incident.status === 'investigating' ? 'selected' : ''}>Investigating</option>
              <option value="contained" ${incident.status === 'contained' ? 'selected' : ''}>Contained</option>
              <option value="resolved" ${incident.status === 'resolved' ? 'selected' : ''}>Resolved</option>
              <option value="false_positive" ${incident.status === 'false_positive' ? 'selected' : ''}>False positive</option>
            </select>
          </div>
          <div class="field"><label>Resolution summary</label><textarea id="incident-resolution" rows="3" maxlength="2000" placeholder="Record how the incident was handled…">${esc(incident.resolution ?? '')}</textarea></div>
        ` : (incident.resolution ? '<div class="card" style="margin-top:12px"><strong>Resolution</strong><p class="small">' + esc(incident.resolution) + '</p></div>' : '')}
        <div style="margin-top:16px"><h4>Timeline</h4>
          <div class="stack" style="margin-top:8px;gap:8px">
            ${data.events.map((event) => `
              <div style="border-left:2px solid var(--line);padding:4px 0 6px 12px">
                <div class="row-between"><strong class="small">${esc(event.event_type.replaceAll('_',' '))}</strong><span class="muted small">${timeAgo(event.created_at)}</span></div>
                <p class="small muted" style="margin:4px 0 0">${esc(event.detail ?? '')}</p>
                ${event.action_id ? '<span class="muted small">Audit action #' + esc(event.action_id) + '</span>' : ''}
              </div>`).join('')}
          </div>
        </div>
        ${canManage ? `
          <div class="field" style="margin-top:16px"><label>Add responder note</label><textarea id="incident-note" rows="3" maxlength="2000" placeholder="Document an investigation step or finding…"></textarea></div>
        ` : ''}
      `,
      footerHtml: `
        <button class="btn" data-close-modal>Close</button>
        ${canManage ? '<button class="btn" id="incident-save">Save incident</button><button class="btn btn-primary" id="incident-add-note">Add note</button>' : ''}
      `,
      onMount: () => {
        $('[data-close-modal]', $('#modal-root')).forEach((el) => el.addEventListener('click', closeModal));
        if (!canManage) return;
        $('#incident-save').addEventListener('click', async () => {
          try {
            await api('/api/incidents/' + id, { method: 'PATCH', body: { status: $('#incident-detail-status').value, resolution: $('#incident-resolution').value } });
            toast('Incident updated', 'success');
            closeModal();
            renderIncidents();
          } catch (err) { toast(err.message, 'error'); }
        });
        $('#incident-add-note').addEventListener('click', async () => {
          try {
            await api('/api/incidents/' + id + '/notes', { method: 'POST', body: { note: $('#incident-note').value } });
            toast('Responder note added', 'success');
            closeModal();
            openIncidentDetail(id);
          } catch (err) { toast(err.message, 'error'); }
        });
      },
    });
  } catch (err) { toast(err.message, 'error'); }
}

// ---------------------------------------------------------------------------
// Scoped API tokens
// ---------------------------------------------------------------------------
async function renderApiTokens() {
  const view = $('#view');
  if (state.user?.role !== 'owner') {
    view.innerHTML = '<div class="danger-box">Only the Owner account can create or revoke API tokens.</div>';
    return;
  }
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading API tokens…</div>';
  const [tokenData, groups] = await Promise.all([
    api('/api/admin/api-tokens'),
    api('/api/groups'),
  ]);
  view.innerHTML = `
    <div class="card">
      <h3>Create scoped token</h3>
      <p class="muted small">Create a separate token for each integration. Secrets are shown once and only their hashes are saved.</p>
      <form id="api-token-create" style="margin-top:12px">
        <div class="grid grid-2">
          <div class="field"><label>Token name</label><input name="name" required minlength="2" maxlength="48" placeholder="Discord security bot" /></div>
          <div class="field"><label>Expiration</label><select name="expiresInDays"><option value="30">30 days</option><option value="90" selected>90 days</option><option value="180">180 days</option><option value="365">365 days</option><option value="0">Never expires</option></select></div>
        </div>
        <div class="field"><label>Allowed groups</label>
          <select id="api-token-groups" multiple size="5" required>
            ${groups.map((group) => '<option value="' + group.id + '">' + esc(group.name ?? 'Group ' + group.id) + ' · ' + group.id + '</option>').join('')}
          </select>
          <span class="hint">Hold Ctrl or Command to select more than one group.</span>
        </div>
        <div class="field"><label>Permissions</label>
          <div class="row" style="gap:18px;flex-wrap:wrap">
            <label class="row"><input type="checkbox" id="api-token-read" checked /> Read audit, roles, and group list</label>
            <label class="row"><input type="checkbox" id="api-token-write" /> Preview and execute role operations</label>
          </div>
        </div>
        <button class="btn btn-primary" type="submit">Create API token</button>
      </form>
      <div id="api-token-once" style="margin-top:12px"></div>
    </div>

    <div class="card" style="margin-top:16px">
      <h3>Existing tokens</h3>
      <div class="table-wrap" style="margin-top:12px">
        <table><thead><tr><th>Token</th><th>Groups</th><th>Scopes</th><th>Expires</th><th>Last used</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${tokenData.tokens.length ? tokenData.tokens.map((token) => `
            <tr>
              <td><strong>${esc(token.name)}</strong><div class="muted small">rbx_••••••${esc(token.token_hint)} · #${token.id}</div></td>
              <td class="small">${token.groupIds.map((id) => esc(groups.find((group) => group.id === id)?.name ?? id)).join(', ')}</td>
              <td class="small">${esc(token.scopes.join(', '))}</td>
              <td class="small">${token.expires_at ? esc(fmtDateTime(token.expires_at)) : 'Never'}</td>
              <td class="small">${token.last_used_at ? esc(timeAgo(token.last_used_at)) : 'Never'}</td>
              <td><span class="chip ${token.revoked_at ? 'bad' : 'good'}">${token.revoked_at ? 'Revoked' : 'Active'}</span></td>
              <td>${token.revoked_at ? '' : '<button class="btn btn-sm btn-danger api-token-revoke" data-id="' + token.id + '">Revoke</button>'}</td>
            </tr>`).join('') : '<tr><td colspan="7"><div class="empty">No scoped API tokens have been created.</div></td></tr>'}
        </tbody></table>
      </div>
    </div>
    <div class="warn-box" style="margin-top:14px">The legacy shared Bot API token remains available for existing integrations. Scoped tokens restrict both groups and read/write permissions. Migrate integrations to scoped tokens and rotate the legacy token when you are ready to retire it.</div>
  `;

  $('#api-token-create').addEventListener('submit', async (event) => {
    event.preventDefault();
    const groupIds = $('#api-token-groups option').filter((option) => option.selected).map((option) => Number(option.value));
    const scopes = [];
    if ($('#api-token-read').checked) scopes.push('read');
    if ($('#api-token-write').checked) scopes.push('write');
    if (!groupIds.length) return toast('Select at least one group', 'error');
    if (!scopes.length) return toast('Select at least one permission scope', 'error');
    const form = event.currentTarget;
    const payload = {
      name: new FormData(form).get('name'),
      expiresInDays: Number(new FormData(form).get('expiresInDays')),
      groupIds,
      scopes,
    };
    try {
      const result = await api('/api/admin/api-tokens', { method: 'POST', body: payload });
      $('#api-token-once').innerHTML = `
        <div class="card">
          <strong>Copy this token now. It will not be shown again.</strong>
          <div class="row" style="margin-top:8px;gap:8px">
            <input id="api-token-secret" type="password" value="${esc(result.token)}" readonly />
            <button class="btn btn-sm" id="api-token-reveal">Show</button>
            <button class="btn btn-sm btn-primary" id="api-token-copy">Copy</button>
          </div>
        </div>
      `;
      $('#api-token-reveal').addEventListener('click', () => {
        const input = $('#api-token-secret');
        input.type = input.type === 'password' ? 'text' : 'password';
      });
      $('#api-token-copy').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(result.token);
          toast('Token copied', 'success');
        } catch { toast('Clipboard access was unavailable. Reveal and copy the token manually.', 'error'); }
      });
      toast('Scoped API token created', 'success');
      await renderApiTokensListOnly();
    } catch (err) { toast(err.message, 'error'); }
  });

  $('.api-token-revoke').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Revoke this token immediately? Integrations using it will stop authenticating.')) return;
    try {
      await api('/api/admin/api-tokens/' + button.dataset.id + '/revoke', { method: 'POST', body: {} });
      toast('API token revoked', 'success');
      await renderApiTokens();
    } catch (err) { toast(err.message, 'error'); }
  }));
}

async function renderApiTokensListOnly() {
  const current = await api('/api/admin/api-tokens');
  const groups = await api('/api/groups');
  const body = $('tbody');
  // Keep the one-time secret visible while refreshing only the table rows.
  if (!body) return;
  body.innerHTML = current.tokens.map((token) => `
    <tr>
      <td><strong>${esc(token.name)}</strong><div class="muted small">rbx_••••••${esc(token.token_hint)} · #${token.id}</div></td>
      <td class="small">${token.groupIds.map((id) => esc(groups.find((group) => group.id === id)?.name ?? id)).join(', ')}</td>
      <td class="small">${esc(token.scopes.join(', '))}</td>
      <td class="small">${token.expires_at ? esc(fmtDateTime(token.expires_at)) : 'Never'}</td>
      <td class="small">${token.last_used_at ? esc(timeAgo(token.last_used_at)) : 'Never'}</td>
      <td><span class="chip ${token.revoked_at ? 'bad' : 'good'}">${token.revoked_at ? 'Revoked' : 'Active'}</span></td>
      <td>${token.revoked_at ? '' : '<button class="btn btn-sm btn-danger api-token-revoke" data-id="' + token.id + '">Revoke</button>'}</td>
    </tr>`).join('');
  $('.api-token-revoke').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Revoke this token immediately? Integrations using it will stop authenticating.')) return;
    try {
      await api('/api/admin/api-tokens/' + button.dataset.id + '/revoke', { method: 'POST', body: {} });
      toast('API token revoked', 'success');
      await renderApiTokens();
    } catch (err) { toast(err.message, 'error'); }
  }));
}

// ---------------------------------------------------------------------------
// Database backups
// ---------------------------------------------------------------------------
async function renderBackups() {
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading backups…</div>';
  const data = await api('/api/backups');
  const formatBytes = (value) => value < 1024 ? value + ' B'
    : value < 1024 * 1024 ? (value / 1024).toFixed(1) + ' KB'
    : (value / (1024 * 1024)).toFixed(1) + ' MB';
  view.innerHTML = `
    <div class="card">
      <div class="row-between" style="gap:12px;flex-wrap:wrap">
        <div><h3>Database backups</h3><p class="muted small">Creates a consistent SQLite snapshot and verifies it with a quick integrity check.</p><p class="muted small">Scheduled: ${data.schedule?.enabled ? `Every ${data.schedule.intervalHours} hour(s), keeping ${data.schedule.retention} backups.` : "Disabled"}</p></div>
        <button class="btn btn-primary" id="backup-create">Create backup now</button>
      </div>
      <div class="grid grid-2" style="margin-top:14px">
        <div class="field"><label>Retention</label><select id="backup-retention"><option value="5">Keep latest 5</option><option value="10" selected>Keep latest 10</option><option value="25">Keep latest 25</option><option value="50">Keep latest 50</option></select></div>
        <div class="field"><label>Backup location</label><input value="data/backups/" readonly /></div>
      </div>
    </div>
    <div class="card" style="margin-top:16px">
      <h3>Saved backups</h3>
      <div class="table-wrap" style="margin-top:12px">
        <table><thead><tr><th>Backup</th><th>Created</th><th>Size</th></tr></thead>
        <tbody>${data.backups.length ? data.backups.map((backup) => `
          <tr><td><strong>${esc(backup.name)}</strong></td><td class="small">${esc(fmtDateTime(backup.createdAt))}</td><td>${formatBytes(backup.sizeBytes)}</td></tr>
        `).join('') : '<tr><td colspan="3"><div class="empty">No backups have been created yet.</div></td></tr>'}</tbody></table>
      </div>
    </div>
    <div class="warn-box" style="margin-top:14px">Backups contain group settings, audit history, and any saved credentials. When credential encryption is not configured, those credentials remain plaintext in the backup. Store backups and the encryption key securely. Restore is not available from this screen.</div>
  `;
  $('#backup-create').addEventListener('click', async () => {
    if (!confirm('Create a verified backup of the current database?')) return;
    const button = $('#backup-create');
    button.disabled = true;
    button.textContent = 'Creating…';
    try {
      const result = await api('/api/backups', { method: 'POST', body: { retention: Number($('#backup-retention').value) } });
      toast('Backup created and verified', 'success');
      await renderBackups();
    } catch (err) {
      toast(err.message, 'error', 6000);
      button.disabled = false;
      button.textContent = 'Create backup now';
    }
  });
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------
async function renderDiagnostics() {
  const view = $('#view');
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Running diagnostics…</div>';
  const data = await api('/api/diagnostics');
  const formatBytes = (value) => {
    if (value === null || value === undefined) return 'Unavailable';
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
    return (value / (1024 * 1024)).toFixed(1) + ' MB';
  };
  const statusLabel = (value) => ({
    healthy: 'Healthy', error: 'Error', stale: 'Stale', waiting: 'Waiting', disabled: 'Disabled',
  }[value] ?? value);
  const chipClass = (value) => ({
    healthy: 'good', error: 'bad', stale: 'warning', waiting: 'warning',
    ok: 'good', warning: 'warning',
  }[value] ?? '');
  view.innerHTML = `
    <div class="grid grid-4">
      ${statCard('Monitor', data.monitor.running ? 'Running' : 'Stopped', data.monitor.lastRun ? 'Last cycle ' + timeAgo(data.monitor.lastRun) : 'No completed cycle', data.monitor.running ? '' : 'bad')}
      ${statCard('Database', data.database.integrity.toUpperCase(), formatBytes(data.database.fileSizeBytes), chipClass(data.database.integrity) === 'bad' ? 'bad' : '')}
      ${statCard('Groups', data.database.groupCount, 'configured groups')}
      ${statCard('Open approvals', data.database.pendingApprovalCount, 'awaiting review')}
    </div>

    <div class="card" style="margin-top:16px">
      <div class="row-between"><h3>Group connections</h3><span class="muted small">Checked ${esc(fmtDateTime(data.generatedAt))}</span></div>
      <div class="table-wrap" style="margin-top:12px">
        <table><thead><tr><th>Group</th><th>Status</th><th>Protection</th><th>Last poll</th><th>Credentials</th><th>Details</th></tr></thead>
        <tbody>
          ${data.groups.length ? data.groups.map((group) => `
            <tr>
              <td><strong>${esc(group.name ?? 'Group ' + group.id)}</strong><div class="muted small">ID ${esc(group.id)}</div></td>
              <td><span class="chip ${chipClass(group.status)}">${statusLabel(group.status)}</span></td>
              <td>${esc(group.protectionMode)}</td>
              <td class="small">${group.lastPolledAt ? esc(timeAgo(group.lastPolledAt)) : 'Never'}</td>
              <td class="small">${group.hasApiKey ? 'Open Cloud' : ''}${group.hasApiKey && group.hasCookie ? ' + ' : ''}${group.hasCookie ? 'Cookie' : ''}${!group.hasApiKey && !group.hasCookie ? 'None' : ''}</td>
              <td class="small muted">${esc(group.lastError ?? (group.ageSeconds === null ? 'Awaiting first poll' : 'No recent error'))}</td>
            </tr>`).join('') : '<tr><td colspan="6"><div class="empty">No groups configured yet.</div></td></tr>'}
        </tbody></table>
      </div>
    </div>

    <div class="grid grid-2" style="margin-top:16px">
      <div class="card">
        <h3>Database health</h3>
        <p style="margin-top:8px"><span class="chip ${chipClass(data.database.integrity)}">${esc(data.database.integrity)}</span></p>
        <div class="small muted" style="margin-top:8px">Quick check result: ${esc((data.database.integrityDetails ?? []).map((row) => Object.values(row).join(' ')).join('; '))}</div>
        <div class="small muted" style="margin-top:8px">${esc(data.database.actionCount)} audit actions · ${esc(data.database.incidentCount)} incidents · ${esc(data.database.snapshotCount)} snapshots</div>
      </div>
      <div class="card">
        <h3>Credential protection</h3>
        <p style="margin-top:8px"><span class="chip ${data.credentialEncryption.configured ? 'good' : 'warning'}">${data.credentialEncryption.configured ? 'Encryption enabled' : 'Encryption key not configured'}</span></p>
        <p class="small muted" style="margin-top:8px">${esc(data.credentialEncryption.algorithm)} for saved Roblox credentials. Keep the encryption key outside the repository and with secure backups.</p>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="row-between"><h3>Monitor counters</h3><button class="btn btn-sm" id="diagnostics-refresh">Refresh</button></div>
      <div class="grid grid-3" style="margin-top:12px">
        ${statCard('Polling interval', data.monitor.intervalSeconds + 's', 'configured interval')}
        ${statCard('Actions seen', data.monitor.actionsSinceStart, 'since process start')}
        ${statCard('Alerts raised', data.monitor.alertsSinceStart, 'since process start')}
      </div>
    </div>
  `;
  $('#diagnostics-refresh').addEventListener('click', () => renderDiagnostics());
}

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------
async function renderAccessControl() {
  const view = $('#view');
  if (state.user?.role !== 'owner') {
    view.innerHTML = '<div class="danger-box">Only the Owner account can manage dashboard access.</div>';
    return;
  }
  view.innerHTML = '<div class="loading"><span class="spinner"></span> Loading access records…</div>';
  const [data, history] = await Promise.all([
    api('/api/admin/users'),
    api('/api/admin/access-log?limit=40'),
  ]);
  const roleLabel = (role) => ({ owner: 'Owner', administrator: 'Administrator', moderator: 'Moderator', auditor: 'Auditor' }[role] ?? role);
  view.innerHTML = `
    <div class="stack" style="max-width:1040px">
      <div class="card">
        <div class="row-between">
          <div><h3>Dashboard accounts</h3><p class="muted small">Create separate logins and assign each person only the access they need.</p></div>
          <span class="chip good">Signed in as Owner</span>
        </div>
        <form id="account-create" style="margin-top:14px">
          <div class="grid grid-3">
            <div class="field"><label>Username</label><input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9_.-]+" placeholder="staff.username" /></div>
            <div class="field"><label>Temporary password</label><input name="password" type="password" required minlength="12" autocomplete="new-password" placeholder="At least 12 characters" /></div>
            <div class="field"><label>Role</label><select name="role"><option value="administrator">Administrator</option><option value="moderator">Moderator</option><option value="auditor" selected>Auditor</option></select></div>
          </div>
          <div class="row" style="margin-top:12px"><button class="btn btn-primary" type="submit">Create account</button><span class="muted small">Share temporary credentials securely. Users can change their password after signing in.</span></div>
        </form>
      </div>

      <div class="card">
        <h3>Authorized users</h3>
        <div class="table-wrap" style="margin-top:12px">
          <table>
            <thead><tr><th>Account</th><th>Role</th><th>Status</th><th>Last login</th><th>Actions</th></tr></thead>
            <tbody>
              ${data.users.map((user) => `
                <tr>
                  <td><strong>${esc(user.username)}</strong><div class="muted small">Created ${esc(fmtDateTime(user.created_at))}</div></td>
                  <td>${user.role === 'owner' ? '<span class="chip good">Owner</span>' : `
                    <select class="account-role" data-id="${user.id}">
                      <option value="administrator" ${user.role === 'administrator' ? 'selected' : ''}>Administrator</option>
                      <option value="moderator" ${user.role === 'moderator' ? 'selected' : ''}>Moderator</option>
                      <option value="auditor" ${user.role === 'auditor' ? 'selected' : ''}>Auditor</option>
                    </select>`}
                  </td>
                  <td><span class="chip ${user.active ? 'good' : 'bad'}">${user.active ? 'Active' : 'Disabled'}</span></td>
                  <td class="small muted">${user.last_login_at ? esc(fmtDateTime(user.last_login_at)) : 'Never'}</td>
                  <td>${user.role === 'owner' ? '<span class="muted small">Primary account</span>' : `
                    <div class="row">
                      <button class="btn btn-sm account-toggle" data-id="${user.id}" data-active="${user.active}">${user.active ? 'Disable' : 'Enable'}</button>
                      <button class="btn btn-sm account-reset" data-id="${user.id}" data-name="${esc(user.username)}">Reset password</button>
                    </div>`}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <p class="muted small" style="margin-top:10px">Disabling an account blocks its next request immediately. Role changes are enforced by the server on every request.</p>
      </div>

      <div class="card">
        <h3>Administrative access history</h3>
        <p class="muted small">Account sign-ins and access-control changes.</p>
        <div class="stack" style="margin-top:12px;gap:8px">
          ${history.events.length ? history.events.map((event) => `
            <div class="row-between" style="border-bottom:1px solid var(--line);padding:8px 0">
              <div><strong>${esc(event.action)}</strong><div class="muted small">${esc(event.actor_username ?? 'System')} ${event.target_username ? '→ ' + esc(event.target_username) : ''} ${event.detail ? '· ' + esc(event.detail) : ''}</div></div>
              <span class="muted small">${timeAgo(event.created_at)}</span>
            </div>`).join('') : '<div class="empty">No access events recorded yet.</div>'}
        </div>
      </div>
    </div>
  `;

  $('#account-create').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const payload = Object.fromEntries(new FormData(form).entries());
    try {
      await api('/api/admin/users', { method: 'POST', body: payload });
      toast('Dashboard account created', 'success');
      await renderAccessControl();
    } catch (err) { toast(err.message, 'error'); }
  });

  $('.account-role').forEach((select) => select.addEventListener('change', async () => {
    try {
      await api('/api/admin/users/' + select.dataset.id, { method: 'PATCH', body: { role: select.value } });
      toast('Account role updated', 'success');
      await renderAccessControl();
    } catch (err) { toast(err.message, 'error'); }
  }));

  $('.account-toggle').forEach((button) => button.addEventListener('click', async () => {
    const active = button.dataset.active !== 'true';
    const action = active ? 'enable' : 'disable';
    if (!confirm(`Are you sure you want to ${action} this account?`)) return;
    try {
      await api('/api/admin/users/' + button.dataset.id, { method: 'PATCH', body: { active } });
      toast(active ? 'Account enabled' : 'Account disabled', 'success');
      await renderAccessControl();
    } catch (err) { toast(err.message, 'error'); }
  }));

  $('.account-reset').forEach((button) => button.addEventListener('click', async () => {
    const password = prompt('Enter a new temporary password for ' + button.dataset.name + ' (at least 12 characters):');
    if (password === null) return;
    try {
      await api('/api/admin/users/' + button.dataset.id, { method: 'PATCH', body: { password } });
      toast('Temporary password set', 'success');
      await renderAccessControl();
    } catch (err) { toast(err.message, 'error'); }
  }));
}

function needGroup() {
  $('#view').innerHTML = `<div class="card"><div class="empty">
    No group selected. <button class="btn btn-primary btn-sm" id="need-add" style="margin-left:8px">Add a group</button>
  </div></div>`;
  $('#need-add').addEventListener('click', openAddGroup);
}

// ---------------------------------------------------------------------------
// Live status polling
// ---------------------------------------------------------------------------
async function refreshBadge() {
  if ($('#app-view').classList.contains('hidden') || !state.user) return;
  try {
    const alerts = await api('/api/alerts?limit=100&acknowledged=0');
    updateAlertBadge(alerts.length);
  } catch {
    /* ignore */
  }
}

setInterval(refreshBadge, 30_000);

boot().catch((err) => {
  document.body.innerHTML = `<div style="padding:40px;font-family:sans-serif;color:#e6edf3"><h2>Dashboard failed to load</h2><pre>${esc(
    err.message,
  )}</pre></div>`;
});
