// The relay, copied from Fermata's (fermata/server/relay.mjs): Pitcher's only server-side logic.
// Browsers can't talk to YouTube directly (no CORS headers, and stream URLs are bound to the IP
// that requested them), so the client sends requests here as /relay/<host>/<path>?<query> and we
// forward them to an allowlist of YouTube hosts. We never parse, store, or transform anything:
// bytes in, bytes out. The audio is decoded in the page and kept nowhere.

import { Readable } from 'node:stream';

export const RELAY_PREFIX = '/relay/';

const ALLOWED_HOSTS = [
  /^(?:[a-z0-9-]+\.)*youtube\.com$/,
  /^(?:[a-z0-9-]+\.)*youtube-nocookie\.com$/,
  /^(?:[a-z0-9-]+\.)*googlevideo\.com$/,
  /^(?:[a-z0-9-]+\.)*ytimg\.com$/,
  /^(?:[a-z0-9-]+\.)*ggpht\.com$/,
  /^youtubei\.googleapis\.com$/,
];

// Headers that describe the browser's connection to us rather than a request to YouTube.
// `authorization` in particular must never leave.
const DROP_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te',
  'trailer', 'content-length', 'accept-encoding', 'cookie', 'origin', 'referer', 'authorization',
  'proxy-authorization', 'forwarded', 'via', 'dnt', 'priority', 'x-real-ip', 'cache-control', 'pragma',
]);
const DROP_REQUEST_PREFIXES = ['sec-', 'x-forwarded-', 'cf-', 'x-relay-'];

// Browsers silently drop some headers from fetch(); the client smuggles them as x-relay-<name>
// (SMUGGLED_HEADERS in src/lib/yt/extract.ts). Only these come back: any name would let a stranger
// set `authorization` and use the home connection for their own signed-in YouTube traffic.
const RESTORE_PREFIX = 'x-relay-';
const RESTORE_HEADERS = ['user-agent', 'origin', 'referer', 'cookie'];
// youtubei.js sends these two when it opens a session (Session.js, sw.js_data). A login's cookies stay out.
const RESTORE_COOKIES = new Set(['PREF', 'VISITOR_INFO1_LIVE']);

const PASS_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-range', 'accept-ranges',
  'cache-control', 'expires', 'last-modified', 'etag',
];

const MAX_BODY_BYTES = 1 << 20;
const MAX_REDIRECTS = 5;
const HEADERS_TIMEOUT_MS = 30_000;

export const isAllowedHost = (host) => ALLOWED_HOSTS.some((re) => re.test(host));

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * What one address may spend here. The relay has no login on purpose — a pasted link has to work
 * for whoever opens it — so this is what stops a stranger who finds the host from using the home
 * connection as a free YouTube proxy (plans/threat-model.md in the workspace, finding 2).
 *
 * The numbers are set by what real use looks like, not by what feels strict. A track is fetched
 * once and decoded in the page, and the home line, not the relay, decides how fast it comes: a
 * few requests a second at best. Bytes are the honest limit, because they are the thing being
 * spent; the request and concurrency caps are only there so a flood of cheap requests can't tie
 * the relay up without spending bytes.
 */
export const BUDGET = { requestsPerMinute: 600, bytesPerDay: 20 * 1024 ** 3, atOnce: 8 };

