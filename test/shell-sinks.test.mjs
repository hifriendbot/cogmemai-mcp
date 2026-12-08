/**
 * v3.34.1: values that arrive from outside the program never reach a shell.
 *
 * A --since flag, a commit id read back from a snapshot file, an API key and
 * a phase name written by a model are each given text a shell would run. The
 * file that text would create must not exist afterwards. Every child process
 * gets a throwaway home folder, a stand-in `claude` and `npm` first on PATH,
 * a made-up key and an API address on this machine, so nothing here touches
 * a real install or a real server.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { join, dirname, delimiter, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isGitRev, isCommitId, isApiKeyShape, runClaude } from '../build/exec.js';
import { inventory, renderPlan, phaseForCommand } from '../build/migrate.js';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'index.js');
// Loaded into every child process before the entry point (the same guard scrub.test.mjs uses):
// any request that is not to this machine fails, so a test can never reach a real server.
const LOOPBACK_ONLY = 'data:text/javascript,' + encodeURIComponent([
  'const real = globalThis.fetch;',
  'globalThis.fetch = (input, init) => {',
  '  const url = String(typeof input === "string" ? input : (input && input.url) || input);',
  '  if (!url.startsWith("http://127.0.0.1:")) return Promise.reject(new Error("blocked by the test: " + url));',
  '  return real(input, init);',
  '};',
].join('\n'));
const NODE_ARGS = ['--import', LOOPBACK_ONLY, ENTRY];
const WIN = process.platform === 'win32';
const GOOD_KEY = 'cm_' + '0123456789abcdef'.repeat(2) + '01234567';
const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
const GIT_IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };

const sandboxes = [];
after(() => {
  // The sandboxes hold nothing worth keeping.
  for (const root of sandboxes) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the OS clears its temp folder */ }
  }
});

/** A port on this machine with nothing listening on it. */
function deadUrl() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(`http://127.0.0.1:${port}`));
    });
  });
}

/** A stand-in API on this machine. `answer(request)` returns the JSON to send; every request is kept in `seen`. */
async function mockApi(answer = () => ({})) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const request = { method: req.method, url: req.url, body };
      seen.push(request);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer(request) ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => { server.closeAllConnections?.(); server.close(); },
  };
}

/** A fresh home, a folder of stand-in programs and a working folder. Nothing outside the temp folder is read or written. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'cogmemai-sinks-'));
  sandboxes.push(root);
  const box = { root, home: join(root, 'home'), bin: join(root, 'bin'), work: join(root, 'work'), marker: join(root, 'MARKER'), seen: join(root, 'claude-argv.txt') };
  for (const d of [box.home, box.bin, box.work]) mkdirSync(d);
  // The stand-in claude writes one line per call with the arguments it was given.
  program(box.bin, 'claude', '@echo off\r\n>>"%SINK_SEEN%" echo %*\r\n', '#!/bin/sh\necho "$*" >> "$SINK_SEEN"\n');
  program(box.bin, 'npm', '@exit /b 1\r\n', '#!/bin/sh\nexit 1\n');
  return box;
}

/** Write a program under both of its names: name.cmd for Windows and name for everything else. */
function program(dir, name, cmd, sh) {
  writeFileSync(join(dir, `${name}.cmd`), cmd);
  writeFileSync(join(dir, name), sh);
  chmodSync(join(dir, name), 0o755);
}

/** A program that leaves the marker file behind when anything runs it. */
function tripwire(dir, name) {
  program(dir, name, '@echo off\r\n>>"%SINK_MARKER%" echo ran\r\n', '#!/bin/sh\necho ran >> "$SINK_MARKER"\n');
}

function envFor(box, apiUrl, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // The child must set its own program lookup switch: it is not handed the one this process set by importing exec.js.
    if (/^(path|home|userprofile|claude_project_dir|nodefaultcurrentdirectoryinexepath)$/i.test(k) || /^cogmemai_/i.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    PATH: box.bin + delimiter + (process.env.PATH || process.env.Path || ''),
    HOME: box.home,
    USERPROFILE: box.home,
    COGMEMAI_API_URL: apiUrl,
    SINK_SEEN: box.seen,
    SINK_MARKER: box.marker,
    NO_COLOR: '1',
    ...extra,
  };
}

