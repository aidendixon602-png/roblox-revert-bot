// Tiny Express-like router built on node:http. No dependencies.
export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export class Router {
  constructor() {
    this.routes = [];
    this.middleware = [];
  }

  use(fn) {
    this.middleware.push(fn);
    return this;
  }

  add(method, pattern, ...handlers) {
    const keys = [];
    let source;
    if (pattern === '*') {
      source = '.*';
    } else {
      source = pattern
        .split('/')
        .map((seg) => {
          if (seg.startsWith(':')) {
            keys.push(seg.slice(1));
            return '([^/]+)';
          }
          if (seg === '*') {
            keys.push('wildcard');
            return '(.*)';
          }
          return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        })
        .join('/');
    }
    const regex = new RegExp(`^${source}/?$`);
    this.routes.push({ method, regex, keys, handlers });
  }

  get(p, ...h) {
    this.add('GET', p, ...h);
  }

  post(p, ...h) {
    this.add('POST', p, ...h);
  }

  put(p, ...h) {
    this.add('PUT', p, ...h);
  }

  patch(p, ...h) {
    this.add('PATCH', p, ...h);
  }

  delete(p, ...h) {
    this.add('DELETE', p, ...h);
  }

  match(method, pathname) {
    const normalized = pathname.replace(/\/+$/, '') || '/';
    for (const route of this.routes) {
      if (route.method !== method && !(route.method === 'GET' && method === 'HEAD')) continue;
      const m = route.regex.exec(normalized);
      if (!m) continue;
      const params = {};
      route.keys.forEach((key, i) => {
        params[key] = decodeURIComponent(m[i + 1]);
      });
      return { route, params };
    }
    return null;
  }

  async handle(ctx) {
    // Middleware always runs, even when no route matches — it may delegate
    // (e.g. the /api/* prefix) or short-circuit with its own response.
    const found = this.match(ctx.method, ctx.pathname);
    ctx.params = found?.params ?? {};
    const chain = [...this.middleware, ...(found?.route.handlers ?? [])];
    let i = 0;
    const next = async (err) => {
      if (err) throw err;
      const handler = chain[i++];
      if (!handler) return undefined;
      return handler(ctx, next);
    };
    await next();
    if (!found && !ctx.res.writableEnded) {
      throw new HttpError(404, `No route for ${ctx.method} ${ctx.pathname}`);
    }
  }
}

export async function readJsonBody(req, limitBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  const type = req.headers['content-type'] ?? '';
  if (type.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function sendText(res, status, text, type = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}
