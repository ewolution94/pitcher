// The relay's per-address budget (server/relay.mjs): npm test.
//
// Pitcher's relay has no login on purpose — a pasted link has to work for whoever opens it — so
// the budget is the only thing between a stranger who finds the host and the home connection
// (plans/threat-model.md in the workspace, finding 2). These check the two halves that matter: a
// real track is never refused, and what was actually sent is what gets counted, including a
// transfer that broke off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { addressOf, budgetFromEnv, createBudget, createRelay } from '../server/relay.mjs';

/** A request as the relay sees one, behind the tunnel. */
const from = (ip, socket = '172.18.0.4') => ({ headers: { 'cf-connecting-ip': ip }, socket: { remoteAddress: socket } });

test('the visitor is Cloudflare’s header, not the socket, which is always cloudflared', () => {
  assert.equal(addressOf(from('203.0.113.9')), '203.0.113.9');
  assert.equal(addressOf({ headers: {}, socket: { remoteAddress: '::ffff:192.168.178.22' } }), '192.168.178.22');
  assert.equal(addressOf({ headers: {}, socket: {} }), '');
});

test('one address’s spending is its own', () => {
  const budget = createBudget({ requestsPerMinute: 2 });
  budget.take(from('203.0.113.1')).done(0);
  budget.take(from('203.0.113.1')).done(0);
  assert.equal(budget.take(from('203.0.113.1')).ok, false);
  assert.equal(budget.take(from('203.0.113.2')).ok, true, 'another address still goes through');
});

test('a day’s bytes, a minute’s requests and what is in flight each have their own reason', () => {
  let clock = 1_000_000;
  const now = () => clock;

  const bytes = createBudget({ bytesPerDay: 100, now });
  bytes.take(from('a')).done(100);
  const spent = bytes.take(from('a'));
  assert.deepEqual([spent.ok, spent.reason], [false, 'bytes']);
  assert.equal(spent.retryAfter, 86_400, 'a day, to the second');
  clock += 86_400_001;
  assert.equal(bytes.take(from('a')).ok, true, 'the day starts over');

  const rate = createBudget({ requestsPerMinute: 1, now });
  rate.take(from('b')).done(0);
  const fast = rate.take(from('b'));
  assert.deepEqual([fast.ok, fast.reason], [false, 'requests']);
  clock += 60_001;
  assert.equal(rate.take(from('b')).ok, true, 'the minute starts over');

  const busy = createBudget({ atOnce: 1, now });
  busy.take(from('c'));
  const second = busy.take(from('c'));
  assert.deepEqual([second.ok, second.reason], [false, 'at-once']);
});

test('a ticket given back twice frees one slot, not two', () => {
  const budget = createBudget({ atOnce: 1 });
  const ticket = budget.take(from('d'));
  ticket.done(10);
  ticket.done(10);
  assert.equal(budget.spent(from('d')).bytes, 10);
  assert.equal(budget.spent(from('d')).open, 0);
});

test('an unset variable is not the same answer as "0"', () => {
  // The bug this guards: Number('') is 0, so reading an unset variable as a number turned the
  // budget off in every stack that hadn't configured one — the relay open again, quietly.
  assert.notEqual(budgetFromEnv({}, 'APP'), null, 'unset: the defaults, not "no budget"');
  assert.notEqual(budgetFromEnv({ APP_RELAY_GB: '  ' }, 'APP'), null, 'empty: the defaults too');
  assert.equal(budgetFromEnv({ APP_RELAY_GB: '0' }, 'APP'), null, 'an explicit 0 is no budget');
  assert.notEqual(budgetFromEnv({ APP_RELAY_GB: 'lots' }, 'APP'), null, 'a typo keeps the defaults');
  assert.notEqual(budgetFromEnv({ APP_RELAY_GB: '-5' }, 'APP'), null, 'and so does a negative');
});