/** Run the built entry point and wait for it. Use when no stand-in API has to answer. */
function cli(args, { cwd, env, input = '' }) {
  return spawnSync(process.execPath, [...NODE_ARGS, ...args], { cwd, env, input, encoding: 'utf-8', timeout: 60_000 });
}

/** Run the built entry point without blocking, so a stand-in API in this process can answer it. */
function cliAsync(args, { cwd, env, input = '' }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...NODE_ARGS, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const t = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, stdout, stderr }); });
    child.stdin.end(input);
  });
}

/** Text that creates box.marker if any shell ever reads it. */
function shellText(box, prefix = '') {
  const posix = box.marker.replace(/\\/g, '/');
  return [
    `${prefix}x&echo 1>>${box.marker}&rem `, // cmd.exe
    `${prefix}x; echo 1 >> ${posix}; #`, // sh
    `${prefix}x$(echo 1 >> ${posix})`,
    `${prefix}x\`echo 1 >> ${posix}\``,
    `${prefix}x | echo 1 >> ${posix}`,
  ];
}

function gitIn(dir, env, ...args) {
  const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

const linesOf = (file) => readFileSync(file, 'utf-8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

test('the shapes: revisions, commit ids and keys', () => {
  for (const ok of ['HEAD~1', 'HEAD~3', 'HEAD^', 'v1.2.3', 'origin/main', 'main@{1}', 'main@{2 days ago}', 'feature/x-1', '3e0d0c89a7c1b0f9ed58b191adc1d7235c370693']) assert.ok(isGitRev(ok), ok);
  for (const bad of ['', '-n', '-n1', '--output=x', 'a\nb', 'a\rb', 'a\tb', 'a\x00b', 'x'.repeat(201), 42, null, undefined]) assert.ok(!isGitRev(bad), JSON.stringify(bad));
  assert.ok(isCommitId('3e0d0c8') && isCommitId('3e0d0c89a7c1b0f9ed58b191adc1d7235c370693'));
  for (const bad of ['', 'x&m ', 'x;./m ', '$(m)', '`m`', 'HEAD', '3e0d0c', 12345678, null]) assert.ok(!isCommitId(bad), String(bad));
  assert.ok(isApiKeyShape(GOOD_KEY));
  for (const bad of ['', 'cm_', 'cm_short', 'sk_' + 'a'.repeat(40), 'cm_x; touch /tmp/x #', 'cm_' + 'a'.repeat(39) + '&', 'cm_' + 'a'.repeat(40) + ' ', 'cm_' + 'a'.repeat(40) + '"', null]) assert.ok(!isApiKeyShape(bad), String(bad));
});

test('runClaude starts nothing when an argument is not a plain token', () => {
  const box = sandbox();
  // Only the stand-in claude is reachable while this runs, and it records every start.
  const saved = { PATH: process.env.PATH, SINK_SEEN: process.env.SINK_SEEN };
  process.env.PATH = box.bin;
  process.env.SINK_SEEN = box.seen;
  try {
    for (const bad of ['x; y', 'A=b&c', 'a|b', '$(x)', '`x`', 'a b', 'a"b', "a'b", 'a>b', 'a<b', 'a%b', 'a^b', 'a!b', 'a\\b', 'a\nb', '']) {
      assert.throws(() => runClaude(['mcp', 'add', bad], 10_000), /unsafe argument/, JSON.stringify(bad));
      assert.ok(!existsSync(box.seen), `claude was started for ${JSON.stringify(bad)}`);
    }
    runClaude(['mcp', 'add', 'cogmemai', '-e', `COGMEMAI_API_KEY=${GOOD_KEY}`, '--scope', 'user'], 10_000);
    assert.deepEqual(linesOf(box.seen), [`mcp add cogmemai -e COGMEMAI_API_KEY=${GOOD_KEY} --scope user`]);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('migrate gate runs nothing from a --since value and refuses one git would read as an option', { skip: !hasGit }, async () => {
  const box = sandbox();
  const api = await mockApi(() => ({ judged: false, reason: 'test' }));
  try {
    const env = envFor(box, api.url, { COGMEMAI_API_KEY: GOOD_KEY, ...GIT_IDENTITY });
    // Inside a repository with history, which is where the gate hands the value to git.
    gitIn(box.work, env, 'init', '-q');
    writeFileSync(join(box.work, 'a.txt'), 'one\n');
    gitIn(box.work, env, 'add', 'a.txt');
    gitIn(box.work, env, 'commit', '-q', '-m', 'first change');
    for (const since of shellText(box)) {
      await cliAsync(['migrate', 'gate', 'Pilot', '--since', since], { cwd: box.work, env });
      assert.ok(!existsSync(box.marker), `a shell ran part of: ${since}`);
    }
    for (const since of ['-n1', '-p', 'HEAD\n-p']) {
      const before = api.seen.length;
      const r = await cliAsync(['migrate', 'gate', 'Pilot', '--since', since], { cwd: box.work, env });
      assert.equal(r.code, 1, JSON.stringify(since));
      assert.match(r.stderr, /--since must be a git revision/, JSON.stringify(since));
      assert.equal(api.seen.length, before, 'nothing is sent for a refused value');
    }
  } finally {
    api.close();
  }
});

test('migrate gate still reads history for an ordinary --since', { skip: !hasGit }, async () => {
  const box = sandbox();
  const api = await mockApi(() => ({ judged: false, reason: 'test' }));
  try {
    const env = envFor(box, api.url, { COGMEMAI_API_KEY: GOOD_KEY, ...GIT_IDENTITY });
    gitIn(box.work, env, 'init', '-q');
    writeFileSync(join(box.work, 'a.txt'), 'one\n');
    gitIn(box.work, env, 'add', 'a.txt');
    gitIn(box.work, env, 'commit', '-q', '-m', 'first change');
    writeFileSync(join(box.work, 'b.txt'), 'two\n');
    gitIn(box.work, env, 'add', 'b.txt');
    gitIn(box.work, env, 'commit', '-q', '-m', 'second change with spaces');
    const r = await cliAsync(['migrate', 'gate', 'Pilot', '--since', 'HEAD~1'], { cwd: box.work, env });
    assert.notEqual(r.code, 0); // not judged: the gate does not pass
    const check = api.seen.find((p) => p.url.startsWith('/cogmemai/intent-check'));
    assert.ok(check, 'the review request was sent');
    const work = JSON.parse(check.body).work;
    assert.match(work, /Commits since HEAD~1:\n\d{4}-\d\d-\d\d second change with spaces/);
    assert.ok(!work.includes('first change'));
    assert.match(work, /b\.txt \| 1 \+/);
  } finally {
    api.close();
  }
});

test('the Run line in MIGRATION.md keeps a phase name to text a shell does not act on', () => {
  const name = 'Pilot $(touch x) `id` "cache" %PATH% !! back\\slash\nnext';
  const safe = phaseForCommand(name);
  assert.doesNotMatch(safe, /[$`\\!%"\r\n]/);
  assert.equal(phaseForCommand('Pilot "cache"'), "Pilot 'cache'");
  assert.equal(phaseForCommand('Landing zone'), 'Landing zone');
  const box = sandbox();
  const md = renderPlan('# Scope\n', { phases: [{ name, work: ['step'], gate: 'done' }] }, inventory(box.work), 'other', '2026-12-08');
  const run = md.split('\n').find((l) => l.startsWith('Run: '));
  assert.equal(run, `Run: \`cogmemai-mcp migrate gate "${safe}"\``);
});

test('migrate assess records the scope it generated as drafted by the assistant', async () => {
  const box = sandbox();
  let chats = 0;
  const scope = '# Migration scope\n\n## Purpose\nMove the shop.\n\n## Out of scope\n- Rewrites.\n';
  const plan = JSON.stringify({ summary: 'small', phases: [{ name: 'Pilot', work: ['move one service'], gate: 'pilot runs' }], components: [], risks: [], cost_drivers: [], open_questions: [] });
  const api = await mockApi((request) => {
    if (request.url.startsWith('/msgr/v1/chat/completions')) return { choices: [{ message: { content: ++chats === 1 ? scope : plan } }] };
    if (request.url.startsWith('/cogmemai/intent') && request.method === 'GET') return { exists: false };
    if (request.url.startsWith('/cogmemai/memories')) return { memories: [] };
    return { ok: true, id: 1 };
  });
  try {
    writeFileSync(join(box.work, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { express: '4' } }));
    const r = await cliAsync(['migrate', 'assess', '--target', 'other', '--no-rules'], { cwd: box.work, env: envFor(box, api.url, { COGMEMAI_API_KEY: GOOD_KEY }) });
    assert.equal(r.code, 0, r.stderr);
    const sent = api.seen.filter((p) => p.method === 'POST' && p.url.startsWith('/cogmemai/intent') && !p.url.startsWith('/cogmemai/intent-check'));
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0].body).changed_by, 'agent');
    assert.ok(existsSync(join(box.work, 'MIGRATION.md')));
  } finally {
    api.close();
  }
});

test('setup refuses a key that is not shaped like a key in every mode and never starts claude', async () => {
  const box = sandbox();
  const env = envFor(box, await deadUrl());
  for (const mode of ['1', '2', '3']) {
    for (const key of shellText(box, 'cm_')) {
      // Given on the command line and again at the prompt, for the modes that ask when the first one is refused.
      const r = cli(['setup', key], { cwd: box.work, env, input: `${mode}\n${key}\n` });
      assert.ok(!existsSync(box.marker), `mode ${mode}: a shell ran part of: ${key}`);
      assert.ok(!existsSync(box.seen), `mode ${mode}: claude was started for: ${key}`);
      if (mode === '2') assert.match(r.stdout, /Invalid API key/, `mode ${mode}: ${key}`);
      assert.doesNotMatch(r.stdout, /Configuring Claude Code|Setup complete/, `mode ${mode}: ${key}`);
    }
  }
});

test('setup hands a well-formed key to claude as one argument, offline in local mode', async () => {
  const box = sandbox();
  const r = cli(['setup', GOOD_KEY], { cwd: box.work, env: envFor(box, await deadUrl()), input: '2\n' });
  assert.match(r.stdout, /Setup complete/);
  assert.deepEqual(linesOf(box.seen), ['--version', `mcp add cogmemai cogmemai-mcp -e COGMEMAI_API_KEY=${GOOD_KEY} -e COGMEMAI_MODE=local --scope user`]);
  assert.ok(existsSync(join(box.home, '.claude', 'CLAUDE.md')), 'setup wrote inside the throwaway home');
});

test('the compaction flag file holds no part of the key', async () => {
  const box = sandbox();
  const api = await mockApi(() => ({ ok: true }));
  try {
    const input = JSON.stringify({ session_id: 's1', cwd: box.work, transcript_path: '' });
    await cliAsync(['hook', 'precompact'], { cwd: box.work, env: envFor(box, api.url, { COGMEMAI_API_KEY: GOOD_KEY }), input });
    const flag = JSON.parse(readFileSync(join(box.home, '.cogmemai', 'compacted-s1'), 'utf-8'));
    assert.deepEqual(Object.keys(flag).sort(), ['session_id', 'timestamp']);
    assert.ok(!JSON.stringify(flag).includes('cm_'));
  } finally {
    api.close();
  }
});

/** Start the stdio server, call one tool, return the text of its result. */
function callTool(name, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, NODE_ARGS, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    let started = false;
    const t = setTimeout(() => { child.kill(); reject(new Error('no answer from the server')); }, 60_000);
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    child.stdout.on('data', (d) => {
      out += d;
      for (const line of out.split('\n')) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && !started) {
          started = true;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } });
        }
        if (msg.id === 2) {
          clearTimeout(t);
          child.kill();
          resolve(msg.result.content.map((c) => c.text).join('\n'));
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  });
}

