/**
 * Local and hybrid storage: what is in local.db besides the encrypted rows.
 *
 * Reported privately 2026-12-02. Up to 3.33.3 the search index kept its own
 * readable copy of every memory, deletes and expiry left that copy behind,
 * imports were never indexed, deleted text stayed in the file, and one
 * passphrase gave the same key on every install. These tests pin the fixes:
 * a token-only index, a migration that takes the old copy out of the file
 * without touching a single memories row, and a per-install salt.
 *
 * SAFETY: no test here runs project code in this process. Every scenario runs
 * in a child process whose HOME, USERPROFILE and COGMEMAI_LOCAL_DB point into a
 * fresh folder under the system temp directory, and the child refuses to start
 * unless the paths the project itself resolved are inside that folder. The
 * real ~/.cogmemai is never opened.
 */
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const BUILD = new URL('../build/', import.meta.url);
const SCRATCH_PREFIX = 'cogmemai-localindex-';
const PASSPHRASE = 'correct horse battery staple 2026';

// Text that must never be readable in the database files once encryption is on.
const PHRASE = 'Zebra-Quartz CANARY 7731: the staging password is xqsecret77-okapi!';
const PHRASE_UPDATED = 'Okapi-Granite CANARY 8842: the token was rotated, xqrotated88 is current.';
const PHRASE_LAST = 'Heron-Basalt CANARY 9953: written last, the pager code is xqlastwrite99.';
const variants = (text) => [text, text.toLowerCase()];

// -----------------------------------------------------------------------------
// Child side: one scenario, inside a scratch home.
// -----------------------------------------------------------------------------

const within = (p, base) =>
  !!p && !!base && (resolve(p) + sep).toLowerCase().startsWith((resolve(base) + sep).toLowerCase());

/** The 3.33.3 schema, statement for statement, including the index that stored the text. */
const OLD_SCHEMA = `
  CREATE TABLE schema_version (version INTEGER NOT NULL);
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    memory_type TEXT NOT NULL DEFAULT 'context',
    category TEXT NOT NULL DEFAULT 'general',
    subject TEXT DEFAULT '',
    importance INTEGER NOT NULL DEFAULT 5,
    scope TEXT NOT NULL DEFAULT 'project',
    project_id TEXT,
    tags TEXT DEFAULT '[]',
    ttl TEXT,
    expires_at TEXT,
    reference_count INTEGER DEFAULT 0,
    synced INTEGER DEFAULT 1,
    cloud_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_memories_project ON memories(project_id);
  CREATE INDEX idx_memories_type ON memories(memory_type);
  CREATE INDEX idx_memories_scope ON memories(scope);
  CREATE INDEX idx_memories_importance ON memories(importance DESC);
  CREATE INDEX idx_memories_subject ON memories(subject);
  CREATE INDEX idx_memories_synced ON memories(synced);
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    priority TEXT NOT NULL DEFAULT 'medium',
    project_id TEXT,
    synced INTEGER DEFAULT 1,
    cloud_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE memory_tags (
    memory_id INTEGER NOT NULL,
    tag TEXT NOT NULL,
    FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,
    UNIQUE(memory_id, tag)
  );
  CREATE INDEX idx_tags_tag ON memory_tags(tag);
  CREATE TABLE feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id INTEGER NOT NULL,
    feedback_type TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
  );
  CREATE TABLE session_summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT,
    summary TEXT NOT NULL,
    session_id TEXT,
    synced INTEGER DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE VIRTUAL TABLE memories_fts USING fts5(
    subject,
    content,
    category,
    tags,
    content_rowid='id'
  );
  ALTER TABLE memories ADD COLUMN last_verified TEXT;
`;

