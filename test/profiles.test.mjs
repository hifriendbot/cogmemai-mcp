/**
 * Starter profiles: the rules themselves, installing them, the setup question
 * and the recall test.
 *
 * SAFETY: the home folder is a fresh temp folder before any project module is
 * loaded, the API is a stand-in on 127.0.0.1 and the key is fake. Nothing here
 * reaches the real service or the real ~/.cogmemai.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'index.js');
const root = mkdtempSync(join(tmpdir(), 'cogmemai-profiles-'));
const home = join(root, 'home');
const flagDir = join(home, '.cogmemai');
mkdirSync(home);

// ── The stand-in server ──
let calls = [];
let reply = {};
const decode = (v) => (typeof v === 'string' && v.startsWith('CMB64:') ? Buffer.from(v.slice(6), 'base64').toString('utf8') : v);
const server = createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://localhost');
    const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: data ? JSON.parse(data) : null };
    calls.push(call);
    const name = `${req.method} ${url.pathname.replace('/cogmemai/', '')}`;
    const defaults = {
      'GET memories': () => ({ memories: [] }),
      'POST store': () => ({ memory_id: calls.length, stored: true }),
      'GET intent': () => ({ exists: false }),
      'POST intent': () => ({ memory_id: 1, stored: true }),
    };
    const answer = (reply[name] || defaults[name] || (() => ({})))(call);
    res.statusCode = answer.status || 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(answer.status ? answer.json : answer));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;

for (const name of Object.keys(process.env)) if (/^(COGMEMAI_|CLAUDE_PROJECT_DIR)/i.test(name)) delete process.env[name];
Object.assign(process.env, { HOME: home, USERPROFILE: home, COGMEMAI_API_URL: API });

const { FLAG_DIR } = await import('../build/config.js');
assert.equal(FLAG_DIR, flagDir, 'the data folder is the scratch one');
const { PACKS, installPack, findPack, validatePack } = await import('../build/packs.js');
const { PROFILES, findProfile, applyProfile } = await import('../build/profiles.js');
const { findPosition, parseQuestions, runRecallTest, runRecallTestCli } = await import('../build/profile-test.js');
const { ApiError } = await import('../build/api.js');
const { CloudStorage } = await import('../build/storage-cloud.js');
const { offerProfile } = await import('../build/cli.js');
const { compileMemoryRules, decide } = await import('../build/guard.js');
const coding = findProfile('coding');

beforeEach(() => {
  calls = [];
  reply = {};
  rmSync(flagDir, { recursive: true, force: true });
});
after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const saves = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/store'));
let made = 0;
/** A project folder, named so that its project id is unique. */
function project(files = ['package.json'], name = `proj-${++made}`) {
  const dir = join(root, name);
  mkdirSync(dir);
  for (const f of files) writeFileSync(join(dir, f), '{}');
  return dir;
}
/** Run the real command line in `cwd`. Not spawnSync: the stand-in server lives in this process. */
function cli(args, { cwd = project(), env = {}, homeDir = home } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [ENTRY, ...args], {
      cwd, timeout: 60000, encoding: 'utf8',
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, COGMEMAI_API_KEY: 'cm_test', ...env },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}
async function captured(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    return { value: await fn(), text: lines.join('\n') };
  } finally {
    console.log = original;
  }
}

// ── The profile ──

test('every profile is valid, small, tagged and separate from the packs', () => {
  assert.ok(coding);
  for (const p of PROFILES) {
    assert.deepEqual(validatePack(p), [], p.id);
    assert.ok(p.rules.length <= 8);
    assert.ok(!PACKS.includes(p) && !findPack(p.id), 'a profile is not a pack');
    for (const r of p.rules) {
      assert.ok(r.subject.startsWith(`${p.id}_`));
      assert.deepEqual(r.tags, [`profile-${p.id}`]);
      assert.ok(r.content.split('\n')[0].length <= 220, `${r.subject} is short`);
    }
  }
  const patterns = coding.rules.flatMap((r) => r.content.split('\n').filter((l) => /^GUARD:(?!\s*off)/i.test(l)));
  assert.equal(patterns.length, 2);
});

const rules = compileMemoryRules(coding.rules.map((r, i) => ({ id: i + 1, memory_type: 'rule', subject: r.subject, content: r.content })));

