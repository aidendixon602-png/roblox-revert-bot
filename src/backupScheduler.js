export class BackupScheduler {
  constructor({ store, intervalHours = 24, retention = 10, logger = null }) {
    this.store = store;
    this.intervalHours = Math.max(0, Number(intervalHours) || 0);
    this.retention = Math.max(1, Math.min(100, Math.trunc(Number(retention) || 10)));
    this.logger = logger;
    this.timer = null;
    this.running = false;
    this.lastRun = null;
    this.lastError = null;
  }

  start() {
    this.stop();
    if (!this.intervalHours) return false;
    this.timer = setInterval(() => {
      this.runNow().catch((err) => this.logger?.error?.('Scheduled backup failed: ' + err.message));
    }, this.intervalHours * 60 * 60 * 1000);
    this.timer.unref?.();
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runNow() {
    if (this.running) return { ok: false, skipped: true, reason: 'A backup is already running' };
    this.running = true;
    try {
      const backup = this.store.createBackup({ retention: this.retention });
      this.lastRun = backup.createdAt;
      this.lastError = null;
      this.logger?.info?.('Database backup created: ' + backup.name);
      return { ok: true, backup };
    } catch (err) {
      this.lastError = err.message;
      this.logger?.error?.('Database backup failed: ' + err.message);
      return { ok: false, error: err.message };
    } finally {
      this.running = false;
    }
  }

  status() {
    return {
      enabled: this.intervalHours > 0,
      intervalHours: this.intervalHours,
      retention: this.retention,
      running: this.running,
      lastRun: this.lastRun,
      lastError: this.lastError,
    };
  }
}
