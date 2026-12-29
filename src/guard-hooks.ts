/**
 * CogmemAi Guard: hooks, rule cache and CLI.
 *
 * Everything with side effects lives here; the decision engine in guard.ts
 * stays pure so it can be tested without a filesystem.
 *
 *   hook pretooluse    PreToolUse on Bash. Reads the proposed command, judges
 *                      it against the static rules plus the cached remembered
 *                      rules for this project, logs the verdict, denies when
 *                      it must. No network: the cache is refreshed at session
 *                      start and by `guard sync`.
 *   hook guard-review  Stop. Reviews what changed in the working tree this
 *                      turn (secrets, version drift, deletions, duplicate
 *                      definitions) and asks CogmemAi for remembered landmines
 *                      near the touched files. Advisory only.
 *   guard sync         Refresh the remembered-rule cache for this project.
 *   guard status       Show what is cached and what the log says.
 *   guard intent       Print the cached intent document for this project.
 *   guard intent-status
 *                      The scoreboard: availability, latency, how often it
 *                      spoke, precision of graded notes, closed loops.
 *   guard intent-log [n]
 *                      The last n notes shown, numbered, with their grades.
 *   guard intent-grade [#] right|wrong [why]
 *                      Grade a note. Precision is the number that decides
 *                      whether the review earns its place.
 *   guard test <cmd>   Judge a command without running it.
 *   guard log [n]      Show the last n verdicts.
 *   guard install      Add the guard hooks to ~/.claude/settings.json.
 *   guard check <cmd>  Judge a command for the shell adapter: exit 0 allow,
 *                      exit 2 deny with the reason on stderr.
 *   guard shell-install / shell-remove
 *                      The shell adapter. Every agent eventually runs
 *                      `bash -c "<command>"`, and non-interactive bash
 *                      sources the file named in BASH_ENV first, with the
 *                      whole command in BASH_EXECUTION_STRING. A sourced
 *                      script hands that string to `guard check` and exits
 *                      before anything runs when it is denied. One engine,
 *                      one rule cache, one log, for every tool that opens
 *                      a shell: Cursor, Codex, Gemini CLI, plain scripts.
 */

import { execSync } from 'child_process';
import { gitRaw } from './exec.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { API_BASE, FLAG_DIR, HOOK_FETCH_TIMEOUT_MS, VERSION } from './config.js';
import {
  compileMemoryRules,
  decide,
  formatIntentStatus,
  intentAsRuleMemory,
  pickNoteForGrade,
  redact,
  summarizeIntentLog,
  type DroppedPattern,
  type MemoryRule,
  type RuleFault,
  type Verdict,
} from './guard.js';
import { logIntent, readIntentLog, reviewWorkingTree } from './guard-review.js';
import { cloudAllowed, intentReviewEnabled } from './privacy.js';

export const GUARD_LOG_PATH = process.env.COGMEMAI_GUARD_LOG || join(FLAG_DIR, 'guard-verdicts.jsonl');
const GUARD_LOG_MAX_BYTES = 2 * 1024 * 1024;

// ── Small local helpers (hooks run outside the MCP server process) ──

function readStdinJson(): Record<string, any> {
  try {
    const raw = readFileSync(0, 'utf-8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function resolveKey(): string {
  if (process.env.COGMEMAI_API_KEY) return process.env.COGMEMAI_API_KEY;
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf-8'));
    return cfg?.mcpServers?.cogmemai?.env?.COGMEMAI_API_KEY || '';
  } catch {
    return '';
  }
}

/** Same derivation the other hooks use: git remote path, else the directory name. */
export function projectIdFor(cwd: string): string {
  try {
    const remote = gitRaw(['remote', 'get-url', 'origin'], { cwd: cwd || undefined, timeout: 3000 }).trim();
    return remote.replace(/\.git$/, '').replace(/^https?:\/\/[^/]+\//, '').replace(/^git@[^:]+:/, '');
  } catch {
    let resolved = cwd || process.cwd();
    try {
      resolved = (realpathSync as any).native ? (realpathSync as any).native(resolved) : realpathSync(resolved);
    } catch {
      /* keep original */
    }
    const parts = resolved.split(/[\\/]/);
    return parts[parts.length - 1] || 'unknown';
  }
}

export function safeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
}

function cachePath(scope: 'global' | string): string {
  return join(FLAG_DIR, `guard-rules-${scope === 'global' ? 'global' : safeName(scope)}.json`);
}

/** Wait a few milliseconds without spinning. Best effort: with no wait available the caller simply goes on. */
function pause(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no pause available */
  }
}

