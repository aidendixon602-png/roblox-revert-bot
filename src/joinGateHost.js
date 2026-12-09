// Runs the join gate in worker threads.
//
// Roblox enforces a same-account limit of roughly 10 requests per second, and
// matching a join to its join request costs a request per pending request. A
// raid with hundreds of pending applications would otherwise stall the poller,
// so each group's gate runs in its own worker. Workers never see credentials:
// the token is held here and requests are proxied back to the main process.
import { Worker, isMainThread } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';

const WORKER_FILE = fileURLToPath(new URL('./joinGateWorker.js', import.meta.url));

export class JoinGateHost {
  constructor({ store, onAlert }) {
    this.store = store;
    this.onAlert = onAlert;
    /** @type {Map<number, Worker>} */
    this.workers = new Map();
    this.lastResults = new Map();
  }

  start() {
    if (!isMainThread) return;
    for (const group of this.store.listGroups()) this.ensureWorker(group.id);
    // Re-sync workers as groups are added or removed.
    this.syncTimer = setInterval(() => {
      const ids = new Set(this.store.listGroups().map((g) => g.id));
      for (const id of ids) this.ensureWorker(id);
      for (const [id, worker] of this.workers) {
        if (!ids.has(id)) {
          worker.terminate().catch(() => {});
          this.workers.delete(id);
        }
      }
    }, 30_000);
    this.syncTimer.unref?.();
  }

  stop() {
    if (this.syncTimer) clearInterval(this.syncTimer);
    for (const worker of this.workers.values()) worker.terminate().catch(() => {});
    this.workers.clear();
  }

  ensureWorker(groupId) {
    if (this.workers.has(groupId)) return this.workers.get(groupId);
    let worker;
    try {
      worker = new Worker(WORKER_FILE, { workerData: { groupId } });
    } catch (err) {
      logger.warn(`Could not start join-gate worker for group ${groupId}: ${err.message}`);
      return null;
    }
    worker.on('message', (msg) => this.handleMessage(groupId, msg));
    worker.on('error', (err) => logger.warn(`Join-gate worker (group ${groupId}) error: ${err.message}`));
    worker.on('exit', () => this.workers.delete(groupId));
    this.workers.set(groupId, worker);
    return worker;
  }

  handleMessage(groupId, msg) {
    if (msg.type === 'result') {
      this.lastResults.set(groupId, { at: new Date().toISOString(), ...msg.summary });
      if (msg.summary?.kicked) logger.info(`Join gate kicked ${msg.summary.kicked} account(s) in group ${groupId}`);
      return;
    }
    if (msg.type === 'alert') {
      this.store.addAlert({
        groupId,
        severity: msg.severity ?? 'info',
        kind: msg.kind ?? 'join-gate',
        title: msg.title,
        detail: msg.detail ?? null,
      });
      const group = this.store.getGroup(groupId);
      if (group) this.onAlert?.({ group, alert: msg });
    }
  }

  /** Ask a worker to run a pass now (used by the dashboard's "Run gate" button). */
  runNow(groupId) {
    const worker = this.ensureWorker(groupId);
    worker?.postMessage({ type: 'run' });
  }
}
