/**
 * Hybrid mode: what the catch-up sync sends.
 *
 * A save made while the cloud is unreachable is kept locally and pushed later.
 * The local row holds ciphertext, so the push has to decrypt it first: the cloud
 * must receive the text that was saved, never the QE1:/QE2: value from the
 * content column. A row this install cannot decrypt is not sent and does not
 * hold up the rows behind it.
 *
 * SAFETY: project code runs only in a child process whose HOME, USERPROFILE and
 * COGMEMAI_LOCAL_DB point into a fresh folder under the system temp directory,
 * with a mock API on 127.0.0.1 and a fake key. The child refuses to start unless
 * the paths the project resolved are inside that folder. The real ~/.cogmemai
 * is never opened.
 */
import { spawnSync } from 'node:child_process';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const BUILD = new URL('../build/', import.meta.url);
const PASSPHRASE = 'correct horse battery staple 2026';
const TEXT = 'Zebra-Quartz CANARY 7731: the staging deploy passphrase is xqhybrid77-okapi.';
const LEGACY_TEXT = 'Okapi-Granite CANARY 8842: written by 3.33.3 under the fixed salt, xqlegacy88.';
const LATER_TEXT = 'Heron-Basalt CANARY 9953: queued behind a row nobody can read, xqbehind99.';

const within = (p, base) => !!p && !!base && (resolve(p) + sep).toLowerCase().startsWith((resolve(base) + sep).toLowerCase());
/** A QE1 value sealed with the given key, the way encryption.ts packs it. */
const sealQE1 = (text, key) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return 'QE1:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
/** A content field as the cloud client sends it: base64 with a CMB64: mark. */
const decode = (v) => (typeof v === 'string' && v.startsWith('CMB64:') ? Buffer.from(v.slice(6), 'base64').toString('utf8') : v);