/**
 * Replace a file the hooks read so that a reader sees the old text or the
 * new text, never half of one (3.34.1): write beside it, then rename over
 * it. Windows refuses the rename while another process has the file open,
 * which a hook does for a fraction of a millisecond, so the rename is tried
 * a few times and writing in place is the last resort.
 */
export function writeFileWhole(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        return;
      } catch (err) {
        if (attempt >= 4) throw err;
        pause(3);
      }
    }
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to remove */
    }
    writeFileSync(path, text);
  }
}

// ── Intent cache ──────────────────────────────────────────────
//
// The hooks read a local copy of the project's intent document: the
// PreToolUse guard enforces its invariants with no network call, and the
// Stop review ships this turn's diff to the server to be judged against it.

const INTENT_CHECK_TIMEOUT_MS = 12000; // the Stop hook is installed with a 25s budget; the landmine recall runs alongside

function intentPath(projectId: string): string {
  return join(FLAG_DIR, `intent-${safeName(projectId)}.md`);
}

function intentMetaPath(projectId: string): string {
  return join(FLAG_DIR, `intent-${safeName(projectId)}.json`);
}

export interface CachedIntent {
  content: string;
  memory_id: number;
  updated_at: string;
  project_id: string;
}

/** The cached intent document for a project, or null when the project has none. */
export function loadIntent(projectId: string): CachedIntent | null {
  try {
    const p = intentPath(projectId);
    if (!existsSync(p)) return null;
    const content = readFileSync(p, 'utf-8');
    if (!content.trim()) return null;
    let meta: Partial<CachedIntent> = {};
    try {
      meta = JSON.parse(readFileSync(intentMetaPath(projectId), 'utf-8'));
    } catch {
      /* content without meta is still usable */
    }
    return { content, memory_id: Number(meta.memory_id) || 0, updated_at: String(meta.updated_at || ''), project_id: projectId };
  } catch {
    return null;
  }
}

/** Write the local copy the hooks read, or clear it when content is empty. */
export function writeIntentCache(projectId: string, content: string, memoryId = 0, updatedAt = ''): void {
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    if (!content || !content.trim()) {
      for (const p of [intentPath(projectId), intentMetaPath(projectId)]) if (existsSync(p)) unlinkSync(p);
      return;
    }
    writeFileWhole(intentPath(projectId), content);
    writeFileWhole(
      intentMetaPath(projectId),
      JSON.stringify({ memory_id: memoryId, updated_at: updatedAt, project_id: projectId, cached_at: new Date().toISOString() })
    );
  } catch (err) {
    logError('intent-cache', err);
  }
}

