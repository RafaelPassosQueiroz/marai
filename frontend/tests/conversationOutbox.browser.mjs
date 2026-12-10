// Real Chromium/IndexedDB integration; all provider/API traffic is mocked.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.MARAI_PLAYWRIGHT_MODULE || join(process.env.USERPROFILE,
  '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'));
const server = await createServer({ root: resolve('frontend'), configFile: false,
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
  plugins: [{ name: 'isolated-outbox-page', configureServer(vite) {
    vite.middlewares.use((req, res, next) => {
      if (!req.url.startsWith('/__outbox-test')) return next();
      res.setHeader('Content-Type', 'text/html'); res.end('<html><body>Local outbox test</body></html>');
    });
  } }] });
await server.listen();
const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
let browser;
let requests = 0, generated = 0, offline = false, loseResponse = false;
const receipts = new Map();
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext();
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    requests++;
    if (offline) return route.abort();
    const body = route.request().postDataJSON();
    if (!receipts.has(body.request_id)) {
      generated++;
      receipts.set(body.request_id, { id: 'conversation', owner_id: 'owner', async_conversation: true,
        version: generated, persisted_version: 0, messages: [{ id: 'reply-' + generated, content: 'Hello' }] });
    }
    if (loseResponse) { loseResponse = false; return route.fulfill({ status: 200, contentType: 'application/json', body: '{' }); }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(receipts.get(body.request_id)) });
  });
  const a = await context.newPage(), b = await context.newPage();
  async function initialize(page) {
    await page.goto(origin + '/__outbox-test');
    await page.evaluate(async () => { window.outbox = await import('/src/services/conversationOutbox.ts'); });
  }
  await initialize(a); await initialize(b);
  console.log('Real browser and isolated local page ready.');
  const recording = await a.evaluate(async () => {
    const audio = new AudioContext();
    const source = audio.createOscillator(), output = audio.createMediaStreamDestination();
    source.connect(output); source.start(); await audio.resume();
    try {
      const recorder = new MediaRecorder(output.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 64000 });
      const chunks = [];
      recorder.ondataavailable = event => chunks.push(event.data);
      const stopped = new Promise(done => { recorder.onstop = done; });
      recorder.start(); await new Promise(done => setTimeout(done, 1100)); recorder.stop(); await stopped;
      const buffer = await new Blob(chunks).arrayBuffer();
      const decoded = await audio.decodeAudioData(buffer.slice(0));
      return { bytes: [...new Uint8Array(buffer)], duration: decoded.duration };
    } finally { source.stop(); output.stream.getTracks().forEach(track => track.stop()); await audio.close(); }
  });
  const clip = join(mkdtempSync(join(tmpdir(), 'marai-synthetic-opus-')), 'tone.webm');
  writeFileSync(clip, Buffer.from(recording.bytes));
  const duration = Number(execFileSync(resolve('.venv/Scripts/python.exe'), ['-c',
    'import sys; sys.path.insert(0,"backend"); from app.services.audio_input import webm_duration; print(webm_duration(open(sys.argv[1],"rb").read()))', clip], { encoding: 'utf8' }).trim());
  assert.ok(duration > 0 && Math.abs(duration - recording.duration) < 0.05,
    `WebM timestamps (${duration}) must agree with decoded audio (${recording.duration})`);
  await a.evaluate(async () => {
    const turn = window.outbox.makeTurn('owner', 'conversation', 'saved-request-001', 'message', 'Hello', 0);
    await window.outbox.putTurn(turn);
  });
  assert.equal(await b.evaluate(async () => (await window.outbox.pendingTurns('owner', 'conversation')).length), 1);
  assert.equal(await b.evaluate(async () => (await window.outbox.pendingTurns('another-owner', 'conversation')).length), 0);
  // Hold the browser lock in one tab. The other must fail fast, not queue forever.
  await a.evaluate(() => { window.releaseLock = null; window.locked = window.outbox.withConversationLock('owner', 'conversation', () =>
    new Promise(resolve => { window.releaseLock = resolve; })); });
  await a.waitForFunction(() => typeof window.releaseLock === 'function');
  const blocked = await b.evaluate(async () => {
    try { await window.outbox.withConversationLock('owner', 'conversation', async () => true); }
    catch (error) { return error.status; }
  });
  assert.equal(blocked, 409);
  await a.evaluate(async () => { window.releaseLock(); await window.locked; });
  offline = true;
  assert.equal(await a.evaluate(async () => {
    const [turn] = await window.outbox.pendingTurns('owner', 'conversation');
    try { await window.outbox.deliverTurn(turn, new AbortController().signal, 3000); }
    catch (error) { return error.retryable; }
  }), true);
  await initialize(a);
  assert.equal(await a.evaluate(async () => (await window.outbox.pendingTurns('owner', 'conversation'))[0].text), 'Hello');
  offline = false; loseResponse = true;
  await a.evaluate(async () => {
    const [turn] = await window.outbox.pendingTurns('owner', 'conversation');
    try { await window.outbox.deliverTurn(turn, new AbortController().signal, 3000); } catch {}
  });
  assert.equal(generated, 1);
  const result = await b.evaluate(async () => {
    const [turn] = await window.outbox.pendingTurns('owner', 'conversation');
    return window.outbox.deliverTurn(turn, new AbortController().signal, 3000);
  });
  assert.equal(result.version, 1); assert.equal(generated, 1);
  await a.waitForFunction(async () => (await window.outbox.pendingTurns('owner', 'conversation'))[0]?.result?.version === 1);
  await a.evaluate(async () => {
    // A stale write cannot undo the completed receipt.
    await window.outbox.putTurn(window.outbox.makeTurn('owner', 'conversation', 'saved-request-001', 'message', 'Hello', 0));
    await window.outbox.acknowledgeTurns('owner', 'conversation', 0);
  });
  assert.equal(await a.evaluate(async () => (await window.outbox.pendingTurns('owner', 'conversation'))[0].result.version), 1);
  await a.evaluate(async () => { await window.outbox.acknowledgeTurns('owner', 'conversation', 1); });
  assert.equal(await b.evaluate(async () => (await window.outbox.pendingTurns('owner', 'conversation')).length), 0);
  await a.evaluate(async () => {
    const blob = new Blob(['actual-test-audio'], { type: 'audio/webm' });
    await window.outbox.putTurn(window.outbox.makeTurn('owner', 'conversation', 'audio-request-002', 'message', '', 1, blob));
    await window.outbox.acknowledgeTurns('owner', 'conversation', 999);
  });
  await initialize(a);
  assert.equal(await a.evaluate(async () => (await window.outbox.pendingTurns('owner', 'conversation'))[0].audio.text()), 'actual-test-audio');
  // Exercise the atomic IndexedDB lease fallback too.
  await a.evaluate(() => Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }));
  await b.evaluate(() => Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }));
  await a.evaluate(() => { window.releaseLock = null; window.locked = window.outbox.withConversationLock('owner', 'conversation', () =>
    new Promise(resolve => { window.releaseLock = resolve; })); });
  await a.waitForFunction(() => typeof window.releaseLock === 'function');
  assert.equal(await b.evaluate(async () => {
    try { await window.outbox.withConversationLock('owner', 'conversation', async () => true); }
    catch (error) { return error.status; }
  }), 409);
  await a.evaluate(async () => { window.releaseLock(); await window.locked; });
  console.log(JSON.stringify({ browser: 'Chromium', realIndexedDB: true, checks: 14, actualWebmDuration: duration,
    generated, requests, isolation: true, duplicateGeneration: 0, reloadRecovery: true, lockFallback: true }));
} finally { await browser?.close(); await server.close(); }