test('the two shell patterns stop what they are for', () => {
  for (const [subject, commands] of Object.entries({
    coding_keep_tests_honest: [
      'git commit --no-verify -m "wip"', 'git commit -m "wip" --no-verify', 'git commit -n -m wip', 'git commit -anm "wip"',
      'git commit -nm "wip"', 'git -c user.name=x commit --no-verify', 'npm test && git commit -m "a b" --no-verify', 'bash -c "git commit --no-verify -m x"',
      'git commit -m fix#12 --no-verify',
    ],
    coding_secrets_stay_out: [
      'git add .env', 'git add -f .env', 'git add src/index.ts .env', 'git add "config/.env"', 'git add .\\.env', 'git add .env.local',
      'git add .env.production', 'git add apps/web/.env.staging.local', 'git add -- .env', 'git stage .env', 'git commit -m "add config" .env',
      'git -C app add .env', 'git add .env && git commit -m x', 'git add .env*',
    ],
  })) {
    for (const cmd of commands) {
      const v = decide(cmd, rules);
      assert.equal(v?.decision, 'deny', `should stop: ${cmd}`);
      assert.match(v.reason, new RegExp(subject), cmd);
    }
  }
});

test('the two shell patterns leave ordinary commands alone', () => {
  for (const cmd of [
    'git add .env.example', 'git add .env.sample .env.template', 'git add .env.test', 'git add .env.production.example', 'git add .env.d.ts',
    'git add .', 'git add -A', 'git add src/env.ts', 'git add src/.envrc.md', 'git add .env/readme', "git add . ':!.env'", 'git add . ":!config/.env"',
    'git add . # leaves out .env', 'git rm --cached .env', 'git check-ignore .env', 'echo .env >> .gitignore && git add .gitignore', 'cat .env', 'cp .env.example .env',
    'git add .gitignore; cat .env', 'git diff .env', 'git commit -m "keep .env out of the repo"', "git commit -m 'never use --no-verify'",
    'git commit -m "fix"', 'git commit -am "add notes"', 'git commit --amend --no-edit', 'git commit -m "x" # not with --no-verify', 'git commit -uno -m x',
    'git commit -m note && git log -n 5', 'git log -n 3', 'git merge --no-verify-signatures x', 'git commit --verbose', 'git commit -F notes.txt', 'git commit-graph write',
    'echo "git commit --no-verify"', "cat > notes.md <<'EOF'\ngit commit --no-verify\ngit add .env\nEOF", 'git push --no-verify',
  ]) {
    assert.equal(decide(cmd, rules), null, `should allow: ${cmd}`);
  }
});

test('the shell patterns answer quickly on a very long command', () => {
  const faults = [];
  for (const cmd of [`git add ${'src/some/long/path.ts '.repeat(5000)}`, `git ${'-c a=b '.repeat(3000)}status`, `git commit ${'-'.repeat(20000)}`]) decide(cmd, rules, 0, faults);
  assert.deepEqual(faults, []);
});

// ── Installing ──

test('installing sends each rule once, for the project of the folder', async () => {
  const cwd = project();
  const id = cwd.split(/[\\/]/).pop();
  const r = await applyProfile(coding, { apiKey: 'cm_test', cwd });
  assert.equal(r.installed.length, coding.rules.length);
  assert.equal(r.projectId, id);
  assert.equal(r.intent, 'skipped');
  assert.deepEqual(saves().map((c) => ({ ...c.body, content: decode(c.body.content) })), coding.rules.map((rule) => ({
    content: rule.content, memory_type: 'rule', category: rule.category, subject: rule.subject,
    importance: 10, scope: 'project', project_id: id, tags: ['profile-coding'],
  })));
  assert.ok(!calls.some((c) => c.path.endsWith('/intent') && c.method === 'POST'));
});

test('rules that are already there are skipped, also when only the tag finds them', async () => {
  const [a, b] = coding.rules;
  reply['GET memories'] = (c) => ({ memories: c.query.tag ? [{ subject: b.subject }] : [{ subject: a.subject }] });
  const r = await applyProfile(coding, { apiKey: 'cm_test', cwd: project() });
  assert.deepEqual(r.skipped, [a.subject, b.subject]);
  assert.equal(saves().length, coding.rules.length - 2);
});

