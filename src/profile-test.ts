/**
 * The recall test: ask questions whose answers should be in memory, and see
 * where each answer comes back.
 *
 *   cogmemai-mcp profile test questions.json [--min <percent>] [--json]
 *
 * It measures recall for one project, nothing else. Every question is one
 * ordinary recall, sent with `measure: true` so that a server that knows the
 * flag leaves the use counts of the memories alone. What is kept on disk is
 * scores, a hash of the questions and pass or fail per question: no question
 * text, no memory text.
 */

import { createHash } from 'crypto';
import { mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ApiError } from './api.js';
import { FLAG_DIR } from './config.js';
import { safeName, writeFileWhole } from './guard-hooks.js';

const TOP_N = 5;
const MAX_QUESTIONS = 100;
const MAX_QUERY_CHARS = 500; // the server reads no more of a query than this

// The server's per-minute limit clears after a minute without requests. Its monthly limit does not.
const MINUTE_LIMIT = /per minute|too many requests/i;
const PAUSE_SECONDS = 65;
const MAX_PAUSES = 3; // for one question

export interface RecallQuestion {
  question: string;
  /** Any one of these phrases counts. Empty when expect_id is used. */
  expect: string[];
  expect_id?: number;
}

export interface RecallTestResult {
  /** Position of the expected memory per question asked: 1 to 5, or 0 for a miss. */
  positions: number[];
  /** Set when the run stopped before the last question. */
  error?: string;
}

/** What is kept between runs. */
interface SavedRun {
  hash: string;
  total: number;
  first: number;
  top: number;
  /** Per question: was it in the top 5? */
  found: boolean[];
}

export const EXAMPLE_QUESTIONS = [
  { question: 'Why did we choose this database?', expect: 'a phrase from the memory that answers it' },
  { question: 'What broke the last deploy?', expect: ['one phrase', 'or another phrase'] },
  { question: 'How do we name migrations?', expect_id: 12345 },
];

const flat = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

// ── The questions file ────────────────────────────────────────

/** Read the questions out of the file's text. Throws with the number of the entry that is wrong. */
export function parseQuestions(text: string): RecallQuestion[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`The questions file is not valid JSON: ${(err as Error).message}`);
  }
  const list = Array.isArray(data) ? data : (data as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) throw new Error('The questions file must be a JSON array, or an object with a "questions" array.');
  if (list.length === 0) throw new Error('The questions file has no questions.');
  if (list.length > MAX_QUESTIONS) throw new Error(`The questions file has ${list.length} questions. The most is ${MAX_QUESTIONS}.`);

  return list.map((raw, i) => {
    const bad = (why: string) => new Error(`Entry ${i + 1}: ${why}`);
    if (!raw || typeof raw !== 'object') throw bad('must be an object with "question" and "expect" or "expect_id".');
    const e = raw as Record<string, unknown>;
    const question = typeof e.question === 'string' ? e.question.trim() : '';
    if (question.length < 2) throw bad('"question" must be text of at least 2 characters.');
    if (question.length > MAX_QUERY_CHARS) throw bad(`"question" is ${question.length} characters long. The most is ${MAX_QUERY_CHARS}.`);

    if (e.expect !== undefined && e.expect_id !== undefined) throw bad('use "expect" or "expect_id", not both.');
    if (e.expect_id !== undefined) {
      if (!Number.isInteger(e.expect_id) || (e.expect_id as number) < 1) throw bad('"expect_id" must be the id of a memory, a whole number.');
      return { question, expect: [], expect_id: e.expect_id as number };
    }
    if (e.expect === undefined) throw bad('needs "expect" or "expect_id".');
    const phrases = Array.isArray(e.expect) ? e.expect : [e.expect];
    if (phrases.length === 0 || !phrases.every((p) => typeof p === 'string' && flat(p) !== '')) {
      throw bad('"expect" must be a phrase, or a list of phrases, and none may be empty.');
    }
    return { question, expect: phrases as string[] };
  });
}

/** The file as text. Some shells write UTF-16, or a byte order mark, when output is redirected to a file. */
function readQuestionsFile(path: string): string {
  const raw = readFileSync(path);
  const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf-8');
  return text.replace(/^\uFEFF/, '');
}

