/**
 * The API client's retry rule.
 *
 * A read may be sent again after any transient failure, and so may a save,
 * because the server treats an identical save as the same memory. Any other
 * request that changes or costs something is sent again only when the server
 * cannot have acted on the first one: the connection was never made, the
 * connection was reset at once (a kept-alive connection the server had already
 * closed), or the answer was 429 or 503. After a timeout, a connection lost
 * later on, or a 500, 502 or 504 the outcome is unknown, and the caller gets
 * the error instead of a second execution.
 *
 * Nothing here touches the real API or ~/.cogmemai: the API is a mock on
 * 127.0.0.1, the key is fake, and api.js and storage-cloud.js read and write
 * no files.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';

const BUILD = new URL('../build/', import.meta.url);

let server;
let port = 0;
let api;
let cloud;
let hits = [];
let answer = () => ({ status: 200, body: '{}' });

const listen = () => new Promise((resolve) => {
  server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', async () => {
      const n = hits.push({ method: req.method, path: req.url.split('?')[0], body: data });
      const a = await answer(n, req);
      if (a.drop !== undefined) {
        // No answer: the connection is cut after `drop` milliseconds.
        setTimeout(() => req.socket.destroy(), a.drop);
        return;
      }
      res.writeHead(a.status, { 'Content-Type': a.type || 'application/json', ...(a.headers || {}) });
      res.end(a.body ?? '{}');
    });
  });
  server.listen(port, '127.0.0.1', resolve);
});

before(async () => {
  // Reserve a port, so the API can be "down" (nothing listening) and come back on the same address.
  const probe = createTcp();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  port = probe.address().port;
  await new Promise((r) => probe.close(r));
  process.env.COGMEMAI_API_URL = `http://127.0.0.1:${port}`;
  process.env.COGMEMAI_API_KEY = 'cm_test';
  process.env.COGMEMAI_MODE = 'cloud';
  ({ api } = await import(new URL('api.js', BUILD).href));
  const { CloudStorage } = await import(new URL('storage-cloud.js', BUILD).href);
  cloud = new CloudStorage();
  await listen();
});
after(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

const reset = (fn) => { hits = []; answer = fn; };
const json = (status, obj, headers) => ({ status, body: JSON.stringify(obj), headers });
const failOnce = (first) => (n) => (n === 1 ? first : json(200, { ok: true }));
const importOne = () => cloud.importMemories({ memories: [{ content: 'one memory' }] });

// Every tool call that writes, or that makes the server spend on a model. Saves are covered on their own below.
const WRITES = [
  ['import', importOne],
  ['extract', () => cloud.extractMemories({ user_message: 'hello there' })],
  ['ingest', () => cloud.ingestDocument({ text: 'a document to ingest' })],
  ['session-summary', () => cloud.saveSessionSummary({ summary: 'what happened today' })],
  ['intent', () => cloud.setIntent({ project_id: 'p', content: 'what this project is for' })],
  ['consolidate', () => cloud.consolidateMemories({ project_id: 'p' })],
  ['generate-skills', () => cloud.generateSkills({})],
  ['extract-principles', () => cloud.extractPrinciples({})],
  ['feedback', () => cloud.feedbackMemory({ memory_id: 1, signal: 'useful' })],
  ['bulk-delete', () => cloud.bulkDelete([1, 2])],
  ['bulk-update', () => cloud.bulkUpdate([{ memory_id: 1, importance: 9 }])],
  ['memory/1 (PATCH)', () => cloud.updateMemory(1, { content: 'changed' })],
  ['memory/1 (DELETE)', () => cloud.deleteMemory(1)],
  ['guard-check', () => cloud.guardCheck({ action: 'delete the build folder' })],
  ['intent-check', () => cloud.intentCheck({ project_id: 'p', work: 'did the thing' })],
];

for (const status of [500, 502, 504]) {
  test(`a write answered ${status} is not sent a second time`, async () => {
    for (const [name, call] of WRITES) {
      reset(failOnce(json(status, { error: 'mock: failed after the work was done' })));
      await assert.rejects(call(), undefined, name);
      assert.equal(hits.length, 1, `${name}: one request, not ${hits.length}`);
    }
  });
}

test('a write that times out is not sent a second time', async () => {
  reset(() => new Promise((r) => setTimeout(() => r(json(200, { ok: true })), 700)));
  await assert.rejects(api('/cogmemai/extract', 'POST', { user_message: 'hello there' }, 200), /timed out/);
  await assert.rejects(api('/cogmemai/memory/7', 'DELETE', undefined, 200), /timed out/);
  await new Promise((r) => setTimeout(r, 800));
  assert.deepEqual(hits.map((h) => h.method), ['POST', 'DELETE']);
});

test('a save is still retried: the server treats an identical save as the same memory', async () => {
  for (const status of [500, 502, 504]) {
    reset(failOnce(json(status, { error: 'mock' })));
    assert.deepEqual(await cloud.saveMemory({ content: 'a memory', subject: 's' }), { ok: true });
    assert.equal(hits.length, 2, `save after ${status}`);
    assert.equal(hits[0].body, hits[1].body, 'the retry is byte for byte the same request');
  }
});

test('a write the server turned away (429, 503) is tried again', async () => {
  reset(failOnce(json(503, { error: 'busy' })));
  assert.deepEqual(await importOne(), { ok: true });
  assert.equal(hits.length, 2);
  reset(failOnce(json(429, { error: 'slow down' }, { 'Retry-After': '1' })));
  const t0 = Date.now();
  assert.deepEqual(await cloud.setIntent({ project_id: 'p', content: 'what this project is for' }), { ok: true });
  assert.equal(hits.length, 2);
  assert.ok(Date.now() - t0 >= 900, 'Retry-After is honoured');
});

test('a Retry-After longer than the client will wait ends the attempt with the answer the server gave', async () => {
  reset(() => json(429, { error: 'monthly limit reached' }, { 'Retry-After': '3600' }));
  await assert.rejects(cloud.saveMemory({ content: 'a memory' }), /monthly limit reached/);
  assert.equal(hits.length, 1);
  await assert.rejects(cloud.extractMemories({ user_message: 'hello there' }), /monthly limit reached/);
  assert.equal(hits.length, 2);
});

test('a write whose connection is reset at once is tried again', async () => {
  // What a request sees when it lands on a kept-alive connection the server no longer has.
  reset((n) => (n === 1 ? { drop: 0 } : json(200, { ok: true })));
  assert.deepEqual(await importOne(), { ok: true });
  assert.equal(hits.length, 2);
});

test('a write whose connection is lost after a long wait is not sent a second time', async () => {
  reset((n) => (n === 1 ? { drop: 1500 } : json(200, { ok: true })));
  await assert.rejects(importOne());
  assert.equal(hits.length, 1);
});

test('a write that lands on an idle connection the server has dropped still goes through, once', async () => {
  reset(() => json(200, { ok: true }));
  // Leave idle connections in the client's pool, then have the server drop them while it keeps listening.
  await cloud.getProjectContext({ project_id: 'p' });
  await importOne();
  await cloud.extractMemories({ user_message: 'hello there' });
  server.closeAllConnections();
  hits = [];
  assert.deepEqual(await importOne(), { ok: true });
  assert.equal(hits.length, 1, 'the server ran it once');
});

test('reads are still retried on every transient failure, GET or POST', async () => {
  for (const status of [500, 502, 503, 504]) {
    reset(failOnce(json(status, { error: 'mock' })));
    assert.deepEqual(await cloud.getProjectContext({ project_id: 'p' }), { ok: true });
    assert.equal(hits.length, 2, `GET context after ${status}`);
    reset(failOnce(json(status, { error: 'mock' })));
    assert.deepEqual(await cloud.recallMemories({ query: 'anything' }), { ok: true });
    assert.equal(hits.length, 2, `POST recall after ${status}`);
    reset(failOnce(json(status, { error: 'mock' })));
    assert.deepEqual(await cloud.smartRecall({ message: 'anything' }), { ok: true });
    assert.equal(hits.length, 2, `POST smart-recall after ${status}`);
  }
  reset((n) => (n === 1 ? new Promise((r) => setTimeout(() => r(json(200, {})), 700)) : json(200, { ok: true })));
  assert.deepEqual(await api('/cogmemai/context', 'GET', { project_id: 'p' }, 200), { ok: true });
  assert.equal(hits.length, 2, 'a read that timed out is sent again');
});

test('an HTML error page is never retried, for any method', async () => {
  reset(() => ({ status: 504, type: 'text/html', body: '<!DOCTYPE html><html><body>504</body></html>' }));
  await assert.rejects(cloud.getProjectContext({ project_id: 'p' }), /returned HTML/);
  await assert.rejects(cloud.saveMemory({ content: 'a memory' }), /returned HTML/);
  await assert.rejects(importOne(), /returned HTML/);
  assert.equal(hits.length, 3);
});

test('a write is tried again when the connection was refused, because nothing was sent', async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  reset(() => json(200, { ok: true }));
  const back = new Promise((r) => setTimeout(() => listen().then(r), 250)); // back before the first retry (500 ms or more)
  try {
    assert.deepEqual(await importOne(), { ok: true });
    assert.equal(hits.length, 1, 'the server saw the request once');
  } finally {
    await back; // so after() always has a listening server to close
  }
});
