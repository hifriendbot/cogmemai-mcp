import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A stand-in server: nothing here reaches the real service.
const seen = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push({ url: req.url, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ extracted: 2 }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const home = mkdtempSync(join(tmpdir(), 'cogmemai-setup-ingest-'));
process.env.COGMEMAI_API_URL = `http://127.0.0.1:${server.address().port}`;
delete process.env.CLAUDE_PROJECT_DIR;
const { ingestProjectDocuments } = await import('../build/cli.js');
const { detectProjectId } = await import('../build/project.js');

function project(name, remote) {
  const dir = join(home, name);
  mkdirSync(dir);
  const path = join(dir, 'README.md');
  writeFileSync(path, `# ${name}\n\nThis project exists for the setup ingest test.\n`);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  return { dir, docs: [{ path, name: 'README.md', type: 'readme' }] };
}

test.after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

for (const [label, name, remote, expected] of [
  ['a git remote', 'with-remote', 'https://github.com/acme/widgets.git', 'acme/widgets'],
  ['no git remote', 'plain-folder', null, 'plain-folder'],
]) {
  test(`setup files the README under its project: ${label}`, async () => {
    const { dir, docs } = project(name, remote);
    seen.length = 0;
    await ingestProjectDocuments('cm_test', dir, docs);
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/cogmemai\/ingest$/);
    assert.equal(seen[0].body.project_id, expected);
    assert.equal(seen[0].body.document_type, 'readme');
    assert.match(seen[0].body.text, /setup ingest test/);

    // The sessions opened in that folder look for the same id.
    process.env.CLAUDE_PROJECT_DIR = dir;
    try {
      assert.equal(detectProjectId(), expected);
    } finally {
      delete process.env.CLAUDE_PROJECT_DIR;
    }
  });
}
