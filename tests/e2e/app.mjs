// What Folio's browser-test runner needs to know about Pitcher (folio/e2e/README.md). From development/:
//   node folio/e2e/run.mjs pitcher            [--grep words] [--browser webkit]
// Local only, never in CI. YouTube is a stand-in here (`youtube` below): nothing leaves this machine. The analysis
// has its own unit tests (tests/*.test.mjs) and is measured by `npm run eval`.
import assert from 'node:assert/strict';

const VIDEO = 'pitcherTst1';
const SECONDS = 30;

/** A track of its own making: a kick on every beat and an A minor chord, as a WAV file. */
function track({ bpm = 128, seconds = SECONDS, rate = 22050 } = {}) {
  const n = seconds * rate;
  const wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + n * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(n * 2, 40);
  const beat = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const at = i / rate;
    const since = at % beat;
    const kick = Math.sin(2 * Math.PI * (50 * since + 4 * (1 - Math.exp(-since * 30)))) * Math.exp(-since * 14);
    const chord = [220, 261.63, 329.63].reduce((sum, f) => sum + Math.sin(2 * Math.PI * f * at), 0);
    wav.writeInt16LE(Math.round((0.6 * kick + 0.08 * chord) * 32000), 44 + i * 2);
  }
  return wav;
}
const AUDIO = track();
const FILE = { name: 'My loop.wav', mimeType: 'audio/wav', buffer: track({ bpm: 100, seconds: 20 }) };

/**
 * YouTube behind the relay. Each sw.js_data hands out a new visitor (1, 2, 3 …); `refuse(visitor)` says how YouTube
 * treats it: 'bot' (the bot check) or 'tail' (the end of the stream answers 403). `status` is what the player says
 * about the video, `dropSessions` how many sw.js_data requests fail, `hold` a promise the audio waits for.
 */
async function youtube(target, { refuse = () => null, status, dropSessions = 0, hold, dropAudio = 0 } = {}) {
  const said = { visitors: 0, players: [], audio: 0 };
  await target.route('**/relay/**', async (route) => {
    const url = new URL(route.request().url());
    const [, , host, ...rest] = url.pathname.split('/');
    const path = rest.join('/');
    const json = (body) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (path === 'sw.js_data') {
      if (dropSessions-- > 0) return route.abort();
      const device = Array(110).fill(null);
      Object.assign(device, { 0: 'en', 1: 'DE', 3: '192.0.2.1', 13: `visitor-${++said.visitors}`, 16: '2.20261201.00.00', 17: 'Windows', 18: '10.0', 61: ['x'], 79: 'Europe/Berlin', 86: 'Chrome', 87: '125.0.0.0' });
      return route.fulfill({ contentType: 'application/json', body: `)]}'\n${JSON.stringify([[null, null, [[device], 'a-key']]])}` });
    }
    if (path === 'youtubei/v1/player') {
      const { videoId, context } = route.request().postDataJSON();
      const visitor = Number(/visitor-(\d+)/.exec(context.client.visitorData)?.[1] ?? 0);
      said.players.push({ visitor, client: context.client.clientName });
      const refused = refuse(visitor);
      if (refused === 'bot') return json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } });
      if (status) return json({ playabilityStatus: status });
      return json({
        playabilityStatus: { status: 'OK' },
        videoDetails: { videoId, title: `Song ${videoId}`, author: 'The Testers', lengthSeconds: String(SECONDS), channelId: 'UCtest', isLiveContent: false, viewCount: '1', keywords: [], thumbnail: { thumbnails: [] } },
        streamingData: {
          expiresInSeconds: '21540',
          adaptiveFormats: [{ itag: 140, url: `https://rr1.googlevideo.com/videoplayback?visitor=${visitor}&id=${videoId}`, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, averageBitrate: 129000, contentLength: String(AUDIO.length), approxDurationMs: String(SECONDS * 1000), audioQuality: 'AUDIO_QUALITY_MEDIUM', audioSampleRate: '44100', audioChannels: 2 }],
        },
      });
    }
    if (host.endsWith('googlevideo.com')) {
      const [from, to] = url.searchParams.get('range').split('-').map(Number);
      if (refuse(Number(url.searchParams.get('visitor'))) === 'tail' && to >= AUDIO.length - 1) return route.fulfill({ status: 403, body: '' });
      if (to - from > 5000) {
        said.audio++;
        await hold;
        if (dropAudio-- > 0) return route.abort();
      }
      return route.fulfill({ contentType: 'audio/mp4', body: AUDIO.subarray(from, to + 1) });
    }
    if (host === 'i.ytimg.com') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#456"/></svg>' });
    return json({});
  });
  return said;
}