test('get_file_changes treats a snapshot whose commit is not an object id as corrupted', { skip: !hasGit }, async () => {
  for (const commit of ['x&m ', 'x;./m ', '$(m)', '`m`']) {
    const box = sandbox();
    const env = envFor(box, await deadUrl(), { COGMEMAI_API_KEY: GOOD_KEY, ...GIT_IDENTITY });
    gitIn(box.work, env, 'init', '-q');
    writeFileSync(join(box.work, 'a.txt'), 'one\n');
    gitIn(box.work, env, 'add', 'a.txt');
    gitIn(box.work, env, 'commit', '-q', '-m', 'first');
    // A program named m in the project and on PATH: it runs only if a shell reads the stored commit.
    tripwire(box.work, 'm');
    tripwire(box.bin, 'm');
    const flagDir = join(box.home, '.cogmemai');
    mkdirSync(flagDir);
    const snapshot = join(flagDir, `git-snapshot-${basename(box.work).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}.json`);
    writeFileSync(snapshot, JSON.stringify({ branch: 'main', commit, timestamp: 1 }));
    const text = await callTool('get_file_changes', { cwd: box.work, env });
    assert.ok(!existsSync(box.marker), `a shell ran part of: ${commit}`);
    assert.match(text, /Previous snapshot was corrupted/, commit);
    assert.ok(isCommitId(JSON.parse(readFileSync(snapshot, 'utf-8')).commit), 'the snapshot was replaced with the real commit');
  }
});

