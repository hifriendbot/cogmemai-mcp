/**
 * The precompact hook sweeps old per-session files out of the data folder. It
 * must never remove anything else that lives there: the encryption key, the
 * local database, the per-install salt, the guard files, the voice profiles.
 *
 * Runs the built hook in a temporary home against an unreachable loopback
 * port. Nothing touches the real home folder and nothing leaves the machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const entry = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'index.js');

test('the stale-file sweep removes old session files and keeps everything else', () => {
  const home = mkdtempSync(join(tmpdir(), 'cogmemai-stale-'));
  try {
    const dir = join(home, '.cogmemai');
    mkdirSync(dir);
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    const keep = ['encryption.key', 'encryption.salt', 'local.db', 'local.db-wal', 'guard.sh', 'guard-rules-global.json', 'guard-verdicts.jsonl', 'voice-global.json', 'recall-test-demo.json', 'intent-demo.md', 'intent-log.jsonl', 'recent-writes.json', 'debt.json', 'errors.log', 'something-else.txt'];
    const sweep = ['compacted-abc', 'session-abc', 'summary-abc', 'topics-abc.json', 'events-abc.jsonl', 'git-snapshot-abc.json', 'guard-review-abc', 'last-extract', 'guard-rules-global.json.1234.tmp', 'intent-demo.md.1234.tmp'];
    for (const f of [...keep, ...sweep]) {
      writeFileSync(join(dir, f), 'x');
      utimesSync(join(dir, f), old, old);
    }
    writeFileSync(join(dir, 'session-fresh'), 'x'); // a session file from today stays
    const env = { ...process.env, HOME: home, USERPROFILE: home, COGMEMAI_API_KEY: 'cm_test_0000', COGMEMAI_API_URL: 'http://127.0.0.1:9' };
    delete env.COGMEMAI_MODE;
    spawnSync(process.execPath, [entry, 'hook', 'precompact'], { env, input: JSON.stringify({ session_id: 's1', cwd: home, transcript_path: '' }), encoding: 'utf8', timeout: 60000 });
    const after = readdirSync(dir);
    assert.deepEqual(keep.filter((f) => !after.includes(f)), [], 'files that must never be swept were removed');
    assert.deepEqual(sweep.filter((f) => after.includes(f)), [], 'old session files were left behind');
    assert.ok(after.includes('session-fresh'), 'a session file younger than a day was removed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