const kept = (page, key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null'), key);
const settings = (page) => page.locator('ewo-settings-button button').first();
const tempo = (page) => page.locator('input.bpm');
const source = (page) => page.locator('.detected input');
const play = (page) => page.locator('button.play');
const playing = (page) => page.locator('button.play.on');
const recentEntry = (n, more = {}) => ({ id: `recentVid0${n}`, title: `Track ${n}`, channel: 'Someone', tempo: 130 + n, shift: 0, mode: 'keep', mult: 1, at: 1_766_000_000_000 - n, ...more });
const deck = (page, ms = 15_000) => page.locator('.deck').waitFor({ timeout: ms });
/** The start screen with a stand-in that behaves as told, and what it was asked. */
async function start(t, how, options = {}) {
  const page = await t.page(options);
  const said = await youtube(page.context(), how);
  await page.goto(t.base);
  return { page, said };
}
const load = async (page, link = `https://youtu.be/${VIDEO}`) => {
  await page.locator('#link-start').fill(link);
  await page.keyboard.press('Enter');
};
/** A track on the deck. */
async function loaded(t, options) {
  const page = await t.page(options);
  await page.goto(`${t.base}/?v=${VIDEO}`);
  await deck(page);
  return page;
}

export default {
  align: ['.bar', '.lead'],
  pages: [
    { name: 'home', path: '/', ready: '#link-start' },
    { name: 'deck', align: 'the waveform runs from edge to edge', path: `/?v=${VIDEO}`, ready: '.deck', offline: false },
  ],
  storage: [
    { key: 'pitcher:prefs', value: { language: 'system', mode: 'keep', kick: false, loopBars: 8, autoMultiple: false, restoreSaved: true, zoom: 2 } },
    {
      key: 'pitcher:recent',
      value: [recentEntry(1), recentEntry(2), recentEntry(3, { mode: 'resample', shift: 1.2, mult: 0.5 })],
      id: (r) => r?.id,
    },
    { key: 'pitcher:theme', value: 'dark' },
  ],
  sheets: [{ name: 'settings', opener: settings }],
  context: (context) => youtube(context),
  tests: {
    'a link opens on the deck, and is remembered': async (t) => {
      const { page } = await start(t);
      await load(page);
      await deck(page);
      assert.match(await page.locator('.track .title').innerText(), new RegExp(`Song ${VIDEO}\\s+The Testers`));
      const found = Number(await source(page).inputValue());
      assert.ok(Math.abs(found - 128) < 0.3, `found ${found} BPM in a track at 128`);
      assert.match(await page.locator('.detected .key b').innerText(), /^Am$/);
      await t.until(() => page.url().includes(`v=${VIDEO}`), 'the address to follow');
      assert.equal((await t.until(async () => (await kept(page, 'pitcher:recent'))?.length === 1 && kept(page, 'pitcher:recent'), 'the recent list'))[0].id, VIDEO);
      await page.reload();
      await deck(page);
    },
    'a visitor YouTube takes for a bot is swapped for a new one': async (t) => {
      const { page, said } = await start(t, { refuse: (v) => (v === 1 ? 'bot' : null) });
      await load(page);
      await deck(page);
      assert.equal(said.visitors, 2);
      // The good one is kept: the next visit asks for no other. (The address follows a moment after the track.)
      await t.until(() => page.url().includes(VIDEO), 'the address');
      await page.reload();
      await deck(page);
      assert.equal(said.visitors, 2);
    },
    'a stream cut at its end is asked for as a new visitor': async (t) => {
      t.quiet(/status of 403/);
      const { page, said } = await start(t, { refuse: (v) => (v < 4 ? 'tail' : null) });
      await load(page);
      await deck(page);
      assert.equal(said.visitors, 4);
    },
    'when YouTube turns everyone down, it says so after four visitors': async (t) => {
      t.quiet(/^console/);
      const { page, said } = await start(t, { refuse: () => 'bot' });
      await load(page);
      assert.match(await page.locator('.error').innerText({ timeout: 10_000 }), /bot check/);
      assert.equal(said.visitors, 4);
    },
    'one dropped request does not break it for good': async (t) => {
      t.quiet(/^console/);
      const { page, said } = await start(t, { dropSessions: 1, refuse: (v) => (v === 0 ? 'bot' : null) });
      await load(page);
      await page.locator('.error').waitFor();
      await page.locator('.error button').click();
      await deck(page);
      assert.equal(said.visitors, 1);
      assert.ok(said.players.every((p) => p.visitor > 0), 'asked as a made-up visitor');
    },
    'a dropped piece of the audio is asked for again': async (t) => {
      const { page } = await start(t, { dropAudio: 1 });
      t.quiet(/Failed to load resource/);
      await load(page);
      await deck(page);
    },
    'a video that cannot be loaded says why, in both languages': async (t) => {
      t.quiet(/^console/);
      for (const [lang, status, words] of [
        ['en', { status: 'LOGIN_REQUIRED', reason: 'This is a private video' }, /private/],
        ['de', { status: 'LOGIN_REQUIRED', reason: 'This is a private video' }, /privat/],
        ['en', { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' }, /age-restricted/],
        ['en', { status: 'UNPLAYABLE', reason: 'The uploader has not made this video available in your country' }, /server’s country/],
      ]) {
        const { page } = await start(t, { status }, { lang });
        await load(page);
        assert.match(await page.locator('.error span').innerText({ timeout: 8000 }), words);
      }
    },
    'what is not a link says so and changes nothing': async (t) => {
      const { page } = await start(t);
      await load(page, 'https://example.com/a-song');
      await page.locator('ewo-toaster').getByText('That isn’t a YouTube link.').waitFor();
      assert.equal(await page.locator('#link-start').inputValue(), 'https://example.com/a-song');
    },
    'cancel stops the loading, and a slow old one never comes back': async (t) => {
      let go;
      const { page } = await start(t, { hold: new Promise((r) => (go = r)) });
      await load(page);
      await page.locator('.loading .btn').click({ timeout: 8000 });
      await page.locator('#link-start').waitFor();
      go();
      await page.waitForTimeout(1200);
      assert.equal(await page.locator('.deck').count(), 0);
    },
    'a file plays without YouTube, and takes the last video out of the address': async (t) => {
      const page = await loaded(t);
      await t.until(() => page.url().includes('bpm='), 'the address of the video');
      await page.locator('header input[type=file]').setInputFiles(FILE);
      await t.until(async () => (await page.locator('.track .title').innerText()).includes('My loop'), 'the file on the deck', 15_000);
      assert.ok(Math.abs(Number(await source(page).inputValue()) - 100) < 0.3);
      await t.until(() => !page.url().includes(VIDEO), 'the address to let go of the video');
    },
    'a file that is no audio says so, and the track on the deck is a way back': async (t) => {
      t.quiet(/^console/);
      const page = await loaded(t);
      await page.locator('header input[type=file]').setInputFiles({ name: 'notes.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not a song') });
      await page.locator('.error').waitFor({ timeout: 8000 });
      await t.until(async () => page.locator('.error').getByRole('button').count().then((n) => n > 1), 'a way back to the track');
      await page.locator('.error').getByRole('button').last().click();
      await deck(page);
      assert.match(await page.locator('.track .title').innerText(), new RegExp(VIDEO));
    },
    'the tempo field: Enter sets it, Escape and a look leave it alone': async (t) => {
      const page = await loaded(t);
      await tempo(page).fill('140,5');
      await page.keyboard.press('Enter');
      assert.equal(await tempo(page).inputValue(), '140.5');
      await tempo(page).fill('90');
      await page.keyboard.press('Escape');
      assert.equal(await tempo(page).inputValue(), '140.5', 'Escape set the tempo');
      await tempo(page).fill('nonsense');
      await page.keyboard.press('Enter');
      assert.equal(await tempo(page).inputValue(), '140.5');
      await source(page).fill('99');
      await page.keyboard.press('Escape');
      assert.notEqual(await source(page).inputValue(), '99.0', 'Escape set the source tempo');
      // A tempo between two tenths survives being looked at.
      await page.locator('button.reset').click();
      await page.locator('.key .step, .row .step').last().click();
      await page.keyboard.press('r');
      await page.keyboard.press('ArrowUp');
      const exact = async () => new URL(page.url()).searchParams.get('bpm');
      await page.waitForTimeout(600);
      const before = await exact();
      assert.match(before, /\.\d\d$/, `${before} is no test`);
      await tempo(page).focus();
      await tempo(page).blur();
      await page.waitForTimeout(600);
      assert.equal(await exact(), before);
    },
    'play, pause, loop, reset and copy': async (t) => {
      const page = await loaded(t);
      const clock = () => page.locator('.time').innerText();
      await play(page).click();
      await playing(page).waitFor();
      await t.until(async () => (await clock()) !== '0:00', 'the clock to move');
      await page.keyboard.press(' ');
      await t.until(async () => !(await playing(page).count()), 'the pause');
      const at = await clock();
      await page.waitForTimeout(700);
      assert.equal(await clock(), at);
      await page.keyboard.press('l');
      assert.equal(await page.locator('.tb[aria-pressed]').getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('Shift+ArrowRight');
      const moved = Number(await tempo(page).inputValue());
      assert.ok(moved > 128.5, `${moved}`);
      await page.locator('button.reset').click();
      assert.equal(await tempo(page).inputValue(), await source(page).inputValue());
      assert.ok(await page.locator('button.reset').isDisabled());
    },
    'with the keyboard, Space presses the button that has the focus': async (t) => {
      const page = await loaded(t);
      await page.keyboard.press('Tab');
      await page.locator('.tb[aria-pressed]').focus();
      await page.keyboard.press(' ');
      assert.equal(await page.locator('.tb[aria-pressed]').getAttribute('aria-pressed'), 'true', 'Loop was not pressed');
      assert.equal(await playing(page).count(), 0, 'it played instead');
      await page.locator('button.hold').focus();
      await page.keyboard.down(' ');
      await page.locator('.is-orig').waitFor({ timeout: 2000 });
      assert.equal(await playing(page).count(), 0, 'holding Original also pressed play');
      await page.keyboard.up(' ');
      assert.equal(await page.locator('.is-orig').count(), 0);
      await play(page).focus();
      await page.keyboard.press(' ');
      await playing(page).waitFor({ timeout: 2000 });
    },
    'after a click in Settings, Space still means play': async (t) => {
      const page = await loaded(t);
      await settings(page).click();
      await page.locator('ewo-sheet[open]').waitFor();
      await page.keyboard.press('Escape');
      await t.until(async () => !(await page.locator('ewo-sheet[open]').count()), 'Settings to close');
      await t.still(page);
      await page.keyboard.press(' ');
      await playing(page).waitFor({ timeout: 2000 });
      assert.equal(await page.locator('ewo-sheet[open]').count(), 0);
    },
    'a key held down is one press': async (t) => {
      const page = await loaded(t);
      for (let i = 0; i < 4; i++) await page.keyboard.down('l');
      await page.keyboard.up('l');
      assert.equal(await page.locator('.tb[aria-pressed]').getAttribute('aria-pressed'), 'true');
      const before = Number(await tempo(page).inputValue());
      for (let i = 0; i < 4; i++) await page.keyboard.down('ArrowRight');
      await page.keyboard.up('ArrowRight');
      assert.ok(Math.abs(Number(await tempo(page).inputValue()) - before - 0.4) < 0.11, 'the arrows go on while held');
    },
    'the original ends when the window loses the key': async (t) => {
      const page = await loaded(t);
      await page.keyboard.down('o');
      await page.locator('.is-orig').waitFor();
      await page.evaluate(() => dispatchEvent(new Event('blur')));
      await t.until(async () => !(await page.locator('.is-orig').count()), 'the original to end');
    },
    'a recent track opens, and can be forgotten': async (t) => {
      const page = await t.page({ storage: { 'pitcher:recent': JSON.stringify([recentEntry(1), recentEntry(2)]) } });
      await page.goto(t.base);
      await page.locator('.recent .forget').first().click();
      await t.until(async () => (await kept(page, 'pitcher:recent')).length === 1, 'the list to shrink');
      await page.locator('.recent .open').click();
      await deck(page);
      assert.match(await page.locator('.track .title').innerText(), /recentVid02/);
    },
    'damaged recent tracks still open with their saved settings': async (t) => {
      const wrong = [];
      for (const [what, more] of Object.entries({ 'no tempo': { tempo: null }, 'a tempo in words': { tempo: 'fast' }, 'a strange mode': { mode: 'x' }, 'a strange reading': { mult: 7 }, 'a shift in words': { shift: 'up' } })) {
        const page = await t.page({ storage: { 'pitcher:prefs': JSON.stringify({ restoreSaved: true }), 'pitcher:recent': JSON.stringify([recentEntry(1, more)]) } });
        await page.goto(t.base);
        await page.locator('.recent .open').click({ timeout: 3000 }).catch(() => wrong.push(`${what}: not in the list`));
        await deck(page, 8000).catch(() => wrong.push(`${what}: doesn't open`));
        const shown = await page.locator('main, .start').innerText();
        if (/NaN|undefined|null/.test(shown)) wrong.push(`${what}: ${/.*(NaN|undefined|null).*/.exec(shown)[0]}`);
        if (!(await page.locator('[role=radio][aria-checked=true]').count())) wrong.push(`${what}: neither Keep key nor Resample`);
      }
      assert.ok(!wrong.length, wrong.join('\n'));
    },
    'two tabs keep each other’s recent tracks': async (t) => {
      const { page: one } = await start(t);
      const two = await one.context().newPage();
      await two.goto(t.base);
      await two.locator('#link-start').waitFor();
      await load(one);
      await deck(one);
      await t.until(async () => (await kept(one, 'pitcher:recent')).length === 1, 'the first tab to remember');
      await load(two, 'https://youtu.be/pitcherTst2');
      await deck(two);
      await t.until(async () => (await kept(two, 'pitcher:recent')).some((r) => r.id === 'pitcherTst2'), 'the second tab to remember');
      assert.deepEqual((await kept(one, 'pitcher:recent')).map((r) => r.id).sort(), ['pitcherTst1', 'pitcherTst2']);
    },
    'after a deploy, an open page that misses its files says to reload': async (t) => {
      t.quiet(/^console/);
      for (const file of ['worker', 'SignalsmithStretch', 'extract']) {
        const { page } = await start(t);
        let gone = 0;
        await page.context().route(`**/assets/${file}-*.js`, (r) => (gone++, r.fulfill({ status: 404, body: 'Not found' })));
        if (file === 'extract') await load(page);
        else await page.locator('.file input').setInputFiles(FILE);
        const said = await page.locator('.error span').innerText({ timeout: 10_000 });
        assert.ok(gone, `no request for ${file}-*.js`);
        assert.match(said, /just updated/, file);
      }
    },
    'a YouTube path on this host becomes our own address': async (t) => {
      const page = await t.page();
      await page.goto(`${t.base}/watch?v=${VIDEO}&t=30`);
      await deck(page);
      assert.equal(new URL(page.url()).pathname, '/');
    },
    'the bigger things keep out of the way of Settings on a phone': async (t) => {
      const page = await loaded(t, t.PHONE);
      await settings(page).tap();
      await page.locator('ewo-sheet[open]').waitFor();
    },
  },
};
