/**
 * Headless UI smoke test.
 *
 * Renders every dashboard view against a running server using a minimal DOM
 * shim, so route/render regressions surface without a browser.
 *
 *   node scripts/ui-smoke.js [baseUrl] [username] [password]
 *
 * Exits non-zero if any view throws or renders an `undefined` into the page.
 */
const baseUrl = (process.argv[2] ?? 'http://localhost:8080').replace(/\/$/, '');
const username = process.argv[3] ?? process.env.ADMIN_USER ?? 'admin';
const password = process.argv[4] ?? process.env.ADMIN_PASSWORD ?? 'demo12345';

class El {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this._html = '';
    this.dataset = {};
    this.style = {};
    this.value = '';
    this.checked = false;
    this.attributes = {};
    this.listeners = {};
    this.classList = {
      _s: new Set(),
      add: (...c) => c.forEach((x) => this.classList._s.add(x)),
      remove: (...c) => c.forEach((x) => this.classList._s.delete(x)),
      toggle: (c, f) => (f ? this.classList._s.add(c) : this.classList._s.delete(c)),
      contains: (c) => this.classList._s.has(c),
    };
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  get textContent() { return this._html.replace(/<[^>]*>/g, ''); }
  set textContent(v) { this._html = String(v); }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler); }
  dispatch(type, event = {}) { (this.listeners[type] ?? []).forEach((handler) => handler(event)); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  querySelector() { return new El(); }
  querySelectorAll() { return []; }
  appendChild(c) { this.children.push(c); }
  remove() {}
  focus() {}
}

const registry = new Map();
const document = {
  querySelector(sel) {
    if (!registry.has(sel)) registry.set(sel, new El());
    return registry.get(sel);
  },
  querySelectorAll: () => [],
  addEventListener: () => {},
  createElement: (t) => new El(t),
  body: new El('body'),
};
const location = { hash: '#/overview', origin: baseUrl, reload() {} };
const localStorage = { _m: new Map(), getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, v); }, removeItem(k) { this._m.delete(k); } };
const win = {
  _h: [],
  addEventListener(ev, fn) { if (ev === 'hashchange') this._h.push(fn); },
  fire() { this._h.forEach((f) => f()); },
};

const realFetch = globalThis.fetch;
globalThis.window = win;
globalThis.document = document;
globalThis.location = location;
globalThis.localStorage = localStorage;
globalThis.setInterval = () => 0;
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => {} } }, configurable: true });

const loginRes = await realFetch(`${baseUrl}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username, password }),
});
if (!loginRes.ok) {
  console.error(`Login failed (${loginRes.status}). Pass credentials as arguments or set ADMIN_USER/ADMIN_PASSWORD.`);
  process.exit(1);
}
const cookie = loginRes.headers.get('set-cookie').split(';')[0];
globalThis.fetch = (url, opts = {}) =>
  realFetch(url.startsWith('http') ? url : baseUrl + url, { ...opts, headers: { ...(opts.headers ?? {}), Cookie: cookie } });

await import('../public/app.js');
await new Promise((r) => setTimeout(r, 800));

const pages = ['overview', 'audit', 'incident', 'incidents', 'approvals', 'members', 'staff', 'snapshots', 'ranking', 'alerts', 'protection', 'joingate', 'settings', 'access', 'diagnostics', 'backups', 'api-tokens'];
let failures = 0;
const menu = document.querySelector('#menu-btn');
const app = document.querySelector('#app-view');
menu.dispatch('click');
if (!app.classList.contains('menu-open') || menu.getAttribute('aria-expanded') !== 'true') {
  console.error('FAIL mobile menu did not open');
  failures++;
} else console.log('ok   mobile menu opens');
document.querySelector('#nav-backdrop').dispatch('click');
if (app.classList.contains('menu-open') || menu.getAttribute('aria-expanded') !== 'false') {
  console.error('FAIL mobile menu did not close');
  failures++;
} else console.log('ok   mobile menu closes');
for (const page of pages) {
  location.hash = `#/${page}`;
  win.fire();
  await new Promise((r) => setTimeout(r, 400));
  const html = document.querySelector('#view').innerHTML;
  const bad = html.includes('>undefined<') || html.includes('NaN');
  if (!html || html.length < 20 || bad) {
    failures += 1;
    console.error(`FAIL ${page.padEnd(12)} len=${html.length}${bad ? ' (undefined/NaN rendered)' : ''}`);
    if (bad) {
      const i = Math.max(html.indexOf('>undefined<'), html.indexOf('NaN'));
      console.error(`     …${html.slice(Math.max(0, i - 140), i + 40).replace(/\s+/g, ' ')}`);
    }
  } else {
    console.log(`ok   ${page.padEnd(12)} ${String(html.length).padStart(5)} chars`);
  }
  if (page === 'incident' && html.includes('incident-to-now')) {
    const groups = await (await globalThis.fetch('/api/groups')).json();
    const groupId = groups[0]?.id;
    const actor = document.querySelector('#incident-actor');
    const from = document.querySelector('#incident-from');
    const to = document.querySelector('#incident-to');
    document.querySelector('#incident-day').dispatch('click');
    document.querySelector('#incident-to-now').dispatch('click');
    actor.value = '123456';
    actor.dispatch('input');
    await new Promise((r) => setTimeout(r, 400));
    const saved = await (await globalThis.fetch(`/api/groups/${groupId}/incident/draft`)).json();
    if (!from.value || !to.value || saved?.actorId !== '123456' || !saved?.since || !saved?.until) {
      failures++;
      console.error('FAIL incident quick ranges or draft save');
    } else console.log('ok   incident quick range and draft save');
    win.fire();
    await new Promise((r) => setTimeout(r, 400));
    if (document.querySelector('#incident-actor').value !== '123456') {
      failures++;
      console.error('FAIL incident draft reload');
    } else console.log('ok   incident draft reload');
  }
}
console.log(failures ? `\n${failures} view(s) failed` : '\nAll views rendered');
process.exit(failures ? 1 : 0);