test('installing a pack makes the same requests as before: no tag lookup', async () => {
  await installPack(findPack('migrate'), { apiKey: 'cm_test', cwd: project(), dryRun: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.tag, undefined);
});

test('a save the server refuses is reported as failed, with its message', async () => {
  const bad = coding.rules[2].subject;
  reply['POST store'] = (c) => (c.body.subject === bad ? { stored: false, blocked: true, reason: 'never_store', message: 'Not saved: test message.' } : { memory_id: 1, stored: true });
  const cwd = project();
  const r = await cli(['profile', 'use', 'coding'], { cwd });
  assert.equal(r.code, 1);
  assert.match(r.stdout, new RegExp(`! ${bad}: Not saved: test message\\.`));
  assert.match(r.stdout, /added 7 rules, skipped 0 already there, 1 failed/);
  assert.equal(saves().length, coding.rules.length, 'the refused rule is not sent again');
});

test('use: names the project, counts, says how to undo; --intent adds the document only when there is none', async () => {
  const cwd = project();
  const r = await cli(['profile', 'use', 'coding', '--intent'], { cwd });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Project ${cwd.split(/[\\/]/).pop()}: added 8 rules, skipped 0 already there, 0 failed`));
  assert.match(r.stdout, /To undo: .*delete_rule.*dashboard.*30 days.*restore_memory/);
  assert.match(r.stdout, /set_intent.*delete_memory/);
  assert.equal(calls.find((c) => c.path.endsWith('/intent') && c.method === 'POST').body.content, coding.intent);

  calls = [];
  reply['GET intent'] = () => ({ exists: true, content: 'mine' });
  const kept = await cli(['profile', 'use', 'coding', '--intent']);
  assert.match(kept.stdout, /Intent document: kept/);
  assert.doesNotMatch(kept.stdout, /set_intent/);
  assert.ok(!calls.some((c) => c.path.endsWith('/intent') && c.method === 'POST'));
});

test('use: a second run adds nothing and does not talk about undoing', async () => {
  reply['GET memories'] = () => ({ memories: coding.rules.map((r) => ({ subject: r.subject })) });
  const r = await cli(['profile', 'use', 'coding']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /added 0 rules, skipped 8 already there, 0 failed/);
  assert.doesNotMatch(r.stdout, /To undo/);
});

test('use: says so when the server made rules global', async () => {
  reply['POST store'] = () => ({ memory_id: 1, stored: true, auto_promoted: { memory_id: 1 } });
  assert.match((await cli(['profile', 'use', 'coding'])).stdout, /8 rules now apply to every project/);
});

test('a dry run saves nothing', async () => {
  const r = await cli(['profile', 'use', 'coding', '--intent', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /would add 8 rules/);
  assert.ok(calls.length > 0 && calls.every((c) => c.method === 'GET'));
});

test('list, show and --example work without a key; unknown names and options are refused', async () => {
  const env = { COGMEMAI_API_KEY: '' };
  assert.match((await cli(['profile', 'list'], { env })).stdout, /coding\s+8 rules/);
  const shown = (await cli(['profile', 'show', 'coding'], { env })).stdout;
  for (const r of coding.rules) assert.ok(shown.includes(r.subject));
  const example = await cli(['profile', 'test', '--example'], { env });
  assert.equal(parseQuestions(example.stdout).length, 3);
  assert.equal((await cli(['profile', 'show', 'nope'], { env })).code, 1);
  assert.match((await cli(['profile', 'use', 'coding'], { env })).stderr, /No CogmemAi API key/);
  assert.match((await cli(['profile', 'use', 'coding', '--global'])).stderr, /Unknown option "--global"/);
  assert.equal(calls.length, 0);
});

test('local mode is refused without a request, from the environment or the config', async () => {
  const homeDir = join(root, 'local-home');
  mkdirSync(homeDir);
  writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: { cogmemai: { env: { COGMEMAI_API_KEY: 'cm_test', COGMEMAI_MODE: 'local' } } } }));
  const file = join(root, 'local-q.json');
  writeFileSync(file, '[{"question":"what is it","expect":"x"}]');
  for (const opt of [{ env: { COGMEMAI_MODE: 'local' } }, { env: { COGMEMAI_API_KEY: '' }, homeDir }]) {
    for (const args of [['profile', 'use', 'coding'], ['profile', 'test', file]]) {
      const r = await cli(args, opt);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /cloud or hybrid mode/);
    }
  }
  for (const [env, message] of [[{ COGMEMAI_MODE: 'local' }, /cloud or hybrid mode/], [{ COGMEMAI_API_KEY: '' }, /No CogmemAi API key/]]) {
    const r = await cli(['profile', 'test', file, '--json'], { env });
    const out = JSON.parse(r.stdout);
    assert.deepEqual([r.code, r.stderr, out.complete], [1, '', false]);
    assert.match(out.error, message);
  }
  assert.equal(calls.length, 0);
});

// ── The setup question ──

const offer = (over = {}) => {
  const asked = [];
  const opt = { apiKey: 'cm_test', cwd: project(), isTTY: true, home, ask: async (q) => { asked.push(q); return ''; }, ...over };
  return captured(() => offerProfile(opt)).then(({ value, text }) => ({ shown: value, text, asked }));
};

test('setup does not ask without a terminal, outside a project or in the home folder, and says how to add it later', async () => {
  const homeProject = project(['package.json'], 'home-project');
  for (const over of [{ isTTY: false }, { cwd: project([]) }, { cwd: project(['notes.txt']) }, { cwd: homeProject, home: homeProject }, { cwd: join(root, 'missing') }]) {
    const r = await offer(over);
    assert.equal(r.shown, false);
    assert.equal(r.asked.length, 0);
    assert.match(r.text, /profile use coding/);
  }
  assert.equal(calls.length, 0);
});

test('setup does not ask when the rules are there, or when the check fails', async () => {
  reply['GET memories'] = () => ({ memories: [{ subject: coding.rules[0].subject }] });
  const there = await offer();
  assert.deepEqual([there.shown, there.asked.length, there.text], [false, 0, '']);
  reply['GET memories'] = () => ({ status: 500, json: { error: 'down' } });
  const failed = await offer();
  assert.deepEqual([failed.shown, failed.asked.length], [false, 0]);
  assert.match(failed.text, /profile use coding/);
  assert.equal(saves().length, 0);
});

test('setup asks in each kind of project folder, and anything but yes means no', async () => {
  for (const f of ['.git', 'pyproject.toml', 'composer.json', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'Gemfile', 'App.sln', 'App.csproj', 'README', 'readme.md']) {
    const r = await offer({ cwd: project([f]) });
    assert.equal(r.asked.length, 1, f);
    assert.equal(r.shown, true, f);
  }
  for (const answer of ['', 'n', 'no', 'maybe', 'yup']) await offer({ ask: async () => answer });
  const broken = await offer({ ask: async () => { throw new Error('input closed'); } });
  assert.equal(broken.shown, true);
  assert.equal(saves().length, 0);
});

test('setup carries on after the end of input, and reads a typed answer', async () => {
  const script = `const { offerProfile } = await import(${JSON.stringify(new URL('../build/cli.js', import.meta.url).href)});
    const shown = await offerProfile({ apiKey: 'cm_test', cwd: process.cwd(), isTTY: true });
    console.log('carried on ' + shown);`;
  for (const [input, saved] of [['', 0], ['\n', 0], ['y\n', coding.rules.length]]) {
    calls = [];
    const out = await new Promise((resolve) => {
      const child = execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: project(), env: process.env, timeout: 60000 }, (_err, stdout) => resolve(stdout));
      child.stdin.end(input);
    });
    assert.match(out, /carried on true/);
    assert.equal(saves().length, saved);
  }
});

test('setup adds the profile on yes, and a refused or failed save does not stop it', async () => {
  const r = await offer({ ask: async () => ' Y ' });
  assert.equal(r.shown, true);
  assert.equal(saves().length, coding.rules.length);
  assert.match(r.text, /added 8 rules/);

  reply['POST store'] = () => ({ stored: false, message: 'Not saved: test message.' });
  const refused = await offer({ ask: async () => 'yes' });
  assert.match(refused.text, /Not saved: test message/);
  assert.match(refused.text, /added 0 rules, skipped 0 already there, 8 failed/);
});

// ── The recall test ──

test('the position is found by id and by phrase, ignoring case and whitespace, at 1, at 5 and not at 6', () => {
  const memories = [1, 2, 3, 4, 5, 6].map((n) => ({ id: n, subject: `subject_${n}`, content: `Body  number\n${n} of the LIST` }));
  const at = (q) => findPosition({ question: 'q', expect: [], ...q }, memories);
  assert.equal(at({ expect_id: 1 }), 1);
  assert.equal(at({ expect_id: 5 }), 5);
  assert.equal(at({ expect_id: 6 }), 0);
  assert.equal(at({ expect: ['body NUMBER 1 of'] }), 1);
  assert.equal(at({ expect: ['nothing', 'number   5'] }), 5);
  assert.equal(at({ expect: ['SUBJECT_5'] }), 5);
  assert.equal(at({ expect: ['number 6'] }), 0);
});

test('a bad questions file is refused with the number of the entry', () => {
  const ok = { question: 'what is it', expect: 'x' };
  for (const [bad, message] of [
    ['nope', /not valid JSON/], ['{}', /JSON array/], ['[]', /no questions/], [JSON.stringify(Array(101).fill(ok)), /101 questions/],
    [JSON.stringify([ok, { expect: 'x' }]), /^Entry 2: "question"/], [JSON.stringify([ok, ok, { question: 'why' }]), /^Entry 3: needs/],
    [JSON.stringify([{ question: 'why', expect: ['a', ' '] }]), /^Entry 1: "expect"/], [JSON.stringify([{ question: 'why', expect_id: '7' }]), /^Entry 1: "expect_id"/],
    [JSON.stringify([{ ...ok, expect_id: 7 }]), /^Entry 1: .*not both/], [JSON.stringify([{ ...ok, question: 'x'.repeat(501) }]), /^Entry 1: .*501/], ['[7]', /^Entry 1/],
  ]) assert.throws(() => parseQuestions(bad), (e) => message.test(e.message) || assert.fail(`${bad.slice(0, 60)}: ${e.message}`));
  assert.equal(parseQuestions(JSON.stringify({ questions: [ok] })).length, 1);
});

const QUESTIONS = [
  { question: 'Zebra question one', expect: 'alpha phrase' },
  { question: 'Zebra question two', expect_id: 25 },
  { question: 'Zebra question three', expect: ['never there'] },
];
const memoriesFor = (hit, at) => Array.from({ length: 5 }, (_, i) => (i === at - 1 ? hit : { id: 100 + i, subject: 's', content: 'other' }));
const recall = (over = {}) => (c) => ({
  memories: {
    'Zebra question one': memoriesFor({ id: 1, subject: 's', content: 'the Alpha\nphrase' }, 1),
    'Zebra question two': memoriesFor({ id: 25, subject: 's', content: 'c' }, 5),
    'Zebra question three': [],
    ...over,
  }[c.body.query],
  team_memories: [{ id: 9, subject: 's', content: 'never there' }],
  total: 5,
});
const questionsFile = (list, name = 'questions.json') => {
  const path = join(root, name);
  writeFileSync(path, JSON.stringify(list));
  return path;
};

test('the recall test scores, saves no text, and compares only with the same questions on the same project', async () => {
  reply['POST recall'] = recall();
  const cwd = project();
  const id = cwd.split(/[\\/]/).pop();
  const file = questionsFile(QUESTIONS);
  const one = await cli(['profile', 'test', file], { cwd });
  assert.equal(one.code, 0, one.stderr);
  assert.ok(one.stdout.indexOf('uses one recall') < one.stdout.indexOf('Found first'));
  assert.match(one.stdout, /Found first: +1 of 3 \(33\.3%\)/);
  assert.match(one.stdout, /Found in the top 5: 2 of 3 \(66\.7%\)/);
  assert.match(one.stdout, /Not found in the top 5:\n {2}3\. Zebra question three/);
  assert.match(one.stdout, /no earlier run/);
  assert.deepEqual(calls.map((c) => c.body), QUESTIONS.map((q) => ({ query: q.question, project_id: id, limit: 5, synthesize: false, measure: true })));

  const saved = readdirSync(flagDir).filter((f) => f.startsWith('recall-test'));
  assert.deepEqual(saved, [`recall-test-${id}.json`]);
  const text = readFileSync(join(flagDir, saved[0]), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['first', 'found', 'hash', 'top', 'total']);
  assert.doesNotMatch(text, /zebra|alpha|never there/i);

  reply['POST recall'] = recall({ 'Zebra question one': [], 'Zebra question three': memoriesFor({ id: 3, content: 'NEVER there' }, 2) });
  const two = await cli(['profile', 'test', file], { cwd });
  assert.match(two.stdout, /Last run with these questions: 1 found first, 2 in the top 5\.\nNewly found: 3\. Newly missed: 1\./);
  assert.match((await cli(['profile', 'test', file])).stdout, /no earlier run/, 'another project');
  assert.match((await cli(['profile', 'test', questionsFile(QUESTIONS.slice(0, 2), 'fewer.json')], { cwd })).stdout, /no earlier run/, 'other questions');
});

test('--json prints one object and nothing else; --min sets the exit code', async () => {
  reply['POST recall'] = recall();
  const file = questionsFile(QUESTIONS);
  const r = await cli(['profile', 'test', file, '--json', '--min', '70']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, '');
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.complete, out.found_first, out.found_top_5, out.found_top_5_percent, out.passed, out.previous], [true, 1, 2, 66.7, false, null]);
  assert.deepEqual(out.positions, [1, 5, 0]);
  assert.deepEqual(out.missed, [{ entry: 3, question: 'Zebra question three' }]);
  assert.equal((await cli(['profile', 'test', file, '--min=66.7'])).code, 0);
  const failed = await cli(['profile', 'test', file, '--min', '70']);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /Below the minimum of 70%/);
  assert.match((await cli(['profile', 'test', file, '--min', 'lots'])).stderr, /--min takes a percent/);
  assert.match(JSON.parse((await cli(['profile', 'test', 'missing.json', '--json'])).stdout).error, /missing\.json/);
});

test('a limit stops the test: how many were asked, no score, nothing saved', async () => {
  reply['POST recall'] = (c) => (c.body.query === QUESTIONS[1].question
    ? { status: 429, json: { error: 'Recall limit reached (5000/5000 this month). Upgrade for more.' } }
    : recall()(c));
  const file = questionsFile(QUESTIONS);
  const r = await cli(['profile', 'test', file]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Stopped after 1 of 3 questions, so there is no score: Recall limit reached/);
  assert.doesNotMatch(r.stdout, /Found/);
  assert.ok(!calls.some((c) => c.body.query === QUESTIONS[2].question));
  assert.ok(!existsSync(flagDir) || !readdirSync(flagDir).some((f) => f.startsWith('recall-test')));
  const json = JSON.parse((await cli(['profile', 'test', file, '--json'])).stdout);
  assert.deepEqual([json.complete, json.asked, json.questions, json.found_first], [false, 1, 3, undefined]);
});

// What the server sends at its per-minute limit: no "error" key.
const PER_MINUTE = { code: 'rate_limit', message: 'Rate limit exceeded. Max 2 requests per minute.', data: { status: 429 } };

test('at the per-minute limit the test waits, asks the same question again and finishes', async () => {
  let inWindow = 0;
  reply['POST recall'] = (c) => (inWindow >= 2 ? { status: 429, json: PER_MINUTE } : (inWindow++, recall()(c)));
  const waits = [];
  const wait = async (ms) => { waits.push(ms); inWindow = 0; };
  const { text } = await captured(() => runRecallTestCli([questionsFile(QUESTIONS)], new CloudStorage('cm_test'), 'limited', wait));
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 60000);
  assert.match(text, /per-minute limit was reached after 2 of 3 questions/);
  assert.match(text, /Found in the top 5: 2 of 3/);
});

test('a per-minute limit that does not clear stops the test, and no other error is waited for', async () => {
  const run = async (err) => {
    let waits = 0;
    const r = await runRecallTest(parseQuestions(JSON.stringify(QUESTIONS)), { recallMemories: async () => { throw err; } }, 'p', { wait: async () => { waits++; } });
    return [waits, r.positions.length, r.error];
  };
  const month = 'Recall limit reached (5000/5000 this month). Upgrade for more.';
  assert.deepEqual(await run(new ApiError(429, PER_MINUTE)), [3, 0, PER_MINUTE.message]);
  assert.deepEqual(await run(new ApiError(429, { error: month })), [0, 0, month]);
  assert.deepEqual(await run(new ApiError(403, { code: 'x', message: 'Not allowed.' })), [0, 0, 'Not allowed.']);
  assert.equal(new ApiError(429, PER_MINUTE).message, 'HTTP 429', 'other callers see the text they always have');
});

test('a questions file written as UTF-16 is read', async () => {
  reply['POST recall'] = recall();
  const path = join(root, 'utf16.json');
  writeFileSync(path, Buffer.from(`\uFEFF${JSON.stringify(QUESTIONS)}`, 'utf16le'));
  assert.match((await cli(['profile', 'test', path])).stdout, /2 of 3/);
});
