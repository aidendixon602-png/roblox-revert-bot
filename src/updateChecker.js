import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageInfo = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const RELEASE_URL = 'https://api.github.com/repos/aidendixon602-png/roblox-revert-bot/releases/latest';

function versionParts(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(value ?? ''));
  return match ? match.slice(1).map(Number) : null;
}
function isNewer(candidate, current) {
  const a = versionParts(candidate), b = versionParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export class UpdateChecker {
  constructor({ logger = null, intervalHours = 6 } = {}) {
    this.logger = logger;
    this.intervalMs = Math.max(1, Number(intervalHours) || 6) * 60 * 60 * 1000;
    this.timer = null;
    this.running = false;
    this.state = {
      currentVersion: packageInfo.version,
      latestVersion: null,
      releaseUrl: null,
      checkedAt: null,
      updateAvailable: false,
      error: null,
    };
  }

  start() {
    this.stop();
    if (process.env.NODE_TEST_CONTEXT) return;
    this.runNow().catch(() => {});
    this.timer = setInterval(() => this.runNow().catch(() => {}), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status() { return { ...this.state, checking: this.running }; }

  async runNow() {
    if (this.running) return this.status();
    this.running = true;
    try {
      const response = await fetch(RELEASE_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'roblox-revert-bot-update-checker' },
        signal: AbortSignal.timeout(12_000),
      });
      if (response.status === 404) {
        this.state = { ...this.state, checkedAt: new Date().toISOString(), latestVersion: null, releaseUrl: null, updateAvailable: false, error: null };
        return this.status();
      }
      if (!response.ok) throw new Error('GitHub release check failed (HTTP ' + response.status + ')');
      const release = await response.json();
      if (release.draft || release.prerelease || !release.tag_name) {
        this.state = { ...this.state, checkedAt: new Date().toISOString(), latestVersion: null, releaseUrl: null, updateAvailable: false, error: null };
        return this.status();
      }
      const latestVersion = String(release.tag_name).replace(/^v/, '');
      this.state = {
        currentVersion: packageInfo.version,
        latestVersion,
        releaseUrl: String(release.html_url ?? ''),
        checkedAt: new Date().toISOString(),
        updateAvailable: isNewer(latestVersion, packageInfo.version),
        error: null,
      };
      if (this.state.updateAvailable) this.logger?.info?.('A stable update is available: ' + latestVersion + '. Run npm run update:check for details.');
      return this.status();
    } catch (err) {
      this.state = { ...this.state, checkedAt: new Date().toISOString(), error: String(err.message ?? err).slice(0, 300) };
      this.logger?.warn?.('Update check unavailable: ' + this.state.error);
      return this.status();
    } finally {
      this.running = false;
    }
  }
}