async function fetchIntent(
  apiKey: string,
  projectId: string
): Promise<{ exists: boolean; content?: string; memory_id?: number; updated_at?: string }> {
  const qs = new URLSearchParams({ project_id: projectId }).toString();
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), HOOK_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}/cogmemai/intent?${qs}`, {
      headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': `cogmemai-mcp/${VERSION}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from /cogmemai/intent`);
    return (await res.json()) as { exists: boolean; content?: string; memory_id?: number; updated_at?: string };
  } finally {
    clearTimeout(t);
  }
}

const ERRORS_LOG_MAX_BYTES = 100 * 1024;

function logError(where: string, err: unknown): void {
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    const logPath = join(FLAG_DIR, 'errors.log');
    appendFileSync(logPath, `[${new Date().toISOString()}] ${where}: ${err instanceof Error ? err.message : String(err)}\n`);
    // Keep the newer half once the file passes about 100 KB, as the other hooks do.
    try {
      if (statSync(logPath).size > ERRORS_LOG_MAX_BYTES) {
        const lines = readFileSync(logPath, 'utf-8').split('\n');
        writeFileSync(logPath, lines.slice(Math.floor(lines.length / 2)).join('\n'));
      }
    } catch {
      /* a failed trim is not worth a second error */
    }
  } catch {
    /* never throw from logging */
  }
}

// ── Rule cache ────────────────────────────────────────────────

interface RuleCache {
  synced_at: string;
  scope: string;
  version: string;
  rules: MemoryRule[];
}

/**
 * The rules in one cache file. A file that is there but does not parse is
 * either being rewritten this instant or was left half-written. The first
 * clears in milliseconds, so it is read again; the second is logged, because
 * "no rules saved" and "rules that could not be read" must not look the same.
 */
export function readCache(path: string): MemoryRule[] {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!existsSync(path)) return [];
      const data = JSON.parse(readFileSync(path, 'utf-8')) as RuleCache;
      return Array.isArray(data.rules) ? data.rules : [];
    } catch (err) {
      if (attempt < 2) pause(4);
      else logError('guard-cache', `${path} could not be read (${err instanceof Error ? err.message : String(err)}). Remembered rules in it are not enforced until it is rewritten: run cogmemai-mcp guard sync`);
    }
  }
  return [];
}

/** Remembered rules that apply in `cwd`: global ones plus this project's. */
export function loadRules(cwd: string): { rules: MemoryRule[]; projectId: string } {
  const projectId = projectIdFor(cwd);
  const seen = new Set<string>();
  const rules: MemoryRule[] = [];
  for (const r of [...readCache(cachePath('global')), ...readCache(cachePath(projectId))]) {
    const key = `${r.source}:${r.pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(r);
  }
  return { rules, projectId };
}

