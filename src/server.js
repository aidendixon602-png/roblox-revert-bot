// Entry point: HTTP server, static dashboard, background monitor.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { Store } from './db.js';
import { Monitor } from './monitor.js';
import { JoinGateHost } from './joinGateHost.js';
import { BackupScheduler } from './backupScheduler.js';
import { MemberSyncScheduler } from './memberSyncScheduler.js';
import { buildRoutes } from './http/routes.js';
import { Router, HttpError, sendJson, sendText } from './http/router.js';
import { ensureAdminCredentials } from './http/auth.js';
import { maybeNotify } from './notify.js';
import { logger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

export function createApp({ dbFile = config.dbFile } = {}) {
  const store = new Store(dbFile);
  ensureAdminCredentials(store);
  const monitor = new Monitor({ store });
  const joinGate = new JoinGateHost({
    store,
    onAlert: ({ group, alert }) => {
      maybeNotify({ group, alert, logger }).catch(() => {});
    },
  });
  const backupScheduler = new BackupScheduler({ store, intervalHours: config.backupIntervalHours, retention: config.backupRetention, logger });
  const memberSyncScheduler = new MemberSyncScheduler({ store });
  const api = buildRoutes({ store, monitor, joinGate, backupScheduler, memberSyncScheduler, config });
  const app = new Router();

  app.use(async (ctx, next) => {
    ctx.res.setHeader('X-Content-Type-Options', 'nosniff');
    ctx.res.setHeader('Referrer-Policy', 'same-origin');
    ctx.res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    return next();
  });

  app.use(async (ctx, next) => {
    if (ctx.pathname.startsWith('/api/')) return api.handle(ctx);
    return next();
  });

  // Static dashboard + SPA fallback.
  app.get('/', async (ctx) => serveFile(ctx, 'index.html'));
  app.get('/app.js', async (ctx) => serveFile(ctx, 'app.js'));
  app.get('/incidentTime.js', async (ctx) => serveFile(ctx, 'incidentTime.js'));
  app.get('/styles.css', async (ctx) => serveFile(ctx, 'styles.css'));
  app.get('/favicon.svg', async (ctx) => serveFile(ctx, 'favicon.svg'));
  app.get('*', async (ctx) => {
    const safe = path.normalize(ctx.pathname).replace(/^(\.\.[/\\])+/, '');
    const file = path.join(publicDir, safe);
    if (file.startsWith(publicDir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return serveFile(ctx, safe.replace(/^\//, ''));
    }
    return serveFile(ctx, 'index.html');
  });

  return { store, monitor, joinGate, backupScheduler, memberSyncScheduler, app, config };
}

async function serveFile(ctx, rel) {
  const file = path.join(publicDir, rel);
  if (!fs.existsSync(file)) {
    sendText(ctx.res, 404, 'Not found');
    return;
  }
  const ext = path.extname(file);
  const body = fs.readFileSync(file);
  ctx.res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
  });
  ctx.res.end(body);
}

export function startServer({ port = config.port, host = config.host, dbFile } = {}) {
  const { store, monitor, joinGate, backupScheduler, memberSyncScheduler, app } = createApp({ dbFile });

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      sendJson(res, 400, { error: 'Bad request URL' });
      return;
    }
    const ctx = { req, res, method: req.method, pathname: url.pathname, query: url.searchParams, url };
    try {
      await app.handle(ctx);
      if (!res.writableEnded) sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.writableEnded) return;
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) logger.error(`${req.method} ${url.pathname} → ${err.stack ?? err.message}`);
      else logger.debug(`${req.method} ${url.pathname} → ${status} ${err.message}`);
      sendJson(res, status, { error: err.message ?? 'Internal error', ...(err.extra ?? {}) });
    } finally {
      if (process.env.LOG_REQUESTS === '1') {
        logger.info(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
      }
    }
  });

  const savedPollInterval = Number(store.getSetting('monitor.poll_interval_seconds'));
  monitor.start(Number.isFinite(savedPollInterval) && savedPollInterval >= 10 ? savedPollInterval : config.pollIntervalSeconds);
  joinGate.start();
  backupScheduler.start();
  memberSyncScheduler.start();

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address();
      logger.info(`Revert Bot dashboard listening on http://${host}:${addr.port}`);
      if (config.demo) logger.info('Running with DEMO=1 (no live Roblox credentials required).');
      resolve({ server, store, monitor, joinGate, backupScheduler, memberSyncScheduler, port: addr.port });
    });
  });
}

// Only auto-start when executed directly (tests import startServer instead).
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer().then(({ store, monitor, joinGate, backupScheduler, memberSyncScheduler }) => {
    const shutdown = async (signal) => {
      logger.info(`${signal} received, shutting down`);
      monitor.stop();
      joinGate.stop();
      backupScheduler.stop();
      memberSyncScheduler.stop();
      store.close();
      process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  });
}