// ── Scoring ───────────────────────────────────────────────────

/** Where the expected memory stands in a recall reply: 1 to 5, or 0 when it is not there. */
export function findPosition(q: RecallQuestion, memories: unknown[]): number {
  const phrases = q.expect.map(flat);
  const at = memories.slice(0, TOP_N).findIndex((m) => {
    if (!m || typeof m !== 'object') return false;
    const { id, content, subject } = m as Record<string, unknown>;
    if (q.expect_id !== undefined) return Number(id) === q.expect_id;
    const texts = [content, subject].map((t) => (typeof t === 'string' ? flat(t) : ''));
    return phrases.some((p) => texts.some((t) => t.includes(p)));
  });
  return at + 1;
}

export interface RecallClient {
  recallMemories(body: Record<string, unknown>): Promise<unknown>;
}

/** Waits out the per-minute limit. The tests pass their own. */
export type Wait = (ms: number) => Promise<unknown>;
const sleep: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ask the questions one after another. At the per-minute limit it waits and asks the same
 * question again. Any other error ends the run: the monthly limit does not go away by asking on.
 */
export async function runRecallTest(
  questions: RecallQuestion[],
  storage: RecallClient,
  project: string,
  { wait = sleep, onPause }: { wait?: Wait; onPause?: (asked: number) => void } = {}
): Promise<RecallTestResult> {
  const positions: number[] = [];
  let pauses = 0;
  while (positions.length < questions.length) {
    const q = questions[positions.length];
    try {
      const reply = (await storage.recallMemories({ query: q.question, project_id: project, limit: TOP_N, synthesize: false, measure: true })) as { memories?: unknown } | null;
      if (!Array.isArray(reply?.memories)) throw new Error('the server sent a reply without a list of memories');
      positions.push(findPosition(q, reply.memories));
      pauses = 0;
    } catch (err) {
      const said = err instanceof ApiError ? err.detail : err instanceof Error ? err.message : String(err);
      const canWait = err instanceof ApiError && err.status === 429 && MINUTE_LIMIT.test(said);
      if (!canWait || pauses === MAX_PAUSES) return { positions, error: said };
      pauses++;
      onPause?.(positions.length);
      await wait(PAUSE_SECONDS * 1000);
    }
  }
  return { positions };
}

/** Percent with one decimal at most. */
const percent = (n: number, of: number): number => Math.round((n / of) * 1000) / 10;

// ── The last run ──────────────────────────────────────────────

/** The same questions, in the same order, on the same project give the same hash. */
function questionsHash(questions: RecallQuestion[], project: string): string {
  const parts = questions.map((q) => [q.question, q.expect, q.expect_id ?? null]);
  return createHash('sha256').update(JSON.stringify([project, parts])).digest('hex');
}

function savedRunPath(project: string): string {
  return join(FLAG_DIR, `recall-test-${safeName(project)}.json`);
}

/** The last run, when it asked these questions on this project. */
function loadLastRun(project: string, hash: string, total: number): SavedRun | null {
  try {
    const run = JSON.parse(readFileSync(savedRunPath(project), 'utf-8')) as SavedRun;
    return run.hash === hash && Array.isArray(run.found) && run.found.length === total ? run : null;
  } catch {
    return null;
  }
}

// ── CLI ───────────────────────────────────────────────────────

interface TestArgs {
  file: string;
  min: number | null;
}

function parseArgs(args: string[]): TestArgs {
  const out: TestArgs = { file: '', min: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') continue;
    if (a === '--min' || a.startsWith('--min=')) {
      const raw = a === '--min' ? args[++i] : a.slice('--min='.length);
      const n = raw ? Number(raw) : NaN;
      if (!(n >= 0 && n <= 100)) throw new Error('--min takes a percent from 0 to 100.');
      out.min = n;
    } else if (a.startsWith('--')) {
      throw new Error(`Unknown option "${a}". The test takes --min <percent> and --json.`);
    } else if (!out.file) {
      out.file = a;
    } else {
      throw new Error('Name one questions file.');
    }
  }
  if (!out.file) throw new Error('Name the questions file: cogmemai-mcp profile test questions.json. For a sample: cogmemai-mcp profile test --example');
  return out;
}

