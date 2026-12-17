#!/usr/bin/env node
// Offline account password recovery. Run from the app host while the bot is stopped.
import { Store } from '../src/db.js';
import { config } from '../src/config.js';
import { hashPassword } from '../src/util.js';

function readSecret(prompt) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run this command in an interactive terminal so the password is not echoed.');
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(prompt);
    let value = '';
    const stdin = process.stdin;
    const finish = (error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      error ? reject(error) : resolve(value);
    };
    const onData = (chunk) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') return finish(new Error('Cancelled.'));
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

const username = String(process.argv[2] ?? '').trim();
if (!username) {
  console.error('Usage: npm run account:reset-password -- <username>');
  process.exitCode = 2;
} else if (config.adminPassword) {
  console.error('ADMIN_PASSWORD is configured and will override database passwords on startup. Update that environment value and restart the service to recover access.');
  process.exitCode = 1;
} else {
  const store = new Store(config.dbFile);
  try {
    const account = store.getAccountForLogin(username);
    if (!account) throw new Error(`No account found for username "${username}".`);
    const password = await readSecret(`New password for ${account.username} (12+ characters): `);
    if (password.length < 12) throw new Error('Password must be at least 12 characters.');
    const passwordHash = hashPassword(password);
    store.updateAccount(account.id, { passwordHash, active: true });
    if (account.role === 'owner') store.setSetting('admin.password_hash', passwordHash);
    store.recordAccessEvent({
      actorUsername: 'local-console',
      action: 'auth.password_reset_local',
      targetId: account.id,
      targetUsername: account.username,
      detail: 'Password reset from the local console; account re-enabled.',
    });
    console.log(`Password reset for ${account.username}. You can now sign in.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}