async function fetchRules(apiKey: string, params: Record<string, string>): Promise<Array<Record<string, unknown>>> {
  const qs = new URLSearchParams({ memory_type: 'rule', limit: '100', ...params }).toString();
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), HOOK_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}/cogmemai/memories?${qs}`, {
      headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': `cogmemai-mcp/${VERSION}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from /cogmemai/memories`);
    const data = (await res.json()) as { memories?: Array<Record<string, unknown>> };
    return Array.isArray(data.memories) ? data.memories : [];
  } finally {
    clearTimeout(t);
  }
}

/**
 * Refresh the cached rules for a project. Two files: the global rules, which
 * apply everywhere, and this project's own. Best effort; on any failure the
 * previous cache stays in place and the static rules keep working.
 */
export async function syncGuardRules(
  apiKey: string,
  projectId: string
): Promise<{ global: number; project: number; intent: boolean; dropped: DroppedPattern[] } | null> {
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    const globalMems = await fetchRules(apiKey, { scope: 'global' });
    const projectMems = (await fetchRules(apiKey, { project_id: projectId })).filter(
      (m) => m.scope !== 'global'
    );
    // The intent document's invariants are enforced like any remembered
    // rule. A failure fetching it must not cost the rules their refresh, and
    // a network failure keeps the previous copy; only "no intent" clears it.
    let hasIntent = false;
    try {
      const intent = await fetchIntent(apiKey, projectId);
      if (intent.exists && typeof intent.content === 'string' && intent.content.trim()) {
        writeIntentCache(projectId, intent.content, Number(intent.memory_id) || 0, String(intent.updated_at || ''));
        hasIntent = true;
      } else {
        writeIntentCache(projectId, '');
      }
    } catch (err) {
      logError('intent-sync', err);
      hasIntent = loadIntent(projectId) !== null;
    }
    const cached = loadIntent(projectId);
    const intentRule = cached ? intentAsRuleMemory({ id: cached.memory_id, content: cached.content }) : null;
    const dropped: DroppedPattern[] = [];
    const write = (scope: string, mems: Array<Record<string, unknown>>): number => {
      const rules = compileMemoryRules(mems, dropped);
      const cache: RuleCache = { synced_at: new Date().toISOString(), scope, version: VERSION, rules };
      writeFileWhole(cachePath(scope), JSON.stringify(cache, null, 2));
      return rules.length;
    };
    const counts = {
      global: write('global', globalMems),
      project: write(projectId, intentRule ? [...projectMems, intentRule] : projectMems),
      intent: hasIntent,
    };
    // A GUARD: line that is not a valid regex enforces nothing. Say which one.
    for (const d of dropped) {
      logError('guard-sync', `rule ${d.subject || d.id}: GUARD pattern not used, it is not a valid regex (${d.detail}): ${d.pattern}`);
    }
    return { ...counts, dropped };
  } catch (err) {
    logError('guard-sync', err);
    return null;
  }
}

// ── Verdict log ───────────────────────────────────────────────

function logVerdict(input: Record<string, any>, command: string, verdict: Verdict | null, ruleCount: number, faults: RuleFault[] = []): void {
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    try {
      if (statSync(GUARD_LOG_PATH).size > GUARD_LOG_MAX_BYTES) {
        const lines = readFileSync(GUARD_LOG_PATH, 'utf-8').split('\n');
        writeFileSync(GUARD_LOG_PATH, lines.slice(Math.floor(lines.length / 2)).join('\n'));
      }
    } catch {
      /* no log yet */
    }
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      decision: verdict ? verdict.decision : 'allow',
      rule: verdict ? verdict.rule : null,
      command: redact(command).slice(0, 400),
      session: String(input.session_id || '').slice(0, 12),
      cwd: String(input.cwd || ''),
      remembered_rules: ruleCount,
    };
    // A remembered rule that could not be applied to this command is named
    // on the verdict line (`slow:subject`, `invalid:subject`, `budget:0`).
    // Slow and unreached rules also go to errors.log; an invalid pattern
    // would repeat on every command, so it stays on the verdict line only.
    if (faults.length) {
      entry.rule_faults = faults.slice(0, 10).map((f) => `${f.fault}:${f.subject || f.id}`);
      for (const f of faults) {
        if (f.fault === 'invalid') continue;
        logError('guard-rule', `rule ${f.subject || f.id} was not applied (${f.fault}: ${f.detail})${f.pattern ? `: ${f.pattern}` : ''}`);
      }
    }
    appendFileSync(GUARD_LOG_PATH, JSON.stringify(entry) + '\n');
  } catch {
    /* logging must never affect the verdict */
  }
}

// ── PreToolUse hook ───────────────────────────────────────────

export async function runHookPreToolUse(): Promise<void> {
  try {
    const input = readStdinJson();
    if (input.tool_name && input.tool_name !== 'Bash') return;
    const command: string = input?.tool_input?.command || '';
    if (!command) return;

    const { rules } = loadRules(String(input.cwd || process.cwd()));
    const faults: RuleFault[] = [];
    const verdict = decide(command, rules, 0, faults);
    logVerdict(input, command, verdict, rules.length, faults);
    if (!verdict) return;

    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: verdict.decision,
          permissionDecisionReason: 'CogmemAi Guard. ' + verdict.reason,
        },
      })
    );
  } catch (err) {
    logError('guard-pretooluse', err);
    // Fail open: no output means the command runs.
  }
}

// ── Stop hook: end-of-turn review ─────────────────────────────

export async function runHookGuardReview(): Promise<void> {
  try {
    const input = readStdinJson();
    if (input.stop_hook_active) return;
    const cwd = String(input.cwd || process.cwd());
    // One review per distinct change set per session. The fingerprint of
    // the last reviewed tree is kept in a per-session file so an unchanged
    // dirty tree does not produce the same notes after every message.
    const fpPath = join(FLAG_DIR, `guard-review-${safeName(String(input.session_id || 'nosession'))}.txt`);
    let lastFingerprint = '';
    try {
      lastFingerprint = readFileSync(fpPath, 'utf-8');
    } catch {
      /* first review this session */
    }
    const projectId = projectIdFor(cwd);
    // Reported privately 2026-12-02: the review sent the turn's diff with no
    // way to turn that off, and in local mode as well. With no key handed to
    // the review it asks the server nothing (neither the diff nor the file
    // names leave); with no intent handed to it, it skips the intent check
    // alone. The local checks run either way.
    const key = resolveKey();
    const apiKey = cloudAllowed(key) ? key : '';
    const sendDiff = !!apiKey && intentReviewEnabled();
    const notes = await reviewWorkingTree(cwd, {
      apiKey,
      apiBase: API_BASE,
      timeoutMs: HOOK_FETCH_TIMEOUT_MS,
      userAgent: `cogmemai-mcp/${VERSION}`,
      projectId,
      intent: sendDiff ? loadIntent(projectId) : null,
      intentTimeoutMs: INTENT_CHECK_TIMEOUT_MS,
      // Outside a git repository the review reads this session's edit events
      // (the PostToolUse hook writes them), and a sub-folder that is its own
      // project is judged against its own intent.
      eventsPath: join(FLAG_DIR, `events-${safeName(String(input.session_id || ''))}.jsonl`),
      intentForDir: (dir: string) => {
        const pid = projectIdFor(dir);
        return { projectId: pid, intent: sendDiff ? loadIntent(pid) : null };
      },
      lastFingerprint,
      onFingerprint: (fp) => {
        try {
          mkdirSync(FLAG_DIR, { recursive: true });
          writeFileSync(fpPath, fp);
        } catch {
          /* best effort */
        }
      },
    });
    if (notes.length === 0) return; // a clean turn earns silence
    const body =
      'CogmemAi Guard reviewed this turn:\n' +
      notes.slice(0, 7).map((n) => `  - ${n}`).join('\n') +
      '\n  (Advisory only. Nothing was changed or blocked.)';
    console.log(JSON.stringify({ systemMessage: body, suppressOutput: true }));
  } catch (err) {
    logError('guard-review', err);
  }
}

// ── Settings wiring ───────────────────────────────────────────

/** Add the two guard hooks to ~/.claude/settings.json if they are not there. Idempotent. */
export function installGuardHooks(): { success: boolean; added: string[]; error?: string } {
  try {
    const settingsPath = join(homedir(), '.claude', 'settings.json');
    let settings: Record<string, any> = {};
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    } catch {
      /* start fresh */
    }
    settings.hooks = settings.hooks || {};
    const has = (arr: any[], cmd: string): boolean =>
      Array.isArray(arr) &&
      arr.some((e: any) => Array.isArray(e.hooks) && e.hooks.some((h: any) => typeof h.command === 'string' && h.command.includes(cmd)));
    const added: string[] = [];

    settings.hooks.PreToolUse = settings.hooks.PreToolUse || [];
    if (!has(settings.hooks.PreToolUse, 'cogmemai-mcp hook pretooluse')) {
      settings.hooks.PreToolUse.push({
        matcher: 'Bash',
        hooks: [{ type: 'command', command: 'cogmemai-mcp hook pretooluse', timeout: 5 }],
      });
      added.push('PreToolUse');
    }
    settings.hooks.Stop = settings.hooks.Stop || [];
    if (!has(settings.hooks.Stop, 'cogmemai-mcp hook guard-review')) {
      settings.hooks.Stop.push({
        hooks: [{ type: 'command', command: 'cogmemai-mcp hook guard-review', timeout: 25 }],
      });
      added.push('Stop');
    }
    if (added.length) {
      mkdirSync(join(homedir(), '.claude'), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    }
    return { success: true, added };
  } catch (err: any) {
    return { success: false, added: [], error: err?.message || String(err) };
  }
}

// ── Shell adapter ─────────────────────────────────────────────

export const GUARD_SH_PATH = join(FLAG_DIR, 'guard.sh');
const SHELL_MARKER = '# cogmemai-guard';

/**
 * The sourced script. Kept POSIX-plain except where it tests for bash or
 * zsh specifically, because it runs before anything else in every shell.
 * COGMEMAI_GUARD_OFF=1 disables it for one process, and is set on the check
 * itself so the guard can never recurse into its own shell.
 */
export const GUARD_SH = `${SHELL_MARKER} shell adapter (managed by \`cogmemai-mcp guard shell-install\`)
# Judges the command string of a non-interactive shell before it runs.
# Exit 0 = allow, exit 2 = denied by CogmemAi Guard (reason on stderr).
if [ -z "$COGMEMAI_GUARD_OFF" ] && command -v cogmemai-mcp >/dev/null 2>&1; then
  __cogmemai_guard_string=""
  if [ -n "$BASH_VERSION" ] && [ -n "$BASH_EXECUTION_STRING" ]; then
    __cogmemai_guard_string="$BASH_EXECUTION_STRING"
  elif [ -n "$ZSH_VERSION" ] && [ -n "$ZSH_EXECUTION_STRING" ]; then
    __cogmemai_guard_string="$ZSH_EXECUTION_STRING"
  fi
  if [ -n "$__cogmemai_guard_string" ]; then
    if ! COGMEMAI_GUARD_OFF=1 cogmemai-mcp guard check "$__cogmemai_guard_string"; then
      exit 2
    fi
  fi
  unset __cogmemai_guard_string
fi
`;

function rcFiles(): string[] {
  const h = homedir();
  return [join(h, '.bashrc'), join(h, '.bash_profile'), join(h, '.profile'), join(h, '.zshenv')];
}

/** Lines the installer appends. BASH_ENV is exported so shells started from these shells inherit it. */
function rcSnippet(): string {
  const p = GUARD_SH_PATH.replace(/\\/g, '/');
  return `\n${SHELL_MARKER}\nexport BASH_ENV="${p}"\n[ -f "${p}" ] && . "${p}"\n${SHELL_MARKER} end\n`;
}

function stripSnippet(text: string): string {
  return text.replace(new RegExp(`\\n?${SHELL_MARKER}\\n[\\s\\S]*?${SHELL_MARKER} end\\n?`, 'g'), '\n').replace(/\n{3,}$/, '\n\n');
}

export function installShellAdapter(): { written: string[]; envSet: boolean; note: string } {
  mkdirSync(FLAG_DIR, { recursive: true });
  writeFileSync(GUARD_SH_PATH, GUARD_SH);
  // Only rc files that already exist are touched, so a Windows machine does
  // not sprout a .zshenv it never had. If none exist, .bashrc is created.
  const written: string[] = [];
  let targets = rcFiles().filter((rc) => existsSync(rc));
  if (targets.length === 0) targets = [join(homedir(), '.bashrc')];
  for (const rc of targets) {
    let text = '';
    try {
      text = readFileSync(rc, 'utf-8');
    } catch {
      /* create it */
    }
    if (text.includes(SHELL_MARKER)) continue;
    writeFileSync(rc, text + rcSnippet());
    written.push(rc);
  }
  // Processes launched from a desktop session, not from a shell, only see
  // BASH_ENV if it is set at the user level. On Windows that is one setx;
  // elsewhere it is the user's login environment, which the rc files cover
  // for anything started from a terminal.
  let envSet = false;
  let note = '';
  if (process.platform === 'win32') {
    try {
      execSync(`setx BASH_ENV "${GUARD_SH_PATH}"`, { stdio: 'pipe', timeout: 10000 });
      envSet = true;
      note = 'BASH_ENV set for your Windows user; new processes pick it up, already-open apps need a restart.';
    } catch {
      note = `Could not set BASH_ENV for the user. Set it yourself: BASH_ENV=${GUARD_SH_PATH}`;
    }
  } else if (process.platform === 'darwin') {
    try {
      execSync(`launchctl setenv BASH_ENV "${GUARD_SH_PATH}"`, { stdio: 'pipe', timeout: 10000 });
      envSet = true;
      note = 'BASH_ENV set for GUI-launched apps via launchctl; terminals get it from the rc files.';
    } catch {
      note = 'Terminals get BASH_ENV from the rc files. For GUI-launched editors run: launchctl setenv BASH_ENV ' + GUARD_SH_PATH;
    }
  } else {
    note = 'Terminals get BASH_ENV from the rc files. For editors launched from a desktop session, add BASH_ENV to ~/.pam_environment or your session environment.';
  }
  return { written, envSet, note };
}

export function removeShellAdapter(): string[] {
  const touched: string[] = [];
  for (const rc of rcFiles()) {
    try {
      const text = readFileSync(rc, 'utf-8');
      if (!text.includes(SHELL_MARKER)) continue;
      writeFileSync(rc, stripSnippet(text));
      touched.push(rc);
    } catch {
      /* no such file */
    }
  }
  try {
    if (existsSync(GUARD_SH_PATH)) {
      writeFileSync(GUARD_SH_PATH, `${SHELL_MARKER} removed; safe to delete\n`);
    }
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    try {
      execSync('reg delete HKCU\\Environment /v BASH_ENV /f', { stdio: 'pipe', timeout: 10000 });
    } catch {
      /* was not set */
    }
  } else if (process.platform === 'darwin') {
    try {
      execSync('launchctl unsetenv BASH_ENV', { stdio: 'pipe', timeout: 10000 });
    } catch {
      /* ignore */
    }
  }
  return touched;
}

// ── CLI ───────────────────────────────────────────────────────

export async function runGuardCli(args: string[]): Promise<void> {
  const sub = (args[0] || 'status').toLowerCase();
  const cwd = process.cwd();

  if (sub === 'check') {
    // Shell adapter entry point. Silent and exit 0 on allow; reason on
    // stderr and exit 2 on deny. Any internal failure allows (fail open).
    const command = args.slice(1).join(' ');
    if (!command) return;
    try {
      const { rules } = loadRules(cwd);
      const faults: RuleFault[] = [];
      const v = decide(command, rules, 0, faults);
      logVerdict({ session_id: 'shell', cwd }, command, v, rules.length, faults);
      if (v) {
        console.error('CogmemAi Guard. ' + v.reason);
        process.exit(2);
      }
    } catch (err) {
      logError('guard-check', err);
    }
    return;
  }

  if (sub === 'shell-install') {
    const r = installShellAdapter();
    console.log(`Shell adapter written to ${GUARD_SH_PATH}`);
    console.log(r.written.length ? `Sourced from: ${r.written.join(', ')}` : 'rc files already had it.');
    console.log(r.note);
    console.log('Try it: bash -c "cogmemai-mcp guard test \'crontab -l | crontab -\'"  then  bash -c "crontab -l | crontab -"');
    return;
  }

  if (sub === 'shell-remove') {
    const touched = removeShellAdapter();
    console.log(touched.length ? `Removed from: ${touched.join(', ')}` : 'Shell adapter was not installed in any rc file.');
    console.log('BASH_ENV cleared for new processes. Open shells keep it until restarted.');
    return;
  }

  if (sub === 'intent-status') {
    for (const line of formatIntentStatus(summarizeIntentLog(readIntentLog()))) console.log(line);
    return;
  }

  if (sub === 'intent-log') {
    const n = Math.max(1, Math.min(50, parseInt(args[1] || '10', 10) || 10));
    const entries = readIntentLog();
    const grades = new Map<string, string>();
    for (const e of entries) if (e.type === 'grade' && e.for && e.grade) grades.set(e.for, e.grade);
    const shown = entries.filter((e) => !e.type && (e.shown || 0) > 0).slice(-n).reverse();
    if (shown.length === 0) {
      console.log('No intent notes shown yet.');
      return;
    }
    shown.forEach((e, i) => {
      const g = grades.get(e.ts);
      console.log(`#${i + 1}  ${e.ts}  ${e.project || ''}  ${g ? `[${g}]` : '[ungraded]'}`);
      for (const line of e.notes || []) console.log(`     - ${line}`);
    });
    console.log('\nGrade one: cogmemai-mcp guard intent-grade [#] right|wrong [why]');
    return;
  }

  if (sub === 'intent-grade') {
    let rest = args.slice(1);
    let index = 1;
    if (rest.length && /^#?\d+$/.test(rest[0])) {
      index = parseInt(rest[0].replace('#', ''), 10) || 1;
      rest = rest.slice(1);
    }
    const grade = (rest[0] || '').toLowerCase();
    if (grade !== 'right' && grade !== 'wrong') {
      console.log('Usage: cogmemai-mcp guard intent-grade [#] right|wrong [why]   (# from `guard intent-log`, default 1 = latest)');
      return;
    }
    const target = pickNoteForGrade(readIntentLog(), index);
    if (!target) {
      console.log('No shown intent note to grade at that position.');
      return;
    }
    logIntent({
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      type: 'grade',
      for: target.ts,
      project: target.project || '',
      grade,
      note: rest.slice(1).join(' ').slice(0, 300),
    });
    console.log(`Graded ${grade}: ${target.ts} ${target.project || ''}`);
    for (const line of target.notes || []) console.log(`  - ${line}`);
    return;
  }

  if (sub === 'intent') {
    const projectId = projectIdFor(cwd);
    const cached = loadIntent(projectId);
    if (!cached) {
      console.log(`No intent document cached for ${projectId}. Write one with the set_intent tool, then run: cogmemai-mcp guard sync`);
      return;
    }
    console.log(`Intent for ${projectId} (memory #${cached.memory_id}, updated ${cached.updated_at || 'unknown'}):\n`);
    console.log(cached.content);
    return;
  }

  if (sub === 'sync') {
    const key = resolveKey();
    if (!key) {
      console.error('No CogmemAi API key found. Run `npx cogmemai-mcp setup` first.');
      process.exit(1);
    }
    const projectId = projectIdFor(cwd);
    const r = await syncGuardRules(key, projectId);
    if (!r) {
      console.error('Sync failed. See ~/.cogmemai/errors.log');
      process.exit(1);
    }
    console.log(`Guard rules synced for ${projectId}: ${r.global} global, ${r.project} project. Intent document: ${r.intent ? 'cached' : 'none'}.`);
    for (const d of r.dropped) {
      console.log(`  Not enforced: rule ${d.subject || d.id} has a GUARD pattern that is not a valid regex (${d.detail}): ${d.pattern}`);
    }
    return;
  }

  if (sub === 'test') {
    const command = args.slice(1).join(' ');
    if (!command) {
      console.error('Usage: cogmemai-mcp guard test "<command>"');
      process.exit(1);
    }
    const { rules } = loadRules(cwd);
    const faults: RuleFault[] = [];
    const v = decide(command, rules, 0, faults);
    console.log(v ? `${v.decision} [${v.rule}]\n${v.reason}` : 'allow (silent)');
    for (const f of faults) {
      console.log(`Note: rule ${f.subject || f.id} was not applied to this command (${f.fault}: ${f.detail}).`);
    }
    return;
  }

  if (sub === 'log') {
    const n = Math.max(1, parseInt(args[1] || '20', 10) || 20);
    try {
      const lines = readFileSync(GUARD_LOG_PATH, 'utf-8').trim().split('\n').slice(-n);
      for (const l of lines) {
        try {
          const e = JSON.parse(l);
          console.log(`${e.ts}  ${String(e.decision).padEnd(5)}  ${(e.rule || '').padEnd(22)}  ${e.command}`);
        } catch {
          /* skip bad line */
        }
      }
    } catch {
      console.log('No verdicts logged yet.');
    }
    return;
  }

  if (sub === 'install') {
    const r = installGuardHooks();
    if (!r.success) {
      console.error(`Could not update ~/.claude/settings.json: ${r.error}`);
      process.exit(1);
    }
    console.log(r.added.length ? `Guard hooks added: ${r.added.join(', ')}. Open /hooks or restart Claude Code.` : 'Guard hooks already installed.');
    return;
  }

  // status
  const { rules, projectId } = loadRules(cwd);
  const explicit = rules.filter((r) => r.source === 'explicit').length;
  console.log(`CogmemAi Guard ${VERSION}`);
  console.log(`  project:          ${projectId}`);
  console.log(`  remembered rules: ${rules.length} (${explicit} explicit GUARD: lines, ${rules.length - explicit} derived from NEVER sentences)`);
  for (const r of rules.slice(0, 12)) {
    console.log(`    - [${r.source}] ${r.subject || r.id}: /${r.pattern}/`);
  }
  let total = 0;
  const byRule: Record<string, number> = {};
  try {
    for (const l of readFileSync(GUARD_LOG_PATH, 'utf-8').split('\n')) {
      if (!l.trim()) continue;
      total++;
      const e = JSON.parse(l);
      if (e.decision !== 'allow') byRule[e.rule] = (byRule[e.rule] || 0) + 1;
    }
  } catch {
    /* no log */
  }
  const denies = Object.values(byRule).reduce((a, b) => a + b, 0);
  console.log(`  verdicts logged:  ${total} (${denies} denied)`);
  for (const [rule, n] of Object.entries(byRule)) console.log(`    - ${rule}: ${n}`);
  console.log(`  log:              ${GUARD_LOG_PATH}`);
}