/** The numbers of the entries for which `test` holds, counted from 1. */
const entries = (list: boolean[], test: (ok: boolean, i: number) => boolean): number[] =>
  list.flatMap((ok, i) => (test(ok, i) ? [i + 1] : []));

const numbers = (list: number[]): string => (list.length ? list.join(', ') : 'none');

export async function runRecallTestCli(args: string[], storage: RecallClient, project: string, wait?: Wait): Promise<void> {
  // With --json the output is one JSON object, errors included.
  const json = args.includes('--json');
  const say = (line: string): void => {
    if (!json) console.log(line);
  };
  const fail = (message: string, extra: Record<string, unknown> = {}): void => {
    if (json) console.log(JSON.stringify({ complete: false, ...extra, error: message }, null, 2));
    else console.error(message);
    process.exitCode = 1;
  };

  let opt: TestArgs;
  let questions: RecallQuestion[];
  try {
    opt = parseArgs(args);
    questions = parseQuestions(readQuestionsFile(opt.file));
  } catch (err) {
    return fail((err as Error).message);
  }

  const n = questions.length;
  say(`Recall test for project ${project}: ${n} question${n === 1 ? '' : 's'}.`);
  say("Each question uses one recall from your plan's monthly allowance.");
  say('');

  const { positions, error } = await runRecallTest(questions, storage, project, {
    wait,
    onPause: (asked) => say(`The server's per-minute limit was reached after ${asked} of ${n} questions. Waiting ${PAUSE_SECONDS} seconds, then going on.`),
  });
  if (error !== undefined) {
    return fail(`Stopped after ${positions.length} of ${n} questions, so there is no score: ${error}`, { project, questions: n, asked: positions.length });
  }

  const found = positions.map((p) => p > 0);
  const first = positions.filter((p) => p === 1).length;
  const top = found.filter(Boolean).length;
  const missed = entries(found, (ok) => !ok);

  const hash = questionsHash(questions, project);
  const last = loadLastRun(project, hash, n);
  const newlyFound = last ? entries(found, (ok, i) => ok && !last.found[i]) : [];
  const newlyMissed = last ? entries(found, (ok, i) => !ok && last.found[i]) : [];
  let note = '';
  try {
    const run: SavedRun = { hash, total: n, first, top, found };
    mkdirSync(FLAG_DIR, { recursive: true });
    writeFileWhole(savedRunPath(project), JSON.stringify(run));
  } catch (err) {
    note = `The scores could not be saved, so the next run has nothing to compare with: ${(err as Error).message}`;
  }

  const topPercent = percent(top, n);
  const passed = opt.min === null || topPercent >= opt.min;
  if (!passed) process.exitCode = 1;

  if (json) {
    const report = {
      complete: true,
      project,
      questions: n,
      found_first: first,
      found_first_percent: percent(first, n),
      found_top_5: top,
      found_top_5_percent: topPercent,
      positions,
      missed: missed.map((i) => ({ entry: i, question: questions[i - 1].question })),
      previous: last && { found_first: last.first, found_top_5: last.top, newly_found: newlyFound, newly_missed: newlyMissed },
      ...(opt.min === null ? {} : { min: opt.min, passed }),
      ...(note ? { note } : {}),
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  say(`Found first:        ${first} of ${n} (${percent(first, n)}%)`);
  say(`Found in the top ${TOP_N}: ${top} of ${n} (${topPercent}%)`);
  if (missed.length) {
    say('');
    say(`Not found in the top ${TOP_N}:`);
    for (const i of missed) say(`  ${i}. ${questions[i - 1].question}`);
  }
  say('');
  if (last) {
    say(`Last run with these questions: ${last.first} found first, ${last.top} in the top ${TOP_N}.`);
    say(`Newly found: ${numbers(newlyFound)}. Newly missed: ${numbers(newlyMissed)}.`);
  } else {
    say('There is no earlier run with these questions on this project to compare with.');
  }
  if (note) say(note);
  if (!passed) say(`Below the minimum of ${opt.min}% in the top ${TOP_N}.`);
}