test('the stack can tune what one address may spend', () => {
  const tuned = budgetFromEnv({ APP_RELAY_GB: '1', APP_RELAY_RPM: '2' }, 'APP');
  tuned.take(from('e')).done(1024 ** 3);
  assert.equal(tuned.take(from('e')).reason, 'bytes', 'a gigabyte, as asked');

  const rate = budgetFromEnv({ APP_RELAY_RPM: '1' }, 'APP');
  rate.take(from('f')).done(0);
  assert.equal(rate.take(from('f')).reason, 'requests');
  assert.equal(rate.take(from('g')).ok, true, 'the day is still the default, so another address is fine');
});

// --- through a real server, where the bytes are actually sent -----------------------------------
//
// The allowlist only takes YouTube hosts, so the upstream is stubbed rather than stood up: what is
// under test is the accounting on the way out, not fetch().

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

const BODY = Buffer.alloc(64 * 1024, 7);

/** Answers every upstream request with `chunks`, one per `gap` ms, then ends. */
const upstreamOf = (chunks, { gap = 0 } = {}) => async () =>
  new Response(
    new ReadableStream({
      async start(controller) {
        for (const c of chunks) {
          if (gap) await new Promise((r) => setTimeout(r, gap));
          controller.enqueue(new Uint8Array(c));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'video/mp4' } },
  );

/** A relay on its own port, and the shutdown that doesn't wait out fetch's keep-alive sockets. */
async function relayOn(options) {
  const server = http.createServer(createRelay(options));
  const origin = await listen(server);
  return {
    origin,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test('the bytes it relays are the bytes it counts', async () => {
  const budget = createBudget({ bytesPerDay: 1024 ** 3 });
  const { origin, close } = await relayOn({ budget, fetcher: upstreamOf([BODY]) });

  const res = await fetch(`${origin}/relay/r1---sn-x.googlevideo.com/videoplayback?id=1`, {
    headers: { 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, BODY.length);

  await new Promise((r) => setTimeout(r, 50)); // the ticket comes back on the response's close
  const spent = budget.spent(from('203.0.113.7'));
  assert.equal(spent.bytes, BODY.length);
  assert.equal(spent.open, 0, 'nothing left in flight');
  close();
});

test('a download that breaks off still costs what was already sent', async () => {
  const chunk = BODY.subarray(0, 8 * 1024);
  const budget = createBudget({ bytesPerDay: 1024 ** 3 });
  // Four chunks, slowly; the page gives up after the first, the way a cancelled download does.
  const { origin, close } = await relayOn({ budget, fetcher: upstreamOf([chunk, chunk, chunk, chunk], { gap: 40 }) });

  const stop = new AbortController();
  const res = await fetch(`${origin}/relay/r1---sn-x.googlevideo.com/videoplayback?id=2`, {
    headers: { 'cf-connecting-ip': '203.0.113.8' },
    signal: stop.signal,
  });
  const reader = res.body.getReader();
  await reader.read();
  stop.abort();
  await reader.cancel().catch(() => {});

  await new Promise((r) => setTimeout(r, 120));
  const spent = budget.spent(from('203.0.113.8'));
  assert.ok(spent.bytes > 0, 'what got through is spent, not nothing');
  assert.ok(spent.bytes < 4 * chunk.length, 'and not the whole download either');
  assert.equal(spent.open, 0, 'the ticket comes back even though it never finished');
  close();
});

test('a day’s worth of bytes shuts the next request out', async () => {
  const budget = createBudget({ bytesPerDay: BODY.length });
  const { origin, close } = await relayOn({ budget, fetcher: upstreamOf([BODY]) });
  const url = `${origin}/relay/r1---sn-x.googlevideo.com/videoplayback?id=3`;
  const head = { 'cf-connecting-ip': '203.0.113.10' };

  await fetch(url, { headers: head }).then((r) => r.arrayBuffer());
  await new Promise((r) => setTimeout(r, 50));
  const res = await fetch(url, { headers: head });
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /day's worth/);
  close();
});

test('a refused request says why, for how long, and is marked as the relay’s own', async () => {
  const { origin, close } = await relayOn({ budget: createBudget({ requestsPerMinute: 0 }) });
  const res = await fetch(`${origin}/relay/i.ytimg.com/vi/x/default.jpg`);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('x-pitcher-relay'), 'error', 'so the page blames the relay, not YouTube');
  assert.match(res.headers.get('retry-after') ?? '', /^\d+$/);
  assert.match((await res.json()).error, /Too many requests/);
  close();
});

test('a malformed URL is spent budget too, so a flood of them is still limited', async () => {
  const { origin, close } = await relayOn({ budget: createBudget({ requestsPerMinute: 1 }) });
  assert.equal((await fetch(`${origin}/relay/%%%`)).status, 400);
  assert.equal((await fetch(`${origin}/relay/i.ytimg.com/vi/x/default.jpg`)).status, 429);
  close();
});

test('a host the allowlist refuses never reaches the budget’s bytes', async () => {
  const small = createBudget({ requestsPerMinute: 10 });
  const { origin, close } = await relayOn({ budget: small });
  const res = await fetch(`${origin}/relay/evil.example.com/x`, { headers: { 'cf-connecting-ip': '203.0.113.11' } });
  assert.equal(res.status, 403);
  close();
  assert.equal(small.spent(from('203.0.113.11')).bytes, 0, 'refused before a byte is spent');
  assert.equal(small.spent(from('203.0.113.11')).requests, 1, 'but the attempt counts, so a flood is limited');
});

test('a budget of none lets everything through (a LAN-only run)', async () => {
  const { origin, close } = await relayOn({ budget: null });
  const res = await fetch(`${origin}/relay/evil.example.com/x`);
  assert.equal(res.status, 403, 'still the allowlist, just no budget');
  close();
});

// --- which headers reach YouTube ---------------------------------------------------------------

/** What the relay sends upstream for a request with these headers. */
async function sentUpstream(headers) {
  let sent;
  const { origin, close } = await relayOn({
    fetcher: async (_url, init) => {
      sent = init.headers;
      return new Response('ok');
    },
  });
  await (await fetch(`${origin}/relay/www.youtube.com/sw.js_data`, { headers })).text();
  close();
  return sent;
}

test('the headers the page needs come back under their own names', async () => {
  const sent = await sentUpstream({
    'x-relay-user-agent': 'com.google.ios.youtube/20.11.6',
    'x-relay-origin': 'https://www.youtube.com',
    'x-relay-referer': 'https://www.youtube.com/sw.js',
    // As youtubei.js writes it.
    'x-relay-cookie': 'PREF=tz=Europe.Berlin;VISITOR_INFO1_LIVE=abc123;',
  });
  assert.equal(sent.get('user-agent'), 'com.google.ios.youtube/20.11.6');
  assert.equal(sent.get('origin'), 'https://www.youtube.com');
  assert.equal(sent.get('referer'), 'https://www.youtube.com/sw.js');
  assert.equal(sent.get('cookie'), 'PREF=tz=Europe.Berlin; VISITOR_INFO1_LIVE=abc123');
});

test('nobody can send their own login, or any other header, through the relay', async () => {
  const sent = await sentUpstream({
    authorization: 'Bearer theirs',
    'x-relay-authorization': 'SAPISIDHASH theirs',
    'x-relay-x-forwarded-for': '203.0.113.9',
    'x-relay-cookie': 'SID=theirs; SAPISID=theirs; __Secure-3PSID=theirs; PREF=tz=UTC',
  });
  assert.equal(sent.get('authorization'), null);
  assert.equal(sent.get('x-forwarded-for'), null);
  assert.equal(sent.get('cookie'), 'PREF=tz=UTC');
  assert.deepEqual([...sent.keys()].filter((name) => name.startsWith('x-relay-')), []);

  const onlyLogin = await sentUpstream({ 'x-relay-cookie': 'SID=theirs' });
  assert.equal(onlyLogin.get('cookie'), null, 'nothing left, so no cookie header at all');
});