/** QE1 exactly as 3.33.3 sealed it. */
function sealQE1(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return 'QE1:' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
/** The 3.33.3 passphrase key: one fixed salt for every install. */
const oldPassphraseKey = (passphrase) => pbkdf2Sync(passphrase, 'cogmemai-quantum-safe-v1', 100_000, 32, 'sha512');

const sha = (value) => createHash('sha256').update(String(value)).digest('hex');

async function child(scenario) {
  const assert = (await import('node:assert/strict')).default;
  const root = process.env.COGMEMAI_LOCALINDEX_ROOT || '';
  const realDir = process.env.COGMEMAI_LOCALINDEX_REAL_DIR || '';
  const args = JSON.parse(process.env.COGMEMAI_LOCALINDEX_ARGS || '{}');
  const abort = (why) => { console.error('ABORT: ' + why); process.exit(3); };

  // Before any project module is loaded.
  if (!root || !basename(root).startsWith(SCRATCH_PREFIX)) abort('no scratch root');
  if (!within(homedir(), root)) abort('home directory is not inside the scratch root: ' + homedir());
  if (!within(process.env.COGMEMAI_LOCAL_DB, root)) abort('COGMEMAI_LOCAL_DB is not inside the scratch root');
  if (process.env.COGMEMAI_API_KEY) abort('an API key is set');
  // And again on the paths the project resolved for itself (config.js does no I/O).
  const config = await import(new URL('config.js', BUILD).href);
  for (const p of [config.FLAG_DIR, config.LOCAL_DB_PATH]) {
    if (!within(p, root)) abort('resolved path is not inside the scratch root: ' + p);
    if (realDir && within(p, realDir)) abort('resolved path is inside the real data directory: ' + p);
  }

  const load = (name) => import(new URL(name, BUILD).href);
  const Database = createRequire(import.meta.url)('better-sqlite3');
  const dbPath = config.LOCAL_DB_PATH;
  const dbFiles = () => [dbPath, dbPath + '-wal', dbPath + '-shm'].filter((f) => existsSync(f));
  /** Which of the needles are readable in the raw bytes of the database, its log or its shm file. */
  const rawHits = (needles) => {
    const hits = [];
    for (const file of dbFiles()) {
      const bytes = readFileSync(file);
      for (const needle of needles) if (bytes.includes(needle)) hits.push(`${basename(file)}: ${needle}`);
    }
    return hits;
  };
  const rawCount = (needle) => {
    let count = 0;
    for (const file of dbFiles()) {
      const bytes = readFileSync(file);
      for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + 1)) count++;
    }
    return count;
  };
  /** The same question asked of every value in every FTS shadow table. */
  const shadowHits = (db, needles) => {
    const hits = [];
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'memories_fts_%'").pluck().all();
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM "${table}"`).all()) {
        for (const value of Object.values(row)) {
          const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''));
          for (const needle of needles) if (bytes.includes(needle)) hits.push(`${table}: ${needle}`);
        }
      }
    }
    return hits;
  };
  const indexedIds = (db) => db.prepare('SELECT rowid FROM memories_fts ORDER BY rowid').pluck().all();
  const memoryIds = (db) => db.prepare('SELECT id FROM memories ORDER BY id').pluck().all();
  const rowHashes = (db) => Object.fromEntries(db.prepare('SELECT id, content FROM memories').all().map((r) => [r.id, sha(r.content)]));
  const version = (db) => db.prepare('SELECT version FROM schema_version').get().version;
  const ftsDdl = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memories_fts'").get().sql.replace(/\s+/g, ' ');

  let result = {};

  // --- A database made by this version: save, update, search, delete, expire, import ---
  if (scenario === 'fresh' || scenario === 'delete-command') {
    const encrypted = process.env.COGMEMAI_LOCAL_ENCRYPTION !== 'off';
    const passphrase = !!process.env.COGMEMAI_ENCRYPTION_KEY;

    if (scenario === 'delete-command') {
      // The index as an SQLite older than 3.43 would get it: contentless, and
      // rows can only be removed with the 'delete' command.
      mkdirSync(dirname(dbPath), { recursive: true });
      const raw = new Database(dbPath);
      raw.pragma('journal_mode = WAL');
      raw.exec(OLD_SCHEMA);
      raw.exec('DROP TABLE memories_fts');
      raw.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(subject, content, category, tags, content='', detail=none)");
      raw.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 1)");
      raw.prepare('INSERT INTO schema_version (version) VALUES (4)').run();
      raw.close();
    }

    const { LocalStorage } = await load('storage-local.js');
    const localDb = await load('local-db.js');
    const storage = new LocalStorage();
    const db = localDb.getDb();
    const hit = (query, id) => (localDb.ftsSearch(query, 50) || []).some((h) => h.id === id);
    const recall = async (query) => (await storage.recallMemories({ query, project_id: 'p', scope: 'all', limit: 10 })).memories;

    // The schema.
    assert.equal(version(db), 4);
    assert.match(ftsDdl(db), /content=''/, 'the index is contentless');
    assert.match(ftsDdl(db), /detail=none/, 'the index holds no positions');
    assert.equal(localDb.getFtsMaintenance().mode, scenario === 'fresh' ? 'contentless_delete' : 'delete_command');
    assert.equal(db.pragma('secure_delete', { simple: true }), 1);
    const shadow = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'memories_fts_%'").pluck().all();
    assert.ok(!shadow.includes('memories_fts_content'), 'no table that stores the text: ' + shadow.join(', '));

    // Save.
    const saved = await storage.saveMemory({ content: PHRASE, subject: 'deploy_notes', category: 'ops', tags: ['infra'], project_id: 'p' });
    const id = Number(saved.memory_id);
    const stored = db.prepare('SELECT content FROM memories WHERE id = ?').get(id).content;
    if (encrypted) {
      assert.match(stored, passphrase ? /^QE2:[0-9a-f]{8}:/ : /^QE1:/, 'ciphertext prefix');
      assert.deepEqual(shadowHits(db, variants(PHRASE)), [], 'after save: no text in the FTS shadow tables');
      assert.deepEqual(rawHits(variants(PHRASE)), [], 'after save: no text in the database file or its log');
      // The documented limit: the index does hold words. One token is readable.
      assert.ok(rawHits(['xqsecret77']).length > 0, 'a single indexed word is expected to be in the file');
    }
    // No positions: the order of the words cannot be read back out of the index.
    db.exec('CREATE VIRTUAL TABLE temp.index_probe USING fts5vocab(main, memories_fts, instance)');
    const instances = db.prepare('SELECT term, "offset" AS position FROM temp.index_probe').all();
    assert.ok(instances.some((r) => r.term === 'xqsecret77'));
    assert.ok(instances.every((r) => r.position === null), 'the index records no word positions');
    db.exec('DROP TABLE temp.index_probe');

    // Search: by a word of the content, by the subject, by a word FTS5 splits, and through recall.
    assert.ok(hit('xqsecret77', id), 'found by a word in the content');
    assert.ok(hit('deploy_notes', id), 'found by subject');
    assert.ok(hit('Zebra-Quartz', id), 'found by a hyphenated word');
    assert.ok(hit('nothing-here xqsecret77', id), 'one matching word is enough');
    assert.equal(localDb.ftsSearch('xqabsentword', 10), null);
    assert.equal((await recall('staging password'))[0].content, PHRASE, 'recall returns the decrypted text');

    // Ranking: the memory with the rare word comes before the ones that only share a common word.
    const filler = [];
    for (let i = 0; i < 6; i++) {
      filler.push(Number((await storage.saveMemory({ content: `routine note ${i} about the shared pipeline`, subject: `note_${i}`, project_id: 'p' })).memory_id));
    }
    const rare = Number((await storage.saveMemory({ content: 'the shared pipeline also feeds the xqrareword exporter', subject: 'exporter', project_id: 'p' })).memory_id);
    const ranked = localDb.ftsSearch('shared pipeline xqrareword', 5);
    assert.equal(ranked[0].id, rare, 'rare word outranks common words');
    assert.ok(ranked.every((h) => h.rank < 0), 'rank keeps the FTS5 sign convention');
    assert.equal(ranked.length, 5, 'limit is honoured');

    // Update.
    const updated = await storage.updateMemory(id, { content: PHRASE_UPDATED });
    assert.equal(updated.success, true);
    assert.ok(hit('xqrotated88', id), 'the new text is searchable');
    assert.ok(!hit('xqsecret77', id), 'the replaced text is not');
    assert.equal((await recall('xqrotated88'))[0].content, PHRASE_UPDATED);
    if (encrypted) {
      assert.deepEqual(shadowHits(db, [...variants(PHRASE), ...variants(PHRASE_UPDATED)]), [], 'after update: no text in the FTS shadow tables');
      assert.deepEqual(rawHits([...variants(PHRASE), ...variants(PHRASE_UPDATED)]), [], 'after update: no text in the database file or its log');
    }
    assert.deepEqual(rawHits(['xqsecret77']), [], 'after update: the replaced word is gone from the files');
    // A change to a field that is not indexed leaves the index alone.
    await storage.updateMemory(id, { importance: 9 });
    assert.ok(hit('xqrotated88', id));
    // Subject and tags are indexed too.
    await storage.updateMemory(id, { subject: 'rotation_log', tags: ['xqtagword'] });
    assert.ok(hit('rotation_log', id) && hit('xqtagword', id) && !hit('deploy_notes', id));

    // Delete.
    const gone = Number((await storage.saveMemory({ content: 'remove this xqdeleteme entry', subject: 'to_delete', project_id: 'p' })).memory_id);
    assert.ok(hit('xqdeleteme', gone));
    assert.equal((await storage.deleteMemory(gone)).success, true);
    assert.equal(localDb.ftsSearch('xqdeleteme', 10), null, 'deleted: not in the index');
    assert.deepEqual(await recall('xqdeleteme'), [], 'deleted: not in recall');
    assert.deepEqual(rawHits(['xqdeleteme', 'remove this xqdeleteme entry']), [], 'deleted: nothing left in the files');

    // Bulk delete (3.33.3 left these searchable).
    const bulkA = Number((await storage.saveMemory({ content: 'first bulk row xqbulkone', subject: 'bulk_a', project_id: 'p' })).memory_id);
    const bulkB = Number((await storage.saveMemory({ content: 'second bulk row xqbulktwo', subject: 'bulk_b', project_id: 'p' })).memory_id);
    assert.ok(hit('xqbulkone', bulkA) && hit('xqbulktwo', bulkB));
    assert.equal((await storage.bulkDelete([bulkA, bulkB])).deleted_count, 2);
    assert.equal(localDb.ftsSearch('xqbulkone xqbulktwo', 10), null, 'bulk deleted: not in the index');
    assert.deepEqual(await recall('xqbulkone xqbulktwo'), []);
    assert.ok(!indexedIds(db).includes(bulkA) && !indexedIds(db).includes(bulkB));
    assert.deepEqual(rawHits(['xqbulkone', 'xqbulktwo']), [], 'bulk deleted: nothing left in the files');

    // Expiry, on both code paths that sweep it (3.33.3 left these searchable).
    const expire = async (word, sweep) => {
      const ttlId = Number((await storage.saveMemory({ content: `short lived ${word} value`, subject: 'ttl_row', project_id: 'p', ttl: '1h' })).memory_id);
      assert.ok(hit(word, ttlId));
      db.prepare("UPDATE memories SET expires_at = datetime('now', '-1 day') WHERE id = ?").run(ttlId);
      await sweep();
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = ?').get(ttlId).n, 0, 'expired row removed');
      assert.equal(localDb.ftsSearch(word, 10), null, 'expired: not in the index');
      assert.ok(!indexedIds(db).includes(ttlId));
      assert.deepEqual(rawHits([word]), [], 'expired: nothing left in the files');
    };
    await expire('xqexpiredone', () => recall('anything'));
    await expire('xqexpiredtwo', () => storage.getProjectContext({ project_id: 'p' }));

    // Import (3.33.3 never indexed these).
    const imported = await storage.importMemories({
      project_id: 'p',
      memories: [
        { content: 'imported fact about the xqimportone cluster', subject: 'import_one', memory_type: 'context', tags: ['xqimporttag'] },
        { content: 'second imported fact, xqimporttwo', subject: 'import_two' },
      ],
    });
    assert.equal(imported.imported, 2);
    const importOne = db.prepare("SELECT id FROM memories WHERE subject = 'import_one'").get().id;
    const importTwo = db.prepare("SELECT id FROM memories WHERE subject = 'import_two'").get().id;
    assert.ok(hit('xqimportone', importOne) && hit('xqimporttag', importOne) && hit('xqimporttwo', importTwo), 'imported rows are searchable');
    assert.equal((await recall('xqimportone'))[0].content, 'imported fact about the xqimportone cluster');
    if (encrypted) assert.deepEqual(rawHits(['imported fact about the xqimportone cluster']), []);

    // Bulk update goes through the same index path.
    await storage.bulkUpdate([{ memory_id: importTwo, content: 'second imported fact, now xqbulkupdated' }]);
    assert.ok(hit('xqbulkupdated', importTwo) && !hit('xqimporttwo', importTwo));
    assert.deepEqual(rawHits(['xqimporttwo']), []);

    // The index and the table agree, row for row.
    assert.deepEqual(indexedIds(db), memoryIds(db));
    assert.deepEqual(filler.filter((f) => !memoryIds(db).includes(f)), []);

    // One more write, so the log is not empty when the parent looks at the files.
    await storage.saveMemory({ content: PHRASE_LAST, subject: 'last_write', project_id: 'p' });
    assert.ok(statSync(dbPath + '-wal').size > 0);
    if (encrypted) assert.deepEqual(rawHits(variants(PHRASE_LAST)), []);

    result = {
      keyFile: existsSync(join(config.FLAG_DIR, 'encryption.key')),
      saltFile: existsSync(join(dirname(dbPath), 'encryption.salt')),
      // For the parent to look for once this process is gone and the log is still on disk.
      needles: encrypted ? [...variants(PHRASE), ...variants(PHRASE_UPDATED), ...variants(PHRASE_LAST), 'xqsecret77', 'xqdeleteme', 'xqbulkone', 'xqexpiredone'] : ['xqsecret77', 'xqdeleteme', 'xqbulkone', 'xqexpiredone'],
    };
  }

  // --- Build a 3.33.3 database with raw SQL ---
  else if (scenario === 'build-old') {
    mkdirSync(dirname(dbPath), { recursive: true });
    const encryption = args.mode === 'keyfile' || args.mode === 'mixed' ? await load('encryption.js') : null;
    const passphraseKey = args.mode === 'passphrase' ? oldPassphraseKey(PASSPHRASE) : null;
    const seal = (text, how) => {
      if (how === 'plain') return text;
      if (how === 'passphrase') return sealQE1(text, passphraseKey);
      if (how === 'lostkey') return sealQE1(text, randomBytes(32)); // a key nobody has
      return encryption.encrypt(text); // key file: QE1 then and now
    };
    const how = { off: 'plain', keyfile: 'keyfile', passphrase: 'passphrase' }[args.mode];
    const rows = [
      { text: PHRASE, subject: 'deploy_notes', how: how || 'keyfile' },
      { text: 'The xqalpha service listens on port 8443 behind the proxy.', subject: 'service_port', how: how || 'plain' },
      { text: 'Prefer tabs in Makefiles, spaces everywhere else. xqbravo', subject: 'style', how: how || 'keyfile' },
      { text: 'Backups run nightly to the xqcharlie bucket, 30 day retention.', subject: 'backups', how: how || 'plain' },
      { text: 'The customer asked for invoices in xqdelta format by Friday.', subject: 'invoice_format', how: how || 'lostkey' },
      { text: 'The xqecho migration is blocked on the schema review.', subject: 'migration_status', how: how || 'keyfile' },
    ];
    const deletedText = 'Old access code for the xqfoxtrot sandbox: 4471-ABBA-0098.';

    const raw = new Database(dbPath);
    raw.pragma('journal_mode = WAL');
    raw.pragma('foreign_keys = ON');
    raw.exec(OLD_SCHEMA);
    raw.prepare('INSERT INTO schema_version (version) VALUES (3)').run();
    const insertMemory = raw.prepare('INSERT INTO memories (content, subject, category, project_id, tags) VALUES (?, ?, ?, ?, ?)');
    // 3.33.3 ftsUpsert: the plaintext goes into the index.
    const insertIndex = raw.prepare('INSERT OR REPLACE INTO memories_fts(rowid, subject, content, category, tags) VALUES (?, ?, ?, ?, ?)');
    const fixture = [];
    for (const [i, row] of rows.entries()) {
      const id = Number(insertMemory.run(seal(row.text, row.how), row.subject, 'general', 'p', '[]').lastInsertRowid);
      insertIndex.run(id, row.subject, row.text, 'general', '[]');
      fixture.push({ id, text: row.text, subject: row.subject, how: row.how });
      // Put the first half in the database file itself, leave the rest in the log.
      if (i === 2) raw.pragma('wal_checkpoint(TRUNCATE)');
    }
    // The 3.33.3 bulk delete: the row goes, its index entry stays.
    const deletedId = Number(insertMemory.run(seal(deletedText, how === 'plain' ? 'plain' : how || 'keyfile'), 'old_key', 'general', 'p', '[]').lastInsertRowid);
    insertIndex.run(deletedId, 'old_key', deletedText, 'general', '[]');
    raw.prepare('DELETE FROM memories WHERE id = ?').run(deletedId);

    if (args.halfMigrated) {
      // As if a newer version had replaced the index and then been killed
      // before it could index anything or clean the file.
      raw.exec('DROP TABLE memories_fts');
      raw.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(subject, content, category, tags, content='', contentless_delete=1, detail=none)");
    }
    result = { fixture, deletedText, deletedId, hashes: rowHashes(raw), count: memoryIds(raw).length };
  }

  // --- Open a database with this version and check what the migration did ---
  else if (scenario === 'open') {
    const expect = args.expect;
    const hashesBefore = args.hashes;
    let reader = null;
    if (args.holdReader) {
      // Another process with the database open in the middle of a read.
      reader = new Database(dbPath);
      reader.exec('BEGIN');
      reader.prepare('SELECT COUNT(*) FROM memories').get();
    }

    const { LocalStorage } = await load('storage-local.js');
    const localDb = await load('local-db.js');
    const storage = new LocalStorage();
    const db = localDb.getDb(); // the migration runs here
    const done = localDb.getFtsMaintenance();

    // The memories table: same rows, same bytes.
    assert.equal(memoryIds(db).length, args.count, 'row count of memories is unchanged');
    assert.deepEqual(rowHashes(db), hashesBefore, 'no memories row was altered');

    assert.equal(done.rebuilt, expect.rebuilt, 'rebuilt: ' + JSON.stringify(done));
    assert.equal(done.indexed, expect.indexed, 'indexed: ' + JSON.stringify(done));
    assert.equal(done.skipped, expect.skipped, 'skipped: ' + JSON.stringify(done));
    assert.equal(done.vacuumed, expect.vacuumed, 'vacuumed: ' + JSON.stringify(done));
    assert.equal(version(db), expect.version, 'schema version');
    assert.match(ftsDdl(db), /content=''.*detail=none/);
    assert.ok(!db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'memories_fts_%'").pluck().all().includes('memories_fts_content'));
    if (expect.error) assert.match(done.error || '', new RegExp(expect.error));
    else assert.equal(done.error, undefined);

    // The files, straight after the migration and before anything else is written.
    const checkFiles = () => {
      if (expect.vacuumed || expect.version === 4) {
        assert.deepEqual(shadowHits(db, args.gone), [], 'no text in the FTS shadow tables');
        assert.deepEqual(rawHits(args.gone), [], 'no text in the database file or its log');
      } else if (args.stillThere) {
        assert.ok(rawHits(args.stillThere).length > 0, 'not cleaned yet, as reported');
      }
    };
    checkFiles();
    for (const [needle, times] of Object.entries(args.once || {})) {
      assert.equal(rawCount(needle), times, '"' + needle + '" is in the files ' + times + ' time(s): only where the memories table itself holds it');
    }

    // Unreadable rows are still in the table, and not in the index.
    for (const id of args.unreadable) {
      assert.ok(memoryIds(db).includes(id), 'unreadable memory ' + id + ' was kept');
      assert.ok(!indexedIds(db).includes(id), 'unreadable memory ' + id + ' is not indexed');
    }
    assert.deepEqual(indexedIds(db), memoryIds(db).filter((id) => !args.unreadable.includes(id)));
    // The entry 3.33.3 left behind for a deleted memory is gone with the old index.
    assert.ok(!indexedIds(db).includes(args.deletedId));
    assert.equal(localDb.ftsSearch('xqfoxtrot', 10), null);

    if (!args.openOnly) {
      // Every memory still reads back as it was written, and search works.
      const listed = (await storage.listMemories({ limit: 100 })).memories;
      assert.equal(listed.length, args.count);
      const readable = args.fixture.filter((f) => !args.unreadable.includes(f.id));
      for (const f of readable) {
        assert.equal(listed.find((m) => m.id === f.id).content, f.text, 'memory ' + f.id + ' decrypts to its original text');
        const word = f.text.match(/xq[a-z0-9]+/)[0];
        assert.ok((localDb.ftsSearch(word, 10) || []).some((h) => h.id === f.id), 'memory ' + f.id + ' is found by ' + word);
        assert.ok((localDb.ftsSearch(f.subject, 10) || []).some((h) => h.id === f.id), 'memory ' + f.id + ' is found by subject');
        const recalled = (await storage.recallMemories({ query: word, project_id: 'p', scope: 'all', limit: 5 })).memories;
        assert.equal(recalled[0].content, f.text);
      }
      // Recall bumps reference_count; the content column is still untouched.
      assert.deepEqual(rowHashes(db), hashesBefore);
      checkFiles();
    }
    if (reader) { reader.exec('COMMIT'); reader.close(); }
    result = { done };
  }

  // --- Encryption on its own ---
  else if (scenario === 'encryption') {
    const encryption = await load('encryption.js');
    const saltFile = join(dirname(dbPath), 'encryption.salt');
    assert.equal(encryption.SALT_FILE, saltFile, 'the salt lives beside the database');
    const sealed = encryption.encrypt(PHRASE);
    assert.match(sealed, /^QE2:[0-9a-f]{8}:[A-Za-z0-9+/=]+$/, 'new prefix on the passphrase path');
    assert.ok(encryption.isEncrypted(sealed));
    assert.equal(encryption.decrypt(sealed), PHRASE);
    assert.notEqual(encryption.encrypt(PHRASE), sealed, 'a fresh IV every time');
    const salt = readFileSync(saltFile, 'utf-8');
    assert.match(salt, /^[0-9a-f]{64}$/, '32 random bytes, hex');
    assert.equal(createHash('sha256').update(Buffer.from(salt, 'hex')).digest('hex').slice(0, 8), sealed.slice(4, 12), 'the value names its salt');
    if (process.platform !== 'win32') assert.equal(statSync(saltFile).mode & 0o777, 0o600);
    assert.equal(existsSync(join(config.FLAG_DIR, 'encryption.key')), false, 'the passphrase path writes no key file');
    assert.equal(encryption.getEncryptionInfo().saltFile, saltFile);

    // A value written by 3.33.3 under the same passphrase (fixed salt, QE1) still opens.
    const old = sealQE1(PHRASE, oldPassphraseKey(PASSPHRASE));
    assert.equal(encryption.decrypt(old), PHRASE, 'old-prefix passphrase ciphertext still decrypts');
    assert.deepEqual(encryption.tryDecrypt(old), { ok: true, text: PHRASE });
    // Plain text passes through, including text that merely looks like a prefix.
    assert.equal(encryption.decrypt('plain words'), 'plain words');
    assert.equal(encryption.decrypt('QE2: not a sealed value'), 'QE2: not a sealed value');
    // A QE1 value nobody can open comes back unchanged, as before, and says so when asked.
    const lost = sealQE1(PHRASE, randomBytes(32));
    assert.equal(encryption.decrypt(lost), lost);
    assert.equal(encryption.tryDecrypt(lost).ok, false);

    if (args.foreign) {
      // A value from another install: same passphrase, different salt.
      const outcome = encryption.tryDecrypt(args.foreign);
      assert.equal(outcome.ok, false, 'the same passphrase gives a different key on another install');
      assert.ok(outcome.reason.includes(args.foreign.slice(4, 12)) && outcome.reason.includes(sealed.slice(4, 12)), outcome.reason);
      assert.ok(outcome.reason.includes(saltFile), outcome.reason);
      assert.match(encryption.decrypt(args.foreign), /^\[CogmemAi could not decrypt this memory\. /);
    }
    result = { sealed, salt };
  }

  // --- Storage calls for the scenarios that move files between installs ---
  else if (scenario === 'save') {
    const { LocalStorage } = await load('storage-local.js');
    const storage = new LocalStorage();
    const saved = await storage.saveMemory({ content: args.content, subject: args.subject, project_id: 'p' });
    const db = (await load('local-db.js')).getDb();
    result = { id: Number(saved.memory_id), stored: db.prepare('SELECT content FROM memories WHERE id = ?').get(Number(saved.memory_id)).content };
  } else if (scenario === 'list') {
    const { LocalStorage } = await load('storage-local.js');
    const encryption = await load('encryption.js');
    const localDb = await load('local-db.js');
    const memories = (await new LocalStorage().listMemories({ limit: 100, sort_by: 'created' })).memories;
    const db = localDb.getDb();
    result = {
      contents: Object.fromEntries(memories.map((m) => [m.subject, m.content])),
      stored: Object.fromEntries(db.prepare('SELECT subject, content FROM memories').all().map((r) => [r.subject, r.content])),
      saltFile: encryption.SALT_FILE,
      saltFileExists: existsSync(encryption.SALT_FILE),
      done: localDb.getFtsMaintenance(),
    };
  } else {
    abort('unknown scenario ' + scenario);
  }

  writeSync(1, 'RESULT ' + JSON.stringify(result) + '\n');
  if (args.kill) {
    // The way an MCP client ends a server: no close, the write-ahead log stays on disk.
    process.kill(process.pid, 'SIGKILL');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  }
  try { (await load('local-db.js')).closeDb(); } catch { /* never opened */ }
  process.exit(0);
}

// -----------------------------------------------------------------------------
// Parent side: the tests.
// -----------------------------------------------------------------------------

async function parent() {
  const { test, after } = await import('node:test');
  const assert = (await import('node:assert/strict')).default;

  const ROOT = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX));
  const REAL_DIR = join(homedir(), '.cogmemai');
  after(() => rmSync(ROOT, { recursive: true, force: true }));

  let installs = 0;
  /** A fresh scratch home with its own data folder. */
  const install = () => {
    const home = join(ROOT, `install-${++installs}`);
    mkdirSync(home, { recursive: true });
    return { home, dataDir: join(home, '.cogmemai'), db: join(home, '.cogmemai', 'local.db') };
  };

  const run = (scenario, at, { env = {}, args = {}, db } = {}) => {
    const childEnv = { ...process.env };
    for (const name of Object.keys(childEnv)) {
      if (/^(COGMEMAI_|NODE_TEST|MCP_)/i.test(name)) delete childEnv[name];
    }
    Object.assign(childEnv, {
      HOME: at.home,
      USERPROFILE: at.home,
      COGMEMAI_LOCAL_DB: db || at.db,
      COGMEMAI_LOCALINDEX_SCENARIO: scenario,
      COGMEMAI_LOCALINDEX_ROOT: ROOT,
      COGMEMAI_LOCALINDEX_REAL_DIR: REAL_DIR,
      COGMEMAI_LOCALINDEX_ARGS: JSON.stringify(args),
      ...env,
    });
    const out = spawnSync(process.execPath, [SELF], { env: childEnv, encoding: 'utf8', timeout: 120_000 });
    const line = (out.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('RESULT ')).pop();
    assert.ok(line, `scenario "${scenario}" did not finish (exit ${out.status}):\n${out.stderr}\n${out.stdout}`);
    return { ...JSON.parse(line.slice(7)), stderr: out.stderr };
  };

  /** Which needles are readable in any file of a data folder, with every process gone. */
  const folderHits = (dir, needles) => {
    const hits = [];
    for (const name of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, name));
      for (const needle of needles) if (bytes.includes(needle)) hits.push(`${name}: ${needle}`);
    }
    return hits;
  };
  const fileSha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const PASS = { COGMEMAI_ENCRYPTION_KEY: PASSPHRASE };
  const OFF = { COGMEMAI_LOCAL_ENCRYPTION: 'off' };

  // --- A database made by this version ---

  test('key file: no memory text in the index, the database file or its log; search, update, delete, bulk delete, expiry and import all keep the index in step', () => {
    const at = install();
    const r = run('fresh', at, { args: { kill: true } });
    assert.equal(r.keyFile, true);
    assert.equal(r.saltFile, false, 'the key-file path is unchanged: no salt file');
    assert.ok(existsSync(at.db + '-wal'), 'the process was killed, so its log is still on disk');
    assert.deepEqual(folderHits(at.dataDir, r.needles), [], 'nothing readable after the process is gone');
  });

  test('passphrase: the same guarantees, with QE2 ciphertext and a salt file', () => {
    const at = install();
    const r = run('fresh', at, { env: PASS, args: { kill: true } });
    assert.equal(r.keyFile, false);
    assert.equal(r.saltFile, true);
    assert.deepEqual(folderHits(at.dataDir, r.needles), []);
  });

  test('encryption off: the index still holds no text, and deleted, expired and replaced text leaves the files', () => {
    const at = install();
    const r = run('fresh', at, { env: OFF, args: { kill: true } });
    assert.deepEqual(folderHits(at.dataDir, r.needles), []);
  });

  test('an SQLite without contentless_delete: the same behaviour through the FTS5 delete command', () => {
    const at = install();
    const r = run('delete-command', at, { args: { kill: true } });
    assert.deepEqual(folderHits(at.dataDir, r.needles), []);
  });

  // --- Migration from 3.33.3 ---

  const allText = (built) => [...built.fixture.flatMap((f) => variants(f.text)), ...variants(built.deletedText)];

  /** Build an old database, prove the text is readable in it, then return what the open scenario needs. */
  const buildOld = (at, mode, extra = {}) => {
    const env = mode === 'passphrase' ? PASS : mode === 'off' ? OFF : {};
    const built = run('build-old', at, { env, args: { mode, kill: true, ...extra } });
    assert.ok(folderHits(at.dataDir, [PHRASE]).length > 0, 'precondition: the old database holds the text in the clear');
    assert.ok(folderHits(at.dataDir, [built.deletedText]).length > 0, 'precondition: and the text of a deleted memory');
    const unreadable = built.fixture.filter((f) => f.how === 'lostkey').map((f) => f.id);
    return {
      env,
      built,
      args: { fixture: built.fixture, hashes: built.hashes, count: built.count, deletedId: built.deletedId, unreadable },
    };
  };

  for (const mode of ['keyfile', 'passphrase']) {
    test(`migration, ${mode}: the old index is replaced, the text leaves the file, every row is byte for byte the same, and a second open does nothing`, () => {
      const at = install();
      const { env, built, args } = buildOld(at, mode);
      const n = built.count;

      run('open', at, { env, args: { ...args, gone: allText(built), expect: { rebuilt: true, indexed: n, skipped: 0, vacuumed: true, version: 4 }, kill: true } });
      assert.deepEqual(folderHits(at.dataDir, allText(built)), [], 'nothing readable after the process is gone');

      const again = { ...args, gone: allText(built), expect: { rebuilt: false, indexed: 0, skipped: 0, vacuumed: false, version: 4 } };
      run('open', at, { env, args: again });
      const before = fileSha(at.db);
      const second = run('open', at, { env, args: { ...again, openOnly: true } });
      assert.equal(fileSha(at.db), before, 'a further open leaves the database file byte for byte the same');
      assert.equal(second.stderr.includes('search index'), false, 'and has nothing to report');
      assert.deepEqual(folderHits(at.dataDir, allText(built)), []);
    });
  }

  test('migration, encryption off: the second copy and the deleted text leave the file; the memories table is the only place the text is', () => {
    const at = install();
    const { env, built, args } = buildOld(at, 'off');
    const once = Object.fromEntries(built.fixture.map((f) => [f.text, 1]));
    run('open', at, {
      env,
      args: { ...args, gone: variants(built.deletedText), once, expect: { rebuilt: true, indexed: built.count, skipped: 0, vacuumed: true, version: 4 } },
    });
    assert.deepEqual(folderHits(at.dataDir, variants(built.deletedText)), []);
  });

  test('migration, mixed rows: plaintext and encrypted rows are both indexed, a row that cannot be decrypted is counted, kept and left out, on every open', () => {
    const at = install();
    const { env, built, args } = buildOld(at, 'mixed');
    assert.equal(args.unreadable.length, 1);
    const encryptedText = built.fixture.filter((f) => f.how !== 'plain').flatMap((f) => variants(f.text));
    const gone = [...encryptedText, ...variants(built.deletedText)];
    const first = run('open', at, { env, args: { ...args, gone, expect: { rebuilt: true, indexed: built.count - 1, skipped: 1, vacuumed: true, version: 4 }, kill: true } });
    assert.match(first.stderr, /1 skipped/);
    assert.deepEqual(folderHits(at.dataDir, gone), []);
    run('open', at, { env, args: { ...args, gone, expect: { rebuilt: false, indexed: 0, skipped: 1, vacuumed: false, version: 4 } } });
  });

  test('migration without the key: every row is kept and counted, the text still leaves the file, and the first open that has the key indexes them', () => {
    const at = install();
    const { built, args } = buildOld(at, 'passphrase');
    const n = built.count;
    const everything = built.fixture.map((f) => f.id);
    // Opened without the passphrase: nothing can be decrypted.
    run('open', at, { args: { ...args, unreadable: everything, gone: allText(built), expect: { rebuilt: true, indexed: 0, skipped: n, vacuumed: true, version: 4 } } });
    assert.deepEqual(folderHits(at.dataDir, allText(built)), []);
    // Opened with it: the rebuild completes now.
    run('open', at, { env: PASS, args: { ...args, gone: allText(built), expect: { rebuilt: false, indexed: n, skipped: 0, vacuumed: false, version: 4 } } });
    run('open', at, { env: PASS, args: { ...args, gone: allText(built), expect: { rebuilt: false, indexed: 0, skipped: 0, vacuumed: false, version: 4 } } });
  });

  test('migration interrupted after the index was replaced: the next open indexes the rows and cleans the file', () => {
    const at = install();
    const { env, built, args } = buildOld(at, 'keyfile', { halfMigrated: true });
    run('open', at, { env, args: { ...args, gone: allText(built), expect: { rebuilt: false, indexed: built.count, skipped: 0, vacuumed: true, version: 4 }, kill: true } });
    assert.deepEqual(folderHits(at.dataDir, allText(built)), []);
  });

  test('migration while another process holds the database: nothing is lost, it is not recorded as finished, and the next open finishes it', () => {
    const at = install();
    const { env, built, args } = buildOld(at, 'keyfile');
    const held = run('open', at, {
      env,
      args: { ...args, holdReader: true, stillThere: [PHRASE], expect: { rebuilt: true, indexed: built.count, skipped: 0, vacuumed: false, version: 3, error: 'will retry on the next start' } },
    });
    assert.match(held.stderr, /will retry on the next start/);
    run('open', at, { env, args: { ...args, gone: allText(built), expect: { rebuilt: false, indexed: 0, skipped: 0, vacuumed: true, version: 4 } } });
    assert.deepEqual(folderHits(at.dataDir, allText(built)), []);
  });

  // --- The passphrase salt ---

  test('passphrase: a random salt per install, a new prefix, and 3.33.3 ciphertext still decrypts', () => {
    const one = install();
    const two = install();
    const a = run('encryption', one, { env: PASS });
    const b = run('encryption', two, { env: PASS, args: { foreign: a.sealed } });
    assert.notEqual(a.salt, b.salt, 'two installs, two salts');
    assert.notEqual(a.sealed.slice(4, 12), b.sealed.slice(4, 12));
    // A second run on the same install keeps its salt.
    assert.equal(run('encryption', one, { env: PASS }).salt, a.salt);
  });

  test('the salt file is kept beside the database, wherever the database is', () => {
    const at = install();
    const custom = join(at.home, 'elsewhere', 'memories.db');
    mkdirSync(dirname(custom), { recursive: true });
    run('encryption', at, { env: PASS, db: custom });
    assert.ok(existsSync(join(at.home, 'elsewhere', 'encryption.salt')));
    assert.equal(existsSync(join(at.dataDir, 'encryption.salt')), false);
  });

  test('a database moved to another machine without its salt file says exactly what is missing, and reads again once the file is there', () => {
    const from = install();
    const to = install();
    const saved = run('save', from, { env: PASS, args: { content: PHRASE, subject: 'moved_row' } });
    assert.match(saved.stored, /^QE2:/);
    mkdirSync(to.dataDir, { recursive: true });
    copyFileSync(from.db, to.db);

    const missing = run('list', to, { env: PASS });
    const message = missing.contents.moved_row;
    assert.match(message, /^\[CogmemAi could not decrypt this memory\. /);
    assert.ok(message.includes('the salt file is missing: ' + missing.saltFile), message);
    assert.ok(message.includes('encryption.salt (salt id ' + saved.stored.slice(4, 12) + ')'), message);
    assert.ok(message.includes('The passphrase alone is not enough'), message);
    assert.equal(missing.saltFileExists, false, 'reading never creates a salt');
    assert.equal(missing.stored.moved_row, saved.stored, 'the row is untouched');

    // A memory saved on the new machine first gets a salt of its own; the message then names both.
    run('save', to, { env: PASS, args: { content: 'saved on the new machine', subject: 'new_row' } });
    const mismatch = run('list', to, { env: PASS });
    assert.ok(mismatch.contents.moved_row.includes('It needs the salt file with salt id ' + saved.stored.slice(4, 12)), mismatch.contents.moved_row);
    assert.equal(mismatch.contents.new_row, 'saved on the new machine');

    // With the original salt file in place the moved row reads again.
    copyFileSync(join(from.dataDir, 'encryption.salt'), join(to.dataDir, 'encryption.salt'));
    const fixed = run('list', to, { env: PASS });
    assert.equal(fixed.contents.moved_row, PHRASE);
    assert.equal(fixed.stored.moved_row, saved.stored);
  });

  test('a passphrase added later does not hide what the key file wrote, and without it a QE2 row says the passphrase is not set', () => {
    const at = install();
    const first = run('save', at, { args: { content: 'written under the key file', subject: 'keyfile_row' } });
    assert.match(first.stored, /^QE1:/);
    const second = run('save', at, { env: PASS, args: { content: 'written under the passphrase', subject: 'passphrase_row' } });
    assert.match(second.stored, /^QE2:/);

    const withPassphrase = run('list', at, { env: PASS });
    assert.equal(withPassphrase.contents.keyfile_row, 'written under the key file');
    assert.equal(withPassphrase.contents.passphrase_row, 'written under the passphrase');
    assert.equal(withPassphrase.stored.keyfile_row, first.stored, 'existing rows are not re-encrypted');

    const without = run('list', at);
    assert.equal(without.contents.keyfile_row, 'written under the key file');
    assert.match(without.contents.passphrase_row, /COGMEMAI_ENCRYPTION_KEY is not set/);
  });

  // --- File modes (POSIX; Windows uses the access list of the user profile) ---

  const posix = process.platform !== 'win32';
  const mode = (file) => statSync(file).mode & 0o777;
  /** The database, its write-ahead log and its shared-memory file. The child is killed, so all three are on disk. */
  const dbFilesOf = (db) => [db, db + '-wal', db + '-shm'];

  test('the database, its log and its shared-memory file are readable by their owner only, and so is ~/.cogmemai', { skip: !posix }, () => {
    const at = install();
    run('save', at, { args: { content: 'a row to make the files', subject: 'modes_row', kill: true } });
    for (const file of dbFilesOf(at.db)) {
      assert.ok(existsSync(file), `${basename(file)} is on disk`);
      assert.equal(mode(file), 0o600, `${basename(file)} is 0600`);
    }
    assert.equal(mode(at.dataDir), 0o700, 'the data folder is 0700');
    assert.equal(mode(join(at.dataDir, 'encryption.key')), 0o600, 'the key file is 0600, as before');
  });

  test('a database made with open modes by an earlier version is closed to other users the next time it is opened', { skip: !posix }, () => {
    const at = install();
    run('save', at, { args: { content: 'written first', subject: 'first_row' } });
    chmodSync(at.db, 0o644);
    chmodSync(at.dataDir, 0o755);
    const before = run('list', at);
    assert.equal(before.contents.first_row, 'written first', 'the rows read as before');
    run('save', at, { args: { content: 'written second', subject: 'second_row', kill: true } });
    for (const file of dbFilesOf(at.db)) assert.equal(mode(file), 0o600, `${basename(file)} is 0600`);
    assert.equal(mode(at.dataDir), 0o700);
  });

  test('a folder named by COGMEMAI_LOCAL_DB keeps its own mode; only the database files in it are closed', { skip: !posix }, () => {
    const at = install();
    const shared = join(at.home, 'shared-folder');
    mkdirSync(shared, { recursive: true });
    chmodSync(shared, 0o755);
    const custom = join(shared, 'memories.db');
    run('save', at, { db: custom, args: { content: 'kept in a folder of its own', subject: 'custom_row', kill: true } });
    for (const file of dbFilesOf(custom)) assert.equal(mode(file), 0o600, `${basename(file)} is 0600`);
    assert.equal(mode(shared), 0o755, 'the folder is left as it was');
  });
}

if (process.env.COGMEMAI_LOCALINDEX_SCENARIO) {
  await child(process.env.COGMEMAI_LOCALINDEX_SCENARIO);
} else {
  await parent();
}
