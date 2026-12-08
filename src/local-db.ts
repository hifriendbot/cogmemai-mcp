/**
 * CogmemAi local SQLite database — schema, initialization, and query helpers.
 */

import Database from 'better-sqlite3';
import { mkdirSync, chmodSync, openSync, closeSync } from 'fs';
import { dirname, resolve } from 'path';
import { LOCAL_DB_PATH, FLAG_DIR } from './config.js';
import { tryDecrypt } from './encryption.js';

let db: Database.Database | null = null;

const SCHEMA_VERSION = 2;

// The schema version at which the search index no longer keeps a copy of the text.
const FTS_CONTENTLESS_VERSION = 4;

/**
 * How memories_fts is built, read from its own CREATE statement:
 * - contentless_delete: token index only, rows removed with DELETE (SQLite 3.43+).
 * - delete_command:     token index only, on an older SQLite. A row can only be
 *                       removed with the FTS5 'delete' command, which needs the
 *                       exact text that was indexed.
 * - stored:             the 3.33.3 format, which kept its own full copy of the
 *                       text. Only seen if the v4 migration has not run yet.
 * - none:               no index (FTS5 not available). Search falls back to keywords.
 */
type FtsMode = 'contentless_delete' | 'delete_command' | 'stored' | 'none';

/** The plaintext that is (or was) indexed for one memory. */
export interface FtsText { subject: string; content: string; category: string; tags: string }

/** What the last open did to the search index. For diagnostics and tests. */
export interface FtsMaintenance {
  /** How memories_fts is built on this connection. */
  mode: FtsMode;
  /** True when this open replaced the old text-storing index. */
  rebuilt: boolean;
  /** Rows added to the index by this open. */
  indexed: number;
  /** Rows left out because their content could not be decrypted. Never deleted; retried on every open. */
  skipped: number;
  /** True when this open ran the one-time VACUUM that removes the old plaintext pages. */
  vacuumed: boolean;
  /** Set when a step failed. The step is retried on the next open. */
  error?: string;
}

let ftsMode: FtsMode | null = null;
let ftsMaintenance: FtsMaintenance = { mode: 'none', rebuilt: false, indexed: 0, skipped: 0, vacuumed: false };

/**
 * Owner-only permissions on the database files (3.34.1): 0600 on local.db and
 * on its write-ahead log and shared-memory file, and 0700 on the folder when
 * that folder is ~/.cogmemai. A folder named by COGMEMAI_LOCAL_DB is left as
 * it is, because it may hold other things. Every step is allowed to fail: a
 * file that is not there yet, a file owned by someone else, or Windows, where
 * the access list of the user profile applies instead. Never throws.
 */
function restrictPermissions(): void {
  const dir = dirname(LOCAL_DB_PATH);
  try {
    if (resolve(dir) === resolve(FLAG_DIR)) chmodSync(dir, 0o700);
  } catch {
    // Not ours to change.
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      chmodSync(LOCAL_DB_PATH + suffix, 0o600);
    } catch {
      // Not there yet.
    }
  }
}

/**
 * Get or create the SQLite database connection.
 */
export function getDb(): Database.Database {
  if (db) return db;

  // Ensure directory exists
  mkdirSync(dirname(LOCAL_DB_PATH), { recursive: true });

  // Create the file owner-only before SQLite opens it: SQLite gives the
  // write-ahead log and the shared-memory file the mode of the database file.
  try {
    closeSync(openSync(LOCAL_DB_PATH, 'a', 0o600));
  } catch {
    // If the file cannot be created, opening it below raises the error.
  }
  restrictPermissions();

  db = new Database(LOCAL_DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // Deleted rows and freed pages are overwritten with zeros instead of being
  // left readable in the file (reported privately 2026-12-02).
  db.pragma('secure_delete = ON');

  ftsMode = null;
  initSchema(db);
  restrictPermissions(); // the log and the shared-memory file exist now
  return db;
}

/**
 * Close the database connection.
 */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
    ftsMode = null;
  }
}

/**
 * What the most recent open did to the search index (migration, rows indexed,
 * rows skipped because they could not be decrypted).
 */
export function getFtsMaintenance(): FtsMaintenance {
  return { ...ftsMaintenance };
}

/**
 * Initialize database schema and run migrations.
 */