test('get_file_changes still lists the commits since an honest snapshot', { skip: !hasGit }, async () => {
  const box = sandbox();
  const env = envFor(box, await deadUrl(), { COGMEMAI_API_KEY: GOOD_KEY, ...GIT_IDENTITY });
  gitIn(box.work, env, 'init', '-q');
  writeFileSync(join(box.work, 'a.txt'), 'one\n');
  gitIn(box.work, env, 'add', 'a.txt');
  gitIn(box.work, env, 'commit', '-q', '-m', 'first');
  const first = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: box.work, env, encoding: 'utf-8' }).stdout.trim();
  const branch = spawnSync('git', ['branch', '--show-current'], { cwd: box.work, env, encoding: 'utf-8' }).stdout.trim();
  writeFileSync(join(box.work, 'b.txt'), 'two\n');
  gitIn(box.work, env, 'add', 'b.txt');
  gitIn(box.work, env, 'commit', '-q', '-m', 'second');
  const flagDir = join(box.home, '.cogmemai');
  mkdirSync(flagDir);
  writeFileSync(join(flagDir, `git-snapshot-${basename(box.work).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}.json`), JSON.stringify({ branch, commit: first, timestamp: 1 }));
  const result = JSON.parse((await callTool('get_file_changes', { cwd: box.work, env })).split('\n\n(Note')[0]);
  assert.equal(result.new_commits.length, 1);
  assert.match(result.new_commits[0], /second$/);
  assert.match(result.summary.join('\n'), /b\.txt \| 1 \+/);
});

