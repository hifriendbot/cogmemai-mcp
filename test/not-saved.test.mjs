/**
 * A save the server answers with 200 and {stored: false} is not a save, and it
 * is not sent again: in the tools, in the hooks and in hybrid mode.
 *
 * SAFETY: the home folder and the local database are in a fresh temp folder
 * before any project module is loaded, the API is a stand-in on 127.0.0.1 and
 * the key is fake.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'index.js');
const home = mkdtempSync(join(tmpdir(), 'cogmemai-not-saved-'));
const flagDir = join(home, '.cogmemai');
mkdirSync(flagDir);

const MESSAGE = "Not saved: this contains a word or phrase on the account owner's never-store list.";
const REFUSED = { stored: false, blocked: true, reason: 'never_store', message: MESSAGE };
const decode = (v) => (typeof v === 'string' && v.startsWith('CMB64:') ? Buffer.from(v.slice(6), 'base64').toString('utf8') : v || '');

let calls = [];
let up = true;
const server = createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    const body = data ? JSON.parse(data) : {};
    const path = req.url.split('?')[0].replace('/cogmemai/', '');
    calls.push({ method: req.method, path, body });
    const refused = /falcon/i.test(decode(body.content) + decode(body.summary));
    const answer = (status, json) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(json));
    };
    if (!up) return answer(503, { error: 'down' });
    if (req.method === 'PATCH') return refused ? answer(404, { error: MESSAGE }) : answer(200, { success: true });
    if (path === 'store' || path === 'session-summary') return answer(200, refused ? REFUSED : { memory_id: 9000 + calls.length, stored: true });
    return answer(200, { formatted_context: '', memories: [] });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

for (const name of Object.keys(process.env)) if (/^(COGMEMAI_|CLAUDE_PROJECT_DIR)/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  HOME: home, USERPROFILE: home,
  COGMEMAI_API_URL: `http://127.0.0.1:${server.address().port}`,
  COGMEMAI_API_KEY: 'cm_test',
  COGMEMAI_LOCAL_DB: join(flagDir, 'local.db'),
});
assert.equal(homedir(), home);
const config = await import('../build/config.js');
assert.ok(config.FLAG_DIR.startsWith(home) && config.LOCAL_DB_PATH.startsWith(home), 'nothing is written outside the scratch folder');
// tools.js imports the entry point, which would start a server; this argument makes it print the version instead.
process.argv[2] = '--version';
const { registerTools } = await import('../build/tools.js');
const { CloudStorage } = await import('../build/storage-cloud.js');
const { HybridStorage } = await import('../build/storage-hybrid.js');
const { getDb, closeDb } = await import('../build/local-db.js');

const saves = () => calls.filter((c) => c.path === 'store' || c.path === 'session-summary');
beforeEach(() => { calls = []; up = true; });
after(() => {
  closeDb();
  server.close();
  server.closeAllConnections();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

test('tools: a refused save is passed on as refused, recorded nowhere as a write, and sent once', async () => {
  const tools = {};
  registerTools({ tool: (name, ...rest) => { tools[name] = rest[rest.length - 1]; } }, new CloudStorage());
  const debt = () => JSON.parse(readFileSync(join(flagDir, 'debt.json'), 'utf8')).count;
  const parse = (r) => JSON.parse(r.content[0].text.replace(/\n\n\(Note to assistant[^]*$/, ''));

  for (const [name, args] of [
    ['save_memory', { content: 'the falcon launch', memory_type: 'context', category: 'general', subject: 's', importance: 5, scope: 'project' }],
    ['save_rule', { content: 'NEVER name falcon', subject: 's', scope: 'project', category: 'general' }],
    ['save_correction', { wrong_approach: 'said falcon', right_approach: 'say nothing', context: '', scope: 'project' }],
    ['save_task', { title: 'falcon', description: '', priority: 'low', status: 'pending' }],
    ['set_reminder', { content: 'ask about falcon', ttl: '7d' }],
  ]) {
    calls = [];
    writeFileSync(join(flagDir, 'recent-writes.json'), '{}');
    const before = existsSync(join(flagDir, 'debt.json')) ? debt() : 0;
    const result = await tools[name](args);
    assert.deepEqual(parse(result), REFUSED, name);
    assert.equal(calls.length, 1, `${name} is sent once`);
    assert.equal(readFileSync(join(flagDir, 'recent-writes.json'), 'utf8'), '{}', name);
    assert.equal(debt(), before + 1, `${name} does not count as a save`);
  }
  const ok = await tools.save_memory({ content: 'an ordinary fact', memory_type: 'context', category: 'general', subject: 's', importance: 5, scope: 'project' });
  assert.equal(parse(ok).stored, true);
  assert.equal(debt(), 1, 'a real save still clears the counter');
});

test('hooks: a refused session summary is not sent again through the other endpoint', async () => {
  const cwd = join(home, 'falcon-project');
  mkdirSync(cwd);
  await new Promise((resolve) => {
    const child = execFile(process.execPath, [ENTRY, 'hook', 'precompact'], { env: process.env, timeout: 60000 }, resolve);
    child.stdin.end(JSON.stringify({ session_id: 's1', cwd, transcript_path: '' }));
  });
  assert.deepEqual(saves().map((c) => c.path), ['session-summary']);
});

const until = async (fn) => {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return assert.fail('timed out');
};

test('hybrid: a refused row stays on this computer, is marked synced, and does not hold up or repeat', async () => {
  const hybrid = new HybridStorage();
  const db = getDb();
  const row = (id) => db.prepare('SELECT synced, cloud_id FROM memories WHERE id = ?').get(id);
  const save = async (content) => Number((await hybrid.saveMemory({ content, subject: content, project_id: 'p' })).memory_id);

  // Refused at once: the cloud answer arrives in the background.
  const now = await save('falcon while online');
  await until(() => saves().length === 1);

  // Queued while offline, refused later, with an ordinary row behind it.
  up = false;
  const queued = await save('falcon while offline');
  const behind = await save('an ordinary fact');
  await until(() => row(queued).synced === 0 && row(behind).synced === 0);
  up = true;
  calls = [];
  await hybrid.getProjectContext({ project_id: 'p' });
  await until(() => row(behind).cloud_id);
  assert.equal(saves().length, 2);

  for (const id of [now, queued]) assert.deepEqual(row(id), { synced: 1, cloud_id: null });
  calls = [];
  await hybrid.getProjectContext({ project_id: 'p' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(saves().length, 0, 'nothing is sent again');

  const updated = await hybrid.updateMemory(behind, { content: 'now about falcon' });
  assert.equal(updated.cloud_error, MESSAGE);
  assert.equal(updated.success, true, 'the copy on this computer was changed');
  assert.equal((await hybrid.updateMemory(99999999, { content: 'now about falcon' })).success, false);
  up = false;
  assert.deepEqual(await hybrid.updateMemory(99999999, { importance: 3 }), { cloud_error: 'Cloud unavailable', success: true });
});