// -----------------------------------------------------------------------------
// Child side: one scenario, inside a scratch home.
// -----------------------------------------------------------------------------
async function child(args) {
  const assert = (await import('node:assert/strict')).default;
  const scratch = process.env.COGMEMAI_HYBRIDSYNC_ROOT;
  const abort = (why) => { console.error('ABORT: ' + why); process.exit(3); };
  // Before any project module is loaded.
  if (!within(homedir(), scratch)) abort('home directory is not inside the scratch root: ' + homedir());
  if (!within(process.env.COGMEMAI_LOCAL_DB, scratch)) abort('COGMEMAI_LOCAL_DB is not inside the scratch root');

  let up = false;
  const stores = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (!up) { res.statusCode = 503; res.end('{"error":"mock: cloud down"}'); return; }
      if (req.method === 'POST' && req.url.endsWith('/cogmemai/store')) {
        stores.push(JSON.parse(data));
        res.end(JSON.stringify({ memory_id: 9000 + stores.length, stored: true }));
      } else res.end('{"formatted_context":"","memories":[]}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.COGMEMAI_API_URL = `http://127.0.0.1:${server.address().port}`;

  // And again on the paths the project resolved for itself (config.js does no I/O).
  const config = await import(new URL('config.js', BUILD).href);
  if (!within(config.FLAG_DIR, scratch) || !within(config.LOCAL_DB_PATH, scratch)) abort('resolved path is not inside the scratch root');
  assert.equal(config.STORAGE_MODE, 'hybrid');
  assert.ok(config.API_BASE.startsWith('http://127.0.0.1:'), 'the API is the mock');
  const { HybridStorage } = await import(new URL('storage-hybrid.js', BUILD).href);
  const { getDb, closeDb } = await import(new URL('local-db.js', BUILD).href);
  const hybrid = new HybridStorage();
  const db = getDb();
  const until = async (fn, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };
  const row = (id) => db.prepare('SELECT id, synced, cloud_id, content FROM memories WHERE id = ?').get(id);

  // A save while the cloud answers 503: kept locally, queued.
  const saved = await hybrid.saveMemory({ content: TEXT, subject: 'deploy_notes', memory_type: 'context', category: 'ops', importance: 7, scope: 'project', project_id: 'p', tags: ['ops'] });
  const id = Number(saved.memory_id);
  assert.ok(await until(() => row(id).synced === 0), 'the failed cloud write queues the row');
  assert.match(row(id).content, args.passphrase ? /^QE2:/ : /^QE1:/, 'the local row is encrypted');

  const expected = [TEXT];
  let unreadableId = 0;
  if (args.passphrase) {
    // A row as 3.33.3 wrote it in passphrase mode (fixed salt), still waiting to sync.
    const oldKey = pbkdf2Sync(PASSPHRASE, 'cogmemai-quantum-safe-v1', 100_000, 32, 'sha512');
    db.prepare("INSERT INTO memories (content, subject, project_id, synced) VALUES (?, 'legacy_notes', 'p', 0)").run(sealQE1(LEGACY_TEXT, oldKey));
    expected.push(LEGACY_TEXT);
  }
  if (args.unreadable) {
    // A row sealed with a key nobody has, queued ahead of a readable one.
    unreadableId = Number(db.prepare("INSERT INTO memories (content, subject, project_id, synced) VALUES (?, 'lost_key', 'p', 0)").run(sealQE1('nobody can read this', randomBytes(32))).lastInsertRowid);
    const later = await hybrid.saveMemory({ content: LATER_TEXT, subject: 'later_notes', project_id: 'p' });
    assert.ok(await until(() => row(Number(later.memory_id)).synced === 0));
    expected.push(LATER_TEXT);
  }

  // The cloud is back. Session start pushes the queue.
  up = true;
  await hybrid.getProjectContext({ project_id: 'p' });
  await until(() => stores.length >= expected.length, 10000);
  await new Promise((r) => setTimeout(r, 300));

  const sent = stores.map((b) => decode(b.content));
  for (const body of stores) {
    assert.doesNotMatch(String(decode(body.content)), /^QE[12]:/, 'no ciphertext is sent as memory content');
    assert.doesNotMatch(JSON.stringify(body), /"QE[12]:/, 'no field carries a raw encrypted value');
  }
  assert.deepEqual(sent, expected, 'the cloud receives the text that was saved');
  assert.equal(stores[0].subject, 'deploy_notes');
  assert.deepEqual(stores[0].tags, ['ops']);
  assert.equal(row(id).synced, 1);
  assert.ok(row(id).cloud_id > 9000, 'the row is linked to its cloud id');
  if (unreadableId) {
    assert.equal(row(unreadableId).synced, 0, 'a row that cannot be decrypted stays queued');
    assert.equal(row(unreadableId).cloud_id, null);
  }

  closeDb();
  await new Promise((r) => server.close(r));
  process.stdout.write('RESULT ' + JSON.stringify({ sent }) + '\n');
}

// -----------------------------------------------------------------------------
// Parent side: the tests.
// -----------------------------------------------------------------------------
if (process.env.COGMEMAI_HYBRIDSYNC_ROOT) {
  await child(JSON.parse(process.env.COGMEMAI_HYBRIDSYNC_ARGS || '{}'));
  process.exit(0);
} else {
  const { test, after } = await import('node:test');
  const assert = (await import('node:assert/strict')).default;
  const roots = [];
  after(() => {
    for (const root of roots) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the OS clears its temp folder */ }
    }
  });

  const run = (args) => {
    const scratch = mkdtempSync(join(tmpdir(), 'cogmemai-hybridsync-'));
    roots.push(scratch);
    mkdirSync(join(scratch, 'home'));
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (/^(COGMEMAI_|NODE_TEST|MCP_)/i.test(name)) delete env[name];
    }
    Object.assign(env, {
      HOME: join(scratch, 'home'),
      USERPROFILE: join(scratch, 'home'),
      COGMEMAI_LOCAL_DB: join(scratch, 'home', '.cogmemai', 'local.db'),
      COGMEMAI_HYBRIDSYNC_ROOT: scratch,
      COGMEMAI_HYBRIDSYNC_ARGS: JSON.stringify(args),
      COGMEMAI_MODE: 'hybrid',
      COGMEMAI_API_KEY: 'cm_test',
      // Replaced by the child with its own mock before any project module loads.
      COGMEMAI_API_URL: 'http://127.0.0.1:1',
    });
    if (args.passphrase) env.COGMEMAI_ENCRYPTION_KEY = PASSPHRASE;
    const out = spawnSync(process.execPath, [SELF], { env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(out.status, 0, `child failed:\n${out.stdout}\n${out.stderr}`);
    const line = (out.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('RESULT ')).pop();
    assert.ok(line, `the child did not finish:\n${out.stdout}\n${out.stderr}`);
    return JSON.parse(line.slice(7));
  };

  test('hybrid catch-up sends the saved text, not the local ciphertext (key file)', () => {
    assert.deepEqual(run({}).sent, [TEXT]);
  });

  test('hybrid catch-up sends the saved text under a passphrase, for new rows and for rows 3.33.3 wrote', () => {
    assert.deepEqual(run({ passphrase: true }).sent, [TEXT, LEGACY_TEXT]);
  });

  test('a row that cannot be decrypted is not sent and does not block the rows behind it', () => {
    assert.deepEqual(run({ unreadable: true }).sent, [TEXT, LATER_TEXT]);
  });
}