/** Cloudflare's header names the visitor; behind the tunnel the socket is always cloudflared. */
export const addressOf = (req) =>
  String(req.headers?.['cf-connecting-ip'] ?? req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');

/**
 * Per-address budget, in memory only: an address is a key in a Map for a day and reaches no log,
 * no error and no disk (learnings/privacy-and-security.md).
 * @param {{ requestsPerMinute?: number, bytesPerDay?: number, atOnce?: number, now?: () => number }} [options]
 */
export function createBudget({ requestsPerMinute, bytesPerDay, atOnce, now = Date.now } = {}) {
  const max = {
    requestsPerMinute: requestsPerMinute ?? BUDGET.requestsPerMinute,
    bytesPerDay: bytesPerDay ?? BUDGET.bytesPerDay,
    atOnce: atOnce ?? BUDGET.atOnce,
  };
  const seen = new Map();

  const entry = (key) => {
    const t = now();
    let e = seen.get(key);
    if (!e) seen.set(key, (e = { requests: 0, minute: t + MINUTE, bytes: 0, day: t + DAY, open: 0 }));
    if (e.minute <= t) ((e.requests = 0), (e.minute = t + MINUTE));
    if (e.day <= t) ((e.bytes = 0), (e.day = t + DAY));
    return e;
  };

  /** Drops the addresses whose day is over and that have nothing in flight. */
  const sweep = () => {
    if (seen.size <= 5000) return;
    const t = now();
    for (const [k, e] of seen) if (e.day <= t && !e.open) seen.delete(k);
  };

  return {
    /**
     * Books one request, or says why not. `done(bytes)` must be called when the response ends,
     * whether it finished or not, so what was already sent still counts.
     * @returns {{ ok: true, done: (bytes: number) => void }
     *          | { ok: false, reason: 'requests' | 'bytes' | 'at-once', retryAfter: number }}
     */
    take(req) {
      const e = entry(addressOf(req));
      const after = (until) => Math.max(1, Math.ceil((until - now()) / 1000));
      if (e.open >= max.atOnce) return { ok: false, reason: 'at-once', retryAfter: 5 };
      if (e.requests >= max.requestsPerMinute) return { ok: false, reason: 'requests', retryAfter: after(e.minute) };
      if (e.bytes >= max.bytesPerDay) return { ok: false, reason: 'bytes', retryAfter: after(e.day) };
      e.requests += 1;
      e.open += 1;
      sweep();
      let closed = false;
      return {
        ok: true,
        done(bytes) {
          if (closed) return;
          closed = true;
          e.open -= 1;
          // Its day may have rolled over mid-download; the bytes belong to the day they were sent in.
          if (e.day > now()) e.bytes += bytes;
        },
      };
    },
    /** For the tests and a future status page; never logged. */
    spent(req) {
      const e = entry(addressOf(req));
      return { requests: e.requests, bytes: e.bytes, open: e.open };
    },
  };
}

/**
 * The budget a stack asks for: `<PREFIX>_RELAY_GB` a day and `<PREFIX>_RELAY_RPM` a minute for one
 * address, 0 GB for no budget at all (a LAN-only run). Unset and "0" are different answers, and
 * `Number('')` is 0, so an unset variable must never read as "no budget" — it did once, which
 * turned the budget off everywhere it wasn't configured. Anything that isn't a number is ignored,
 * so a typo in Portainer keeps the defaults rather than opening the relay.
 * @param {Record<string, string | undefined>} env
 * @param {string} prefix
 */
export function budgetFromEnv(env, prefix) {
  const tuned = (name) => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const gb = tuned(`${prefix}_RELAY_GB`);
  const rpm = tuned(`${prefix}_RELAY_RPM`);
  if (gb === 0) return null;
  return createBudget({
    ...(gb !== undefined && gb > 0 && { bytesPerDay: gb * 1024 ** 3 }),
    ...(rpm !== undefined && rpm > 0 && { requestsPerMinute: rpm }),
  });
}

/**
 * Connect-style middleware: handles /relay/* and passes everything else to `next`.
 * @param {{ corsOrigin?: string, budget?: ReturnType<typeof createBudget> | null }} [options]
 *   corsOrigin: set when the app is served from a different origin than the relay (e.g. static
 *   hosting + a separate relay box).
 *   budget: what one address may spend; null for none (a LAN-only run, or a test).
 *   fetcher: the upstream call, so a test can answer without a network (server/access.mjs's shape).
 */
export function createRelay({ corsOrigin, budget = createBudget(), fetcher = fetch } = {}) {
  return async function relay(req, res, next) {
    if (!req.url?.startsWith(RELAY_PREFIX)) return next?.();

    if (corsOrigin) {
      res.setHeader('access-control-allow-origin', corsOrigin);
      res.setHeader('access-control-expose-headers', 'content-length, content-range, content-type, x-pitcher-relay');
      res.setHeader('vary', 'origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('access-control-allow-methods', 'GET, HEAD, POST');
        res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*');
        res.setHeader('access-control-max-age', '86400');
        res.writeHead(204).end();
        return;
      }
    }

    // Booked before anything is parsed, so a flood of malformed URLs is spent budget too. The
    // ticket is given back when the response closes, finished or not: what was already sent counts.
    let sent = 0;
    const ticket = budget?.take(req);
    if (ticket && !ticket.ok) {
      return fail(res, 429, WHY[ticket.reason], { 'retry-after': String(ticket.retryAfter) });
    }
    if (ticket) res.on('close', () => ticket.done(sent));

    let target;
    try {
      target = new URL(`https://${req.url.slice(RELAY_PREFIX.length)}`);
    } catch {
      return fail(res, 400, 'Malformed relay URL');
    }
    if (target.username || target.password || target.port || !isAllowedHost(target.hostname)) {
      return fail(res, 403, `Host not allowed: ${target.hostname}`);
    }
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return fail(res, 405, 'Method not allowed');

    let body;
    if (req.method === 'POST') {
      try {
        body = await readBody(req);
      } catch (err) {
        return fail(res, 413, err.message);
      }
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    let upstream;
    let method = req.method;
    let url = target;
    const headers = upstreamHeaders(req.headers, target.hostname);
    const timer = setTimeout(() => controller.abort(new Error('Upstream timed out')), HEADERS_TIMEOUT_MS);
    try {
      for (let hop = 0; ; hop++) {
        upstream = await fetcher(url, { method, headers, body, redirect: 'manual', signal: controller.signal });
        const location = upstream.headers.get('location');
        if (upstream.status < 300 || upstream.status >= 400 || !location) break;
        if (hop >= MAX_REDIRECTS) return fail(res, 502, 'Too many redirects');
        const next = new URL(location, url);
        if (next.protocol !== 'https:' || !isAllowedHost(next.hostname)) {
          return fail(res, 502, `Redirect to disallowed host: ${next.hostname}`);
        }
        await upstream.body?.cancel();
        if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        url = next;
      }
    } catch (err) {
      if (controller.signal.aborted && res.destroyed) return;
      return fail(res, 502, `Upstream request failed: ${err.cause?.code ?? err.message}`);
    } finally {
      clearTimeout(timer);
    }

    const out = {};
    for (const name of PASS_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) out[name] = value;
    }
    // fetch() already decoded any content-encoding, so the upstream length no longer applies.
    if (upstream.headers.get('content-encoding')) delete out['content-length'];
    res.writeHead(upstream.status, out);

    if (method === 'HEAD' || !upstream.body) return res.end();
    Readable.fromWeb(upstream.body)
      .on('data', (chunk) => (sent += chunk.length))
      .on('error', () => res.destroy())
      .pipe(res);
  };
}

function upstreamHeaders(incoming, host) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (value == null) continue;
    if (DROP_REQUEST_HEADERS.has(name) || DROP_REQUEST_PREFIXES.some((p) => name.startsWith(p))) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  for (const name of RESTORE_HEADERS) {
    let value = incoming[RESTORE_PREFIX + name];
    if (name === 'cookie' && value) value = anonymousCookies(value);
    if (value) headers.set(name, value);
  }
  // InnerTube expects an origin matching the API host, as a first-party client would send.
  if (!headers.has('origin') && /(?:^|\.)(?:youtube\.com|googleapis\.com)$/.test(host)) {
    headers.set('origin', `https://${host}`);
  }
  return headers;
}

/** The cookies a visitor without an account has; everything else is dropped. */
const anonymousCookies = (value) =>
  value
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => RESTORE_COOKIES.has(pair.split('=')[0].trim()))
    .join('; ');

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** What the page says when the budget is spent; the reasons never name the address. */
const WHY = {
  requests: 'Too many requests from this address just now. Give it a minute.',
  bytes: "That's a day's worth of downloading from this address. It starts over in a day.",
  'at-once': 'Too many downloads from this address at once. One will finish in a moment.',
};

// Marked so the client can tell the relay's own failures apart from YouTube's responses.
function fail(res, status, message, headers) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json', 'x-pitcher-relay': 'error', ...headers });
  res.end(JSON.stringify({ error: message }));
}