function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER NOT NULL
    );
  `);

  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as
    | { version: number }
    | undefined;
  const currentVersion = row?.version ?? 0;

  if (currentVersion < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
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

      CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id);
      CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(memory_type);
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
      CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_subject ON memories(subject);
      CREATE INDEX IF NOT EXISTS idx_memories_synced ON memories(synced);

      CREATE TABLE IF NOT EXISTS tasks (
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

      CREATE TABLE IF NOT EXISTS memory_tags (
        memory_id INTEGER NOT NULL,
        tag TEXT NOT NULL,
        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,
        UNIQUE(memory_id, tag)
      );

      CREATE INDEX IF NOT EXISTS idx_tags_tag ON memory_tags(tag);

      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id INTEGER NOT NULL,
        feedback_type TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS session_summaries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT,
        summary TEXT NOT NULL,
        session_id TEXT,
        synced INTEGER DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Set schema version after v1
    if (currentVersion === 0) {
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
    }
  }

  // ── Schema v2: FTS5 full-text search ─────────────────────
  if (currentVersion < 2) {
    // v2 used to create memories_fts as an ordinary FTS5 table, which stored
    // its own readable copy of every memory. The index is now created and
    // filled by the v4 step below, in a form that stores no text, so a new
    // database never has the old table at all.
    try {
      db.prepare('UPDATE schema_version SET version = ?').run(2);
    } catch {
      // Not fatal: the version is written again by the steps below.
    }
  }

  // ── Schema v3: provenance (was this observed, or only inferred?) ──
  //
  // NULL means nobody ever checked. A timestamp means the claim was confirmed
  // against something real at that moment. Mirrors last_verified on the cloud
  // side so an offline save carries the same signal a synced one does.
  //
  // Existing rows are deliberately left NULL rather than backfilled to "now":
  // they were written before anything tracked this, so the honest value is
  // "unknown", and stamping them verified would launder every past guess into
  // a checked fact, which is the exact failure this column exists to prevent.
  if (currentVersion < 3) {
    try {
      const cols = db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'last_verified')) {
        db.exec('ALTER TABLE memories ADD COLUMN last_verified TEXT;');
      }
      db.prepare('UPDATE schema_version SET version = ?').run(3);
    } catch {
      // Column already present, or an older SQLite without ALTER support.
      // Saving still works; the flag is simply not persisted offline.
    }
  }

  // --- Schema v4: the search index keeps tokens only, not the text ---
  //
  // Reported privately 2026-12-02: memories_fts was an ordinary FTS5 table, so
  // it held a second, unencrypted copy of every memory beside the encrypted
  // one, and bulk delete, expiry and import never kept it in step. v4 replaces
  // it with a contentless index (see createFtsIndex), rebuilds that from the
  // memories table, and then rewrites the file once so the old plaintext pages
  // are gone from it. The memories table itself is only read.
  ftsMaintenance = { mode: 'none', rebuilt: false, indexed: 0, skipped: 0, vacuumed: false };
  if (currentVersion < FTS_CONTENTLESS_VERSION) {
    migrateFtsToContentless(db);
  }

  // Every open: index any memory the index does not have yet. This is what
  // makes the rebuild safe when the right key was not available at migration
  // time (a row that cannot be decrypted is left out, not lost, and is picked
  // up by the first open that can read it), and it repairs an index that fell
  // behind for any other reason.
  indexMissingRows(db);
  ftsMaintenance.mode = currentFtsMode(db);
  if (ftsMaintenance.rebuilt || ftsMaintenance.error || ftsMaintenance.skipped > 0) {
    console.error(
      'CogmemAi local search index: ' +
      (ftsMaintenance.rebuilt ? 'rebuilt without a stored copy of the text; ' : '') +
      `${ftsMaintenance.indexed} indexed, ${ftsMaintenance.skipped} skipped` +
      (ftsMaintenance.skipped > 0 ? ' (could not be decrypted with the current key; kept as they are and tried again on the next start)' : '') +
      (ftsMaintenance.vacuumed ? '; old pages removed from the file' : '') +
      (ftsMaintenance.error ? `; ${ftsMaintenance.error}` : ''),
    );
  }
}

/** Classify memories_fts by its CREATE statement. */
function currentFtsMode(d: Database.Database): FtsMode {
  if (ftsMode) return ftsMode;
  let sql: string | undefined;
  try {
    sql = (d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'").get() as
      | { sql: string }
      | undefined)?.sql;
  } catch {
    sql = undefined;
  }
  if (!sql) return 'none'; // not cached: the table may be created later in this open
  const flat = sql.toLowerCase().replace(/\s+/g, '');
  if (!/[(,]content=(''|"")/.test(flat)) ftsMode = 'stored';
  else if (/[(,]contentless_delete=1/.test(flat)) ftsMode = 'contentless_delete';
  else ftsMode = 'delete_command';
  return ftsMode;
}

/**
 * Create the contentless search index.
 *
 * content='' : FTS5 stores the token index and nothing else. Search only ever
 *   read rowid and rank from this table and then loaded the rows from memories,
 *   so the stored copy was never needed.
 * detail=none: for each word the index records which memories contain it, and
 *   no positions. With positions (the default) the words of every memory can be
 *   read back out of the index in their original order, which is the text again
 *   in all but punctuation. Without them the index holds, per memory, an
 *   unordered set of words. The cost is that FTS5 cannot rank or match phrases
 *   on such a table, so ftsSearch does its own ranking.
 * contentless_delete=1 (SQLite 3.43+): rows can be removed with a plain DELETE.
 *   On an older SQLite the table is created without it and rows are removed
 *   with the 'delete' command instead; the 'secure-delete' option then makes
 *   FTS5 take the entries out of the index at once instead of masking them.
 */
function createFtsIndex(d: Database.Database): void {
  const columns = 'subject, content, category, tags';
  try {
    d.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(${columns}, content='', contentless_delete=1, detail=none);`);
  } catch {
    // FTS5 without contentless_delete (before SQLite 3.43), or no FTS5 at all,
    // in which case this second statement throws and the caller gives up.
    d.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(${columns}, content='', detail=none);`);
    try {
      d.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 1);");
    } catch {
      // Before SQLite 3.42: removed entries stay masked until FTS5 merges them away.
    }
  }
  ftsMode = null;
}

/**
 * Schema v4. Idempotent, and safe to interrupt at any point:
 *
 * 1. In one transaction: drop the old index, create the contentless one, index
 *    every memory that can be decrypted. If the process dies here the
 *    transaction rolls back and the next open starts again from the old index.
 * 2. VACUUM, then fold the write-ahead log into the database file and truncate
 *    it, so the dropped table's pages are in neither file any more.
 * 3. Only then record schema version 4. If the process dies between 1 and 3,
 *    the next open finds a contentless index, skips step 1 and repeats step 2.
 *
 * Nothing in here writes to the memories table, and nothing in here throws.
 */
function migrateFtsToContentless(d: Database.Database): void {
  try {
    const rebuild = d.transaction(() => {
      // Read the state again now that the write lock is held: another process
      // may have done this step in the meantime.
      ftsMode = null;
      const mode = currentFtsMode(d);
      if (mode === 'contentless_delete' || mode === 'delete_command') return false;
      d.exec('DROP TABLE IF EXISTS memories_fts;');
      createFtsIndex(d);
      indexMissingRows(d);
      return mode === 'stored'; // false for a database that had no index yet
    });
    ftsMaintenance.rebuilt = rebuild.immediate();
  } catch (err) {
    // Rolled back. The old index, if there was one, is still in place.
    ftsMode = null;
    const message = (err as Error).message || String(err);
    if (!/no such module/i.test(message)) {
      // Runs again on the next open.
      ftsMaintenance.error = `index rebuild did not complete, will retry on the next start (${message})`;
      return;
    }
    // This SQLite has no FTS5, so there never was an index holding text and
    // there is none to build. Search uses the keyword fallback. Carry on, so
    // the version is recorded and this is not attempted on every start.
  }

  try {
    d.exec('VACUUM;');
    const checkpoint = d.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (checkpoint[0]?.busy) {
      // Another connection is holding the old log open. The text may still be
      // in it, so do not record the migration as finished.
      ftsMaintenance.error = 'the write-ahead log could not be truncated because another process has the database open, will retry on the next start';
      return;
    }
    ftsMaintenance.vacuumed = true;
    d.prepare('UPDATE schema_version SET version = ?').run(FTS_CONTENTLESS_VERSION);
  } catch (err) {
    ftsMaintenance.error = `old pages were not removed from the file, will retry on the next start (${(err as Error).message})`;
  }
}

/**
 * Index every memory that is not in the search index yet. A row whose content
 * cannot be decrypted with the current key is counted and left out of the
 * index; it stays in the memories table exactly as it is. Never throws.
 */
function indexMissingRows(d: Database.Database): void {
  try {
    const mode = currentFtsMode(d);
    if (mode !== 'contentless_delete' && mode !== 'delete_command') return;

    const missing = d.prepare(
      'SELECT id, subject, content, category, tags FROM memories WHERE id NOT IN (SELECT rowid FROM memories_fts)'
    ).all() as Array<{ id: number; subject: string | null; content: string | null; category: string | null; tags: string | null }>;
    if (missing.length === 0) return;

    const insert = d.prepare('INSERT INTO memories_fts(rowid, subject, content, category, tags) VALUES (?, ?, ?, ?, ?)');
    const run = d.transaction(() => {
      let indexed = 0;
      let skipped = 0;
      for (const row of missing) {
        const plain = tryDecrypt(row.content || '');
        if (!plain.ok) { skipped++; continue; }
        insert.run(row.id, row.subject || '', plain.text || '', row.category || '', row.tags || '');
        indexed++;
      }
      return { indexed, skipped };
    });
    const counts = run();
    ftsMaintenance.indexed += counts.indexed;
    ftsMaintenance.skipped = counts.skipped;
  } catch (err) {
    if (!ftsMaintenance.error) ftsMaintenance.error = `indexing did not complete (${(err as Error).message})`;
  }
}

/**
 * The text the index holds for a memory, read back from the memories table.
 * Only the delete_command mode needs it (see ftsUpsert and ftsDelete); in every
 * other mode this returns null without reading anything. Call it BEFORE the
 * row is changed.
 */
export function ftsIndexedText(id: number): FtsText | null {
  try {
    const d = getDb();
    if (currentFtsMode(d) !== 'delete_command') return null;
    return readIndexedText(d, id);
  } catch {
    return null;
  }
}

function readIndexedText(d: Database.Database, id: number): FtsText | null {
  const indexed = d.prepare('SELECT rowid FROM memories_fts WHERE rowid = ?').get(id);
  if (!indexed) return null;
  const row = d.prepare('SELECT subject, content, category, tags FROM memories WHERE id = ?').get(id) as
    | { subject: string | null; content: string | null; category: string | null; tags: string | null }
    | undefined;
  if (!row) return null;
  const plain = tryDecrypt(row.content || '');
  if (!plain.ok) return null;
  return { subject: row.subject || '', content: plain.text || '', category: row.category || '', tags: row.tags || '' };
}

const FTS_INSERT = 'INSERT INTO memories_fts(rowid, subject, content, category, tags) VALUES (?, ?, ?, ?, ?)';
const FTS_DELETE_COMMAND =
  "INSERT INTO memories_fts(memories_fts, rowid, subject, content, category, tags) VALUES ('delete', ?, ?, ?, ?, ?)";

/**
 * Sync a memory row to the FTS5 index. Safe to call even if FTS5 is unavailable.
 *
 * The values are plaintext: FTS5 tokenizes them and keeps the tokens only.
 * For a row that is already indexed, pass `previous`, the value ftsIndexedText
 * returned before the row was changed. It is only used in delete_command mode,
 * where the old entry cannot be removed without the text it was built from.
 */
export function ftsUpsert(
  id: number, subject: string, content: string, category: string, tags: string,
  previous?: FtsText | null,
): void {
  try {
    const d = getDb();
    const mode = currentFtsMode(d);
    // 'stored' means the v4 migration has not been able to run on this open.
    // Writing here would put readable text back into the old table, so leave
    // it: the rebuild on the next successful open indexes every row anyway.
    if (mode === 'none' || mode === 'stored') return;

    if (mode === 'contentless_delete') {
      d.transaction(() => {
        d.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(id);
        d.prepare(FTS_INSERT).run(id, subject, content, category, tags);
      })();
      return;
    }

    // delete_command
    const indexed = d.prepare('SELECT rowid FROM memories_fts WHERE rowid = ?').get(id);
    if (indexed && !previous) {
      // The old entry cannot be taken out without its exact text, and adding a
      // second entry for the same row would corrupt the index. Leave it as it is.
      return;
    }
    d.transaction(() => {
      if (indexed && previous) {
        d.prepare(FTS_DELETE_COMMAND).run(id, previous.subject, previous.content, previous.category, previous.tags);
      }
      d.prepare(FTS_INSERT).run(id, subject, content, category, tags);
    })();
  } catch {
    // FTS5 not available - silently skip
  }
}

/**
 * Remove a memory from the FTS5 index. Safe to call even if FTS5 is unavailable.
 *
 * Call it BEFORE the row is deleted from the memories table: in delete_command
 * mode the entry can only be removed with the text it was built from, and that
 * text is read (and decrypted) from the row.
 */
export function ftsDelete(id: number): void {
  try {
    const d = getDb();
    const mode = currentFtsMode(d);
    if (mode === 'none') return;
    if (mode === 'delete_command') {
      const previous = readIndexedText(d, id);
      // Not indexed, or its text cannot be read back: nothing can be removed
      // safely. A leftover entry only ever points at a row that no longer
      // exists, and search loads rows from the memories table, so it is inert.
      if (!previous) return;
      d.prepare(FTS_DELETE_COMMAND).run(id, previous.subject, previous.content, previous.category, previous.tags);
      return;
    }
    d.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(id);
  } catch {
    // FTS5 not available - silently skip
  }
}

/**
 * Make deleted and replaced text unrecoverable from the files. Call it once
 * after a delete, an update or an expiry sweep (not once per row).
 *
 * A contentless_delete index only masks a removed row; its words stay in the
 * index until FTS5 next merges that part of it. 'optimize' forces the merge.
 * The checkpoint then moves everything out of the write-ahead log and
 * truncates it, because the log still holds the pages as they were before the
 * delete. With secure_delete on, the freed pages themselves are zeroed.
 */
export function scrubDeleted(): void {
  let d: Database.Database;
  try { d = getDb(); } catch { return; }
  try {
    if (currentFtsMode(d) === 'contentless_delete') {
      d.exec("INSERT INTO memories_fts(memories_fts) VALUES('optimize');");
    }
  } catch {
    // Not fatal: the entries stay masked and are merged away later.
  }
  try {
    d.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Not fatal: another connection is using the log. It is cleared by a later checkpoint.
  }
}

/**
 * Search the FTS5 index. Returns row IDs ranked by relevance, or null if FTS5 unavailable.
 *
 * rank follows the FTS5 convention: negative, and more negative is better.
 *
 * The index holds no positions (see createFtsIndex), so FTS5 cannot compute
 * bm25 or match phrases on it. Each query word is looked up on its own and the
 * ranking is done here: a memory scores the sum, over the query words it
 * contains, of that word's inverse document frequency. That is bm25 with the
 * term-frequency part fixed at 1, which is what bm25 comes to on short texts.
 * A query word that FTS5 would split into several tokens ("storage-local.ts")
 * matches a memory that contains all of them.
 */
export function ftsSearch(query: string, limit: number): Array<{ id: number; rank: number }> | null {
  try {
    const d = getDb();
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(w => w.length >= 2))];
    if (words.length === 0) return null;

    const total = (d.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n;
    const lookup = d.prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?').pluck();
    const scores = new Map<number, number>();

    for (const word of words) {
      // One quoted string per token, so nothing in the word is read as FTS5 syntax.
      const tokens = word.split(/[^\p{L}\p{N}\p{Co}]+/u).filter(Boolean);
      if (tokens.length === 0) continue;
      let ids: number[];
      try {
        ids = lookup.all(tokens.map(t => `"${t}"`).join(' AND ')) as number[];
      } catch {
        continue; // A token FTS5 splits differently than expected: skip this word only.
      }
      if (ids.length === 0) continue;
      const n = ids.length;
      const idf = Math.log(1 + (Math.max(total, n) - n + 0.5) / (n + 0.5));
      for (const id of ids) scores.set(id, (scores.get(id) || 0) + idf);
    }

    if (scores.size === 0) return null;
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || b[0] - a[0])
      .slice(0, limit)
      .map(([id, score]) => ({ id, rank: -score }));
  } catch {
    return null; // FTS5 not available
  }
}

/**
 * Compute expires_at from a TTL string like "7d", "24h", "30d".
 */
export function computeExpiresAt(ttl: string): string | null {
  const match = ttl.match(/^(\d+)(h|d)$/);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  const unit = match[2];
  const now = new Date();
  if (unit === 'h') now.setHours(now.getHours() + num);
  else if (unit === 'd') now.setDate(now.getDate() + num);
  return now.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}
