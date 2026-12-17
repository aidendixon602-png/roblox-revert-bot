#!/usr/bin/env node
// Controlled release updater. Run from the repository root while the bot is stopped.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateFile = path.join(root, '.update-state.json');
const releaseUrl = 'https://api.github.com/repos/aidendixon602-png/roblox-revert-bot/releases/latest';

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function npmTest() {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(command, ['test'], { cwd: root, stdio: 'inherit' });
}
async function latestRelease() {
  const response = await fetch(releaseUrl, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'roblox-revert-bot-update-checker' },
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('GitHub release check failed (HTTP ' + response.status + ')');
  const release = await response.json();
  if (release.draft || release.prerelease || !release.tag_name) return null;
  return { tag: String(release.tag_name), url: String(release.html_url ?? ''), name: String(release.name ?? release.tag_name) };
}
function assertCleanTree() {
  const status = git(['status', '--porcelain']);
  if (status) throw new Error('Working tree is not clean. Commit or stash your changes before updating.');
}
function writeState(state) {
  const temp = stateFile + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, stateFile);
}
function readPackageVersion() {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
}

async function check() {
  const release = await latestRelease();
  if (!release) {
    process.stdout.write('No stable GitHub release is currently published.\n');
    return;
  }
  process.stdout.write('Installed version: ' + readPackageVersion() + '\n');
  process.stdout.write('Latest release: ' + release.name + ' (' + release.tag + ')\n');
  process.stdout.write(release.url + '\n');
  process.stdout.write('Install with: npm run update:install\n');
}

async function install() {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_IN_APP_UPDATES === '1') {
    throw new Error('Do not run this updater inside the live server process. Use the deployment console.');
  }
  assertCleanTree();
  const release = await latestRelease();
  if (!release) throw new Error('No stable release is available.');
  const branch = git(['branch', '--show-current']);
  if (!branch) throw new Error('Detached HEAD detected. Check out your deployment branch before updating.');
  const previousSha = git(['rev-parse', 'HEAD']);
  git(['fetch', '--tags', 'origin']);
  const targetSha = git(['rev-parse', release.tag + '^{commit}']);
  if (targetSha === previousSha) {
    process.stdout.write('Already at the latest release.\n');
    return;
  }
  if (git(['merge-base', '--is-ancestor', previousSha, targetSha]).length < 0) {
    throw new Error('Release ancestry could not be verified.');
  }

  const dbFile = process.env.DB_FILE ?? path.join(root, 'data', 'revert-bot.db');
  let backup = null;
  if (dbFile !== ':memory:' && fs.existsSync(path.resolve(root, dbFile))) {
    const store = new Store(path.resolve(root, dbFile));
    try { backup = store.createBackup({ retention: 20 }); }
    finally { store.close(); }
  }
  if (!backup) throw new Error('Database backup was not created. Stop the bot and verify DB_FILE before updating.');

  try {
    git(['merge', '--ff-only', release.tag]);
    npmTest();
    const installedSha = git(['rev-parse', 'HEAD']);
    writeState({ previousSha, installedSha, branch, releaseTag: release.tag, databaseBackup: backup.name, installedAt: new Date().toISOString() });
    process.stdout.write('Update installed. Database backup: ' + backup.name + '\nRestart the bot to load the new code.\n');
  } catch (err) {
    try { git(['reset', '--hard', previousSha]); }
    catch (rollbackError) { throw new Error('Update failed and automatic code rollback also failed: ' + rollbackError.message + '. Restore commit ' + previousSha + ' manually.'); }
    throw new Error('Update failed; code was rolled back to ' + previousSha + '. ' + err.message);
  }
}

function rollback() {
  if (!fs.existsSync(stateFile)) throw new Error('No recorded update is available to roll back.');
  assertCleanTree();
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const current = git(['rev-parse', 'HEAD']);
  if (current !== state.installedSha) throw new Error('Current code no longer matches the recorded update. Refusing to overwrite later changes.');
  git(['reset', '--hard', state.previousSha]);
  fs.rmSync(stateFile, { force: true });
  process.stdout.write('Code rolled back to ' + state.previousSha + '. Database backup retained: ' + state.databaseBackup + '\n');
  process.stdout.write('Restart the bot. Database contents were not reverted.\n');
}

const command = process.argv[2] ?? 'check';
try {
  if (command === 'check') await check();
  else if (command === 'install') await install();
  else if (command === 'rollback') rollback();
  else throw new Error('Usage: node scripts/update.js [check|install|rollback]');
} catch (err) {
  process.stderr.write('Update error: ' + err.message + '\n');
  process.exitCode = 1;
}