test('the server does not run a git file that sits in the project folder', { skip: !WIN }, async () => {
  const box = sandbox();
  tripwire(box.work, 'git');
  writeFileSync(join(box.work, 'git.bat'), '@echo off\r\n>>"%SINK_MARKER%" echo ran\r\n');
  await callTool('get_file_changes', { cwd: box.work, env: envFor(box, await deadUrl(), { COGMEMAI_API_KEY: GOOD_KEY }) });
  assert.ok(!existsSync(box.marker), 'the project folder supplied the git that ran');
});

// This case goes through projectIdFor in guard-hooks.ts, the one git call that module makes.
test('the pre-run hook does not run a git file that sits in the project folder', { skip: !WIN }, async () => {
  const box = sandbox();
  tripwire(box.work, 'git');
  writeFileSync(join(box.work, 'git.bat'), '@echo off\r\n>>"%SINK_MARKER%" echo ran\r\n');
  const input = JSON.stringify({ session_id: 't', cwd: box.work, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } });
  const r = cli(['hook', 'pretooluse'], { cwd: box.work, env: envFor(box, await deadUrl(), { COGMEMAI_API_KEY: GOOD_KEY }), input });
  assert.equal(r.status, 0);
  assert.ok(!existsSync(box.marker), 'the project folder supplied the git that ran');
});
