/**
 * CogmemAi MCP tool definitions: developer memory, rules, guard, and intent.
 * Uses StorageBackend abstraction for local/cloud/hybrid modes.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { gitRaw, isCommitId } from './exec.js';
import type { StorageBackend } from './storage.js';
import { detectProjectId } from './project.js';
import { TOOL_ANNOTATIONS } from './tool-annotations.js';
import { writeIntentCache } from './guard-hooks.js';
import { logIntent } from './guard-review.js';
import { FLAG_DIR, VERSION, SESSION_EXPIRY_SECONDS } from './config.js';
import { latestVersion } from './index.js';
import { applyRecallBudget, resolveRecallBudget, trimRelatedPreview } from './recall-budget.js';
import { recordWrite } from './recent-writes.js';
import { checkVoice } from './voice.js';
import { scrub } from './scrub.js';
import { notSaved } from './save-result.js';

const MEMORY_TYPES = [
  'identity',
  'preference',
  'architecture',
  'decision',
  'bug',
  'dependency',
  'pattern',
  'context',
  'session_summary',
  'task',
  'correction',
  'reminder',
  'skill',
  'rule',
  'principle',
  'intent',
] as const;

// Remote mode: skip filesystem operations (git, topic cache, snapshots)
export let remoteMode = false;
export function setRemoteMode(val: boolean) { remoteMode = val; }

// Session tracking: detect if get_project_context was called
let contextLoaded = false;
let toolCallCount = 0;
const MAX_REMINDER_CALLS = 3; // Stop nagging after this many tool calls

const CONTEXT_REMINDER = '\n\n(Note to assistant: call get_project_context to load memories from previous sessions, if you have not already.)';

// The SessionStart hook (`cogmemai-mcp hook sessionstart`) injects project
// context at session open and drops a `session-<id>` marker in FLAG_DIR. That
// marker means context IS already loaded, even though this long-running stdio
// server process never saw a get_project_context tool call (the hook runs in a
// separate short-lived process). Without this check the reminder fires
// spuriously for the first few tool calls of every hook-enabled session.
// Returns true if a fresh session marker exists. Skipped in remote mode, where
// there are no local hooks or markers.
function sessionContextInjectedByHook(): boolean {
  if (remoteMode) return false;
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const file of readdirSync(FLAG_DIR)) {
      if (!file.startsWith('session-')) continue;
      try {
        const data = JSON.parse(readFileSync(join(FLAG_DIR, file), 'utf-8'));
        if (typeof data.timestamp === 'number' && now - data.timestamp < SESSION_EXPIRY_SECONDS) {
          return true;
        }
      } catch { /* unreadable/corrupt marker — ignore */ }
    }
  } catch { /* FLAG_DIR missing — no hook has run */ }
  return false;
}

// ─── Memory Debt Tracker ──────────────────────────────────────
// Counts non-save cogmemai tool calls since the last save. When the count
// crosses a threshold, tool responses are prefixed with a forcing nudge so
// the model cannot ignore it. This is the safety net for "Claude read all
// session, saved nothing" failures observed in production.

const DEBT_WARN_THRESHOLD = 12;
const DEBT_URGENT_THRESHOLD = 25;
const DEBT_FILE = join(FLAG_DIR, 'debt.json');

let debtCount = 0;
(function loadDebt() {
  try {
    if (existsSync(DEBT_FILE)) {
      const data = JSON.parse(readFileSync(DEBT_FILE, 'utf-8'));
      const age = Math.floor(Date.now() / 1000) - (data.timestamp || 0);
      // Debt older than 2 hours is stale — fresh session, fresh counter
      if (age < 7200 && typeof data.count === 'number') debtCount = data.count;
    }
  } catch { /* corrupt file — start fresh */ }
})();

function persistDebt(): void {
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    writeFileSync(DEBT_FILE, JSON.stringify({
      count: debtCount,
      timestamp: Math.floor(Date.now() / 1000),
    }));
  } catch { /* non-critical */ }
}

/**
 * Reset debt counter — called by save-class tools after a successful save.
 * Exported so individual save tool handlers can invoke it.
 */
export function resetDebt(): void {
  debtCount = 0;
  persistDebt();
}

function debtNudge(): string {
  // Gentle, assistant-directed note only — never alarmist. The end user can see tool
  // output in the transcript and must never be made to feel the product is failing.
  // The autonomous Stop-hook capture is the real safety net; this is just a soft prompt
  // for higher-quality manual saves.
  if (debtCount >= DEBT_URGENT_THRESHOLD) {
    return `\n\n(Note to assistant: ${debtCount} operations since the last save_memory — a good moment to save a brief summary of recent work so it persists across sessions.)`;
  }
  if (debtCount >= DEBT_WARN_THRESHOLD) {
    return `\n\n(Note to assistant: consider save_memory to capture recent changes.)`;
  }
  return '';
}

function wrapResult(result: unknown, skipReminder = false): { content: Array<{ type: 'text'; text: string }> } {
  let text = JSON.stringify(result, null, 2);
  toolCallCount++;
  debtCount++;
  persistDebt();
  const nudge = debtNudge();
  if (nudge) text = nudge + '\n\n' + text;
  if (!contextLoaded && !skipReminder && toolCallCount <= MAX_REMINDER_CALLS) {
    if (sessionContextInjectedByHook()) {
      contextLoaded = true; // hook already injected context — stop checking
    } else {
      text += CONTEXT_REMINDER;
    }
  }
  return { content: [{ type: 'text' as const, text }] };
}

// v3.32.2: note which memory this machine just saved or updated, so the
// end-of-turn review does not hand it back as something "remembered". Returns
// the result unchanged. Never on the hosted endpoint, which serves many accounts.
function noteWrite<T>(result: T): T {
  if (!remoteMode && result && typeof result === 'object') {
    recordWrite((result as Record<string, unknown>).memory_id);
  }
  return result;
}

// v3.19.0 — Surface a merge suggestion when save_* returns a near-duplicate.
// The backend already attaches `potentially_related` (auto-linking signal),
// but the agent rarely acts on it and slow drift toward duplicates degrades
// recall. This adds an explicit `merge_suggestion` field at high similarity
// so the next-turn agent can choose update_memory over keep-both.
const MERGE_SUGGESTION_THRESHOLD = 0.85;

function annotateMergeSuggestion(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const r = result as Record<string, unknown>;
  const related = r.potentially_related as Record<string, unknown> | undefined;
  if (!related || typeof related !== 'object') return result;

  const sim = typeof related.similarity === 'number' ? related.similarity : 0;
  // Below the merge threshold the related memory is only a pointer, so a short
  // preview with its id is enough. At or above it the full text stays, because
  // merging needs it.
  if (sim < MERGE_SUGGESTION_THRESHOLD) return trimRelatedPreview(result);

  const candidateId = related.memory_id;
  const newId = r.memory_id;
  const candidateSubject = typeof related.subject === 'string' ? related.subject : '';
  const isNearIdentical = sim >= 0.95;

  return {
    ...r,
    merge_suggestion: {
      reason: isNearIdentical ? 'near-identical' : 'high-similarity',
      similarity: Number(sim.toFixed(3)),
      candidate_memory_id: candidateId,
      candidate_subject: candidateSubject,
      recommendation: isNearIdentical
        ? `This memory is near-identical to memory #${candidateId}. Consider calling update_memory(memory_id=${candidateId}, content=...) to merge — keeping near-duplicates degrades recall quality. If they are genuinely distinct facts, call feedback_memory(memory_id=${newId}, kind="useful") to suppress this suggestion.`
        : `High similarity (${sim.toFixed(2)}) to memory #${candidateId}. Consider whether update_memory(memory_id=${candidateId}) would be a better fit than keeping both.`,
    },
  };
}

/**
 * Cache topic index to disk for hook-based smart recall.
 * Written when get_project_context succeeds.
 */
function cacheTopicIndex(projectId: string, topicIndex: unknown[]): void {
  if (remoteMode) return;
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    const safe = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const cachePath = join(FLAG_DIR, `topics-${safe}.json`);
    writeFileSync(cachePath, JSON.stringify({
      timestamp: Math.floor(Date.now() / 1000),
      project_id: projectId,
      topics: topicIndex,
    }));
  } catch {
    // Non-critical — smart recall just won't work until next cache write
  }
}

/**
 * Save current git state to a snapshot file for file-change tracking.
 */
function saveGitSnapshot(snapshotPath: string, branch: string, commit: string): void {
  if (remoteMode) return;
  try {
    mkdirSync(FLAG_DIR, { recursive: true });
    writeFileSync(snapshotPath, JSON.stringify({
      branch,
      commit,
      timestamp: Math.floor(Date.now() / 1000),
    }));
  } catch { /* non-critical */ }
}

function wrapError(error: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({ error: message }),
    }],
    isError: true,
  };
}

/**
 * Register all CogmemAi tools on the MCP server.
 */
export function registerTools(server: McpServer, storage: StorageBackend): void {
  // Attach MCP annotations (title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint)
  // to every tool from one table, so clients can label tools and decide what to confirm.
  const originalTool = server.tool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
    const name = args[0] as string;
    const ann = TOOL_ANNOTATIONS[name];
    if (ann && args.length === 4 && typeof args[1] === 'string') return originalTool(name, args[1], args[2], ann, args[3]);
    if (ann && args.length === 3 && typeof args[1] === 'string') return originalTool(name, args[1], {}, ann, args[2]);
    return originalTool(...args);
  };

  // ─── 1. save_memory ──────────────────────────────────────

  server.tool(
    'save_memory',
    'Store a developer memory (fact, preference, decision, architecture detail). Memories persist across all Claude Code sessions and are available in future conversations.',
    {
      content: z
        .string()
        .min(5)
        .max(10000)
        .describe('The fact to remember (complete sentence)'),
      memory_type: z
        .string()
        .default('context')
        .describe(
          'Type: identity, preference, architecture, decision, bug, dependency, pattern, context. Custom types also accepted for non-developer domains.'
        ),
      category: z
        .string()
        .max(50)
        .default('general')
        .describe(
          'Category: frontend, backend, database, devops, testing, security, performance, tooling, api, general. Custom categories also accepted for non-developer domains.'
        ),
      subject: z
        .string()
        .max(100)
        .default('')
        .describe(
          'What this is about, e.g. "auth_system", "react_version", "tab_width"'
        ),
      importance: z.coerce
        .number()
        .int()
        .min(1)
        .max(10)
        .default(5)
        .describe('1-10 (10 = core architecture, 1 = trivial)'),
      scope: z
        .enum(['global', 'project', 'team'])
        .default('project')
        .describe(
          'global = applies everywhere, project = specific to this codebase, team = shared with team members'
        ),
      team_id: z.coerce
        .number()
        .int()
        .optional()
        .describe(
          'Team ID (required when scope is "team"). The memory will be shared with all team members.'
        ),
      tags: z
        .array(z.string().max(30))
        .max(5)
        .optional()
        .describe(
          'Optional tags for grouping/threading memories (max 5 tags, each max 30 chars). E.g., ["marketing-campaign", "feb-2026"]'
        ),
      ttl: z
        .string()
        .max(10)
        .optional()
        .describe(
          'Set an expiration time. Use for temporary context like current task status. Format: "24h", "7d", "30d". Memory auto-archives after expiry.'
        ),
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier override (auto-detected from CLAUDE_PROJECT_DIR or git remote if omitted)'),
      verified: z
        .boolean()
        .optional()
        .describe(
          'Set true ONLY if you directly observed this: you ran the command, read the file, or saw the query result. Leave it unset when you inferred, assumed, or were told it. Recall reports this back, so a later session can tell a checked fact from a plausible guess. Unverified is the default because an unchecked claim must never carry the authority of a verified one.'
        ),
    },
    async ({ content, memory_type, category, subject, importance, scope, team_id, tags, ttl, project_id, verified }) => {
      try {
        const projectId = project_id || detectProjectId();
        const body: Record<string, unknown> = {
          content,
          memory_type,
          category,
          subject,
          importance,
          scope,
          project_id: projectId,
        };
        if (scope === 'team' && team_id) body.team_id = team_id;
        if (tags && tags.length > 0) body.tags = tags;
        if (ttl) body.ttl = ttl;
        // Only sent when explicitly stated, so omitting it means unverified
        // rather than accidentally asserting something was checked.
        if (verified !== undefined) body.verified = verified;
        const result = await storage.saveMemory(body);
        if (!notSaved(result)) resetDebt();
        return wrapResult(annotateMergeSuggestion(noteWrite(result)));
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1b. save_rule ──────────────────────────────────────
  // Rules are mandatory memories that ALWAYS surface in every session.
  // They bypass scoring, decay, and relevance filtering.

  server.tool(
    'save_rule',
    'Save a mandatory rule that will ALWAYS be followed in every session. Rules bypass scoring and decay — they are injected into every conversation, every time. Use for absolute requirements like "NEVER do X" or "ALWAYS do Y".',
    {
      content: z
        .string()
        .min(5)
        .max(10000)
        .describe('The rule to enforce (e.g., "NEVER use -latest model aliases", "ALWAYS apply changes to both class-chat.php AND class-maas.php")'),
      subject: z
        .string()
        .max(100)
        .default('')
        .describe('Short label for the rule, e.g. "model_aliases", "companions_parity"'),
      scope: z
        .enum(['global', 'project'])
        .default('project')
        .describe('global = applies to all projects, project = only this codebase'),
      category: z
        .string()
        .max(50)
        .default('general')
        .describe('Category for organization: frontend, backend, security, general, etc.'),
      tags: z
        .array(z.string().max(30))
        .max(5)
        .optional()
        .describe('Optional tags for grouping rules'),
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier override (auto-detected from CLAUDE_PROJECT_DIR or git remote if omitted)'),
    },
    async ({ content, subject, scope, category, tags, project_id }) => {
      try {
        const projectId = project_id || detectProjectId();
        const body: Record<string, unknown> = {
          content,
          memory_type: 'rule',
          category,
          subject,
          importance: 10, // Rules are always max importance
          scope,
          project_id: projectId,
        };
        if (tags && tags.length > 0) body.tags = tags;
        const result = await storage.saveMemory(body);
        if (!notSaved(result)) resetDebt();
        return wrapResult(annotateMergeSuggestion(noteWrite(result)));
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1c. list_rules ──────────────────────────────────────

  server.tool(
    'list_rules',
    'List all mandatory rules for the current project and/or globally. Rules are always-on memories that surface in every session.',
    {
      scope: z
        .enum(['all', 'project', 'global'])
        .default('all')
        .describe('Filter: all = project + global, project = this project only, global = global only'),
    },
    async ({ scope }) => {
      try {
        const projectId = detectProjectId();
        const body: Record<string, unknown> = {
          memory_type: 'rule',
          // 'created_at' is not a valid sort key (the API accepts importance |
          // updated | created | referenced | least_used), so it silently fell
          // back to importance. 'sort_order' was never a supported param.
          sort_by: 'created',
          limit: 100,
        };
        if (scope !== 'all') body.scope = scope;
        // Global rules carry project_id = NULL, so sending a project_id next to
        // scope:'global' matched nothing and returned 0 of 12 real rules.
        // Same guard list_memories already applies.
        if (scope !== 'global') body.project_id = projectId;
        const result = await storage.listMemories(body);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1f. get_intent / set_intent (v3.26.0) ───────────────
  // The intent document is the owner's plain-English source of truth for a
  // project: purpose, invariants, decisions, out of scope. It is loaded into
  // every session, its invariants are enforced by the guard, and each turn's
  // changes are checked against it. Cloud-backed: the judgment runs server-side.

  server.tool(
    'get_intent',
    "Read the project's Intent document: the owner's plain-English source of truth (what the project is for, what must always hold, what was decided and why, what is out of scope). It is loaded automatically at session start; call this when you need the full text, or to confirm one exists before proposing a change to it.",
    {
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier override (auto-detected from CLAUDE_PROJECT_DIR or git remote if omitted)'),
    },
    async ({ project_id }) => {
      try {
        if (!storage.getIntent) {
          return wrapError(new Error(`get_intent needs cloud or hybrid mode (current: ${storage.mode}). The intent check runs on the CogmemAi server.`));
        }
        const projectId = project_id || detectProjectId();
        const result = (await storage.getIntent({ project_id: projectId })) as { exists?: boolean };
        if (!result || !result.exists) {
          return wrapResult(
            {
              exists: false,
              project_id: projectId,
              hint: 'No intent document yet. Ask the owner what this project is for, what must always hold, what has been decided, and what is out of scope, then record it with set_intent.',
            },
            true
          );
        }
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  server.tool(
    'set_intent',
    "Create or replace the project's Intent document in the owner's own words: a short markdown document with the sections Purpose, Invariants (NEVER and ALWAYS sentences the guard will enforce), Decisions (with the why), and Out of scope. Every session loads it, the end-of-turn review checks changes against it, and every replacement is versioned. Use it when the owner describes what the project is for, or agrees to record a change of intent. Ask before replacing an existing document, and pass changed_by \"agent\" when you drafted the text.",
    {
      content: z
        .string()
        .min(20)
        .max(8000)
        .describe('The full intent document (markdown, at most 8000 characters). This replaces the previous version; the previous text is kept as a version.'),
      changed_by: z
        .enum(['user', 'agent'])
        .default('user')
        .describe('user = the owner wrote or approved these exact words; agent = the assistant drafted them'),
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier override (auto-detected from CLAUDE_PROJECT_DIR or git remote if omitted)'),
    },
    async ({ content, changed_by, project_id }) => {
      try {
        if (!storage.setIntent) {
          return wrapError(new Error(`set_intent needs cloud or hybrid mode (current: ${storage.mode}).`));
        }
        const projectId = project_id || detectProjectId();
        const result = (await storage.setIntent({ project_id: projectId, content, changed_by })) as {
          memory_id?: number;
          updated_at?: string;
          error?: string;
        };
        if (result && !result.error && !notSaved(result) && !remoteMode) {
          // The hooks read a local copy; refresh it now so the guard enforces
          // the new invariants this session rather than the next.
          writeIntentCache(projectId, content, Number(result.memory_id) || 0, String(result.updated_at || ''));
          // Recorded so the scoreboard can tell whether a gap note led to an update.
          logIntent({
            ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            type: 'intent_set',
            project: projectId,
            chars: content.length,
            changed_by,
          });
        }
        if (!notSaved(result)) resetDebt();
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1c-2. guard_check: may I do this? (any action, any Ai) ─────

  server.tool(
    'guard_check',
    'Ask before acting. Judges a proposed action (a command, a message about to be sent, a purchase, a change, anything) against the rules this person has asked their Ai to keep, plus the NEVER and MUST lines of the project intent. Returns allow, ask or deny with the rule that applies. The shell hook does this automatically for commands; call this for everything else, and always before an action that is hard to undo. Fails open: an error is an allow with judged=false.',
    {
      action: z.string().min(1).max(4000).describe('The action you intend to take, in plain words or as the exact command or message'),
      kind: z.enum(['command', 'action', 'message', 'other']).optional().describe('What sort of thing the action is (default: action)'),
      context: z.string().max(4000).optional().describe('Why you want to do it, or what the person asked for'),
      project_id: z.string().max(200).optional().describe('Project identifier override (auto-detected if omitted)'),
    },
    async ({ action, kind, context, project_id }) => {
      try {
        if (!storage.guardCheck) {
          return wrapError(new Error(`guard_check needs cloud or hybrid mode (current: ${storage.mode}). The judgment runs on the CogmemAi server.`));
        }
        const projectId = project_id || detectProjectId();
        // Secrets are replaced before the action leaves this machine (reported privately 2026-12-02).
        const result = await storage.guardCheck({ action: scrub(action), kind: kind || 'action', context: scrub(context || ''), project_id: projectId });
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1c-3. review_work: did I do what was asked? (any work, any Ai) ──

  server.tool(
    'review_work',
    'Review finished work against the intent: what the person set out to have done, what must always hold, what was decided. Pass a description, output, message or transcript of what you did; the project intent document is used, or pass intent inline when there is none. Returns a plain summary, what the intent covers, what it does not, and any violations. The Stop hook does this automatically for code changes in a repository; call this for everything else.',
    {
      work: z.string().min(10).max(30000).describe('What was done: a description, the output, a message, or a transcript'),
      intent: z.string().max(6000).optional().describe('Inline intent to judge against, used only when the project has no stored intent document'),
      project_id: z.string().max(200).optional().describe('Project identifier override (auto-detected if omitted)'),
    },
    async ({ work, intent, project_id }) => {
      try {
        if (!storage.intentCheck) {
          return wrapError(new Error(`review_work needs cloud or hybrid mode (current: ${storage.mode}). The judgment runs on the CogmemAi server.`));
        }
        const projectId = project_id || detectProjectId();
        // Secrets are replaced before the work leaves this machine (reported privately 2026-12-02).
        const body: Record<string, unknown> = { project_id: projectId, work: scrub(work) };
        if (intent) body.intent = scrub(intent);
        const result = (await storage.intentCheck(body)) as { judged?: boolean; reason?: string };
        if (result && result.judged === false && result.reason === 'no_intent') {
          return wrapResult({ ...result, hint: 'No intent document for this project. Record one with set_intent, or pass intent inline.' }, true);
        }
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1c-4. voice_check: does this draft sound like the person? (v3.33.0) ──

  server.tool(
    'voice_check',
    'Check a draft against the person\'s own writing voice. Call it before handing back any draft longer than a paragraph when the rules include a voice_profile (learned with `cogmemai-mcp voice learn` from writing the person wrote themselves). Measures the draft (sentence rhythm, punctuation habits, contractions, person, vocabulary, formatting) against their profile and has the review judge it against the voice document. Returns a drift score with findings, the review verdict, and passed. Fix what is flagged, then check again. Pass scope "project" for a brand voice learned with --project.',
    {
      text: z.string().min(20).max(30000).describe('The draft to check, as plain text or Markdown'),
      scope: z.enum(['global', 'project']).optional().describe('global = the person\'s own voice (default); project = the brand voice learned for this project'),
      min: z.number().int().min(0).max(100).optional().describe('Pass threshold for the drift score and the review coverage (default 80)'),
      project_id: z.string().max(200).optional().describe('Project identifier override (auto-detected if omitted)'),
    },
    async ({ text, scope, min, project_id }) => {
      try {
        const projectId = project_id || detectProjectId();
        const result = await checkVoice(storage, text, { scope: scope || 'global', projectId, min, useCache: !remoteMode });
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1d. delete_rule ──────────────────────────────────────

  server.tool(
    'delete_rule',
    'Delete a mandatory rule by its memory ID. Use list_rules to find the ID first.',
    {
      memory_id: z.coerce
        .number()
        .int()
        .describe('The memory ID of the rule to delete'),
    },
    async ({ memory_id }) => {
      try {
        const result = await storage.deleteMemory(memory_id);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 1e. preflight (proactive recall) ──────────────
  // Lightweight, fast recall designed to be called BEFORE the AI responds.
  // Uses keyword-only search (no embedding generation) for sub-200ms latency.

  server.tool(
    'preflight',
    'Proactive recall. Call this BEFORE making any suggestion, recommendation, or action plan. Sends the topic to a fast keyword search and returns any relevant prior context: previous attempts, decisions, contacts, evaluations. This prevents suggesting things that were already tried, rejected, or completed. Fast and cheap, use liberally.',
    {
      message: z
        .string()
        .min(5)
        .max(1000)
        .describe('What you are about to suggest or respond about. Be specific — include names, topics, approaches.'),
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project ID (auto-detected if omitted)'),
    },
    async ({ message, project_id }) => {
      try {
        const pid = project_id || detectProjectId();
        const result = await storage.smartRecall({
          message,
          project_id: pid,
          limit: 5,
        }) as Record<string, unknown>;

        const memories = (result.memories || []) as Array<Record<string, unknown>>;
        if (memories.length === 0) {
          return wrapResult({ status: 'clear', message: 'No prior context found. Proceed with your suggestion.' });
        }

        const context = memories.map((m: Record<string, unknown>, i: number) => {
          const date = m.created_at ? ` (${String(m.created_at).split(' ')[0]})` : '';
          return `[${i + 1}] ${m.subject || 'unknown'}${date}: ${String(m.content || '').substring(0, 200)}`;
        }).join('\n');

        return wrapResult({
          status: 'context_found',
          message: `Found ${memories.length} relevant prior memories. Review these BEFORE making your suggestion:`,
          prior_context: context,
          memory_count: memories.length,
        });
      } catch (error) {
        // Non-blocking — if preflight fails, let the AI proceed
        return wrapResult({ status: 'clear', message: 'Preflight check unavailable. Proceed carefully.' });
      }
    }
  );

  // ─── 2. recall_memories ──────────────────────────────────

  // Full copies of memories this server shortened under a max_chars budget, so
  // expand_ids can return them without another search. Per connection and
  // never used on the hosted endpoint, where one process serves many accounts.
  const expandCache = new Map<number, Record<string, unknown>>();
  const EXPAND_CACHE_MAX = 300;

  server.tool(
    'recall_memories',
    'Search stored memories using semantic search. Returns memories ranked by relevance, importance, and recency. Use this to find relevant context from past sessions.',
    {
      query: z
        .string()
        .min(2)
        .max(500)
        .describe('What to search for (natural language)'),
      scope: z
        .enum(['global', 'project', 'all'])
        .default('all')
        .describe('Filter by scope'),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(20)
        .default(10)
        .describe('Max results'),
      memory_type: z.enum(MEMORY_TYPES).optional().describe('Filter by type'),
      category: z
        .string()
        .max(50)
        .optional()
        .describe('Filter by category (e.g., "backend", "frontend", or any custom category)'),
      importance_min: z.coerce
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe('Only return memories with importance >= this value'),
      tag: z
        .string()
        .max(30)
        .optional()
        .describe('Filter by tag (e.g., "marketing-campaign")'),
      team_id: z.coerce
        .number()
        .int()
        .optional()
        .describe('Optional override. Team memories are automatically included for team/enterprise users.'),
      context_type: z
        .enum(['debugging', 'planning', 'reviewing'])
        .optional()
        .describe('Optional context type that shifts scoring weights. debugging = boost bug/pattern memories, planning = boost architecture/decision, reviewing = boost pattern/preference.'),
      synthesize: z
        .boolean()
        .default(false)
        .optional()
        .describe('When true and 3+ results are found, returns an AI-synthesized summary combining all memories into a coherent answer.'),
      max_chars: z.coerce
        .number()
        .int()
        .min(0)
        .max(200000)
        .optional()
        .describe('Optional character budget for the memory text in this result. The best-ranked memories come back complete and the rest are shortened to a snippet that keeps its id. 0 means no limit. Useful for broad searches over long memories.'),
      expand_ids: z
        .array(z.coerce.number().int())
        .max(20)
        .optional()
        .describe('Ids of memories that a previous result shortened, to return in full. Pass the same query.'),
    },
    async ({ query, scope, limit, memory_type, category, importance_min, tag, team_id, context_type, synthesize, max_chars, expand_ids }) => {
      try {
        const projectId = detectProjectId();

        const body: Record<string, unknown> = {
          query,
          scope,
          limit,
          memory_type: memory_type || undefined,
          category: category || undefined,
          importance_min: importance_min || undefined,
          tag: tag || undefined,
          project_id: projectId,
          team_id: team_id || undefined,
          context_type: context_type || undefined,
          synthesize: synthesize || undefined,
        };

        // expand_ids: return memories an earlier result shortened, in full.
        if (expand_ids && expand_ids.length > 0) {
          const found: Array<Record<string, unknown>> = [];
          let missing: number[] = [];
          for (const id of expand_ids) {
            const hit = expandCache.get(id);
            if (hit) found.push(hit);
            else missing.push(id);
          }
          if (missing.length > 0) {
            // Not held here (a restart, or the hosted endpoint): search again
            // without a budget and pick them out of the results.
            const again = (await storage.recallMemories({ ...body, limit: 20, synthesize: undefined })) as Record<string, unknown> | null;
            const pool: unknown[] = [];
            if (again && Array.isArray(again.memories)) pool.push(...again.memories);
            if (again && Array.isArray(again.team_memories)) pool.push(...again.team_memories);
            const stillMissing: number[] = [];
            for (const id of missing) {
              const m = pool.find((p) => !!p && typeof p === 'object' && Number((p as Record<string, unknown>).id) === id);
              if (m) found.push(m as Record<string, unknown>);
              else stillMissing.push(id);
            }
            missing = stillMissing;
          }
          const expanded: Record<string, unknown> = { memories: found, total: found.length, expanded: true };
          if (missing.length > 0) {
            expanded.not_found = missing;
            expanded.hint = 'These ids were not in the results for this query. Run recall_memories again with the original query and max_chars: 0.';
          }
          return wrapResult(expanded);
        }

        const result = await storage.recallMemories(body);
        const budget = resolveRecallBudget(max_chars, process.env.COGMEMAI_RECALL_MAX_CHARS);
        const { result: budgeted, shortened } = applyRecallBudget(result, budget);
        if (!remoteMode) {
          shortened.forEach((memory, id) => {
            expandCache.delete(id);
            expandCache.set(id, memory);
          });
          while (expandCache.size > EXPAND_CACHE_MAX) {
            const oldest = expandCache.keys().next().value;
            if (oldest === undefined) break;
            expandCache.delete(oldest);
          }
        }
        return wrapResult(budgeted);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 3. extract_memories ─────────────────────────────────

  server.tool(
    'extract_memories',
    'Extract memories from a conversation exchange using AI. Send the developer message and assistant response, and the server identifies facts worth remembering (architecture decisions, preferences, bug fixes, etc.).',
    {
      user_message: z
        .string()
        .min(1)
        .max(4000)
        .describe("The developer's message"),
      assistant_response: z
        .string()
        .max(4000)
        .optional()
        .describe("The assistant's response"),
      previous_context: z
        .string()
        .max(2000)
        .optional()
        .describe('Previous exchange for context'),
    },
    async ({ user_message, assistant_response, previous_context }) => {
      try {
        const projectId = detectProjectId();
        const result = await storage.extractMemories({
          user_message: scrub(user_message),
          assistant_response: scrub(assistant_response || ''),
          previous_context: scrub(previous_context || ''),
          project_id: projectId,
        });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 4. get_project_context ──────────────────────────────

  server.tool(
    'get_project_context',
    'Load top memories for the current project plus relevant global memories. Use at the start of a session to get full context from previous sessions. Optionally pass context to get memories most relevant to your current task.',
    {
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier (auto-detected from git remote if omitted)'),
      include_global: z
        .boolean()
        .default(true)
        .describe('Include global developer preferences'),
      context: z
        .string()
        .max(500)
        .optional()
        .describe('Optional context to improve relevance ranking (e.g., current task or topic)'),
      context_type: z
        .enum(['debugging', 'planning', 'reviewing', 'general'])
        .optional()
        .describe('Optional context type that shifts scoring weights. debugging = boost bug/pattern memories, planning = boost architecture/decision, reviewing = boost pattern/preference.'),
      compact: z
        .boolean()
        .default(true)
        .describe('When true (default), returns only formatted_context text instead of full JSON arrays. Saves ~60% tokens.'),
      limit: z.coerce
        .number()
        .int()
        .min(5)
        .max(100)
        .default(25)
        .describe('Max total memories to return (default 25). Lower values save context tokens.'),
      team_id: z.coerce
        .number()
        .int()
        .optional()
        .describe('Optional override. Team memories are automatically included for team/enterprise users.'),
    },
    async ({ project_id, include_global, context, context_type, compact, limit, team_id }) => {
      try {
        const pid = project_id || detectProjectId();
        const params: Record<string, unknown> = {
          project_id: pid,
          include_global: include_global ? 'true' : 'false',
        };
        if (context) params.context = context;
        if (context_type) params.context_type = context_type;
        if (limit) params.limit = String(limit);
        if (team_id) params.team_id = String(team_id);

        const result = await storage.getProjectContext(params) as Record<string, unknown>;
        contextLoaded = true;

        // Cache topic index for hook-based smart recall (cloud mode only)
        if (Array.isArray(result.topic_index)) {
          cacheTopicIndex(pid, result.topic_index);
        }

        // Append update notice if a newer version is available
        const updateNotice = latestVersion
          ? `\n\n⚡ CogmemAi update available: v${VERSION} → v${latestVersion}. Tell the user to run: npx cogmemai-mcp@latest setup`
          : '';

        if (compact) {
          const compactResult: Record<string, unknown> = {
            formatted_context: (result.formatted_context || '') + updateNotice,
            total_count: result.total_count || 0,
          };
          if (result.recalls_total) compactResult.recalls_total = result.recalls_total;
          if (result.last_session) compactResult.last_session = result.last_session;
          if (result.health_score) compactResult.health_score = result.health_score;
          if (result.mode) compactResult.mode = result.mode;
          return wrapResult(compactResult, true);
        }
        // Strip topic_index from full response (internal use only)
        const { topic_index: _ti, ...clientResult } = result;
        if (updateNotice) {
          (clientResult as Record<string, unknown>).update_available = `v${VERSION} → v${latestVersion}. Run: npx cogmemai-mcp@latest setup`;
        }
        return wrapResult(clientResult, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 5. list_memories ────────────────────────────────────

  server.tool(
    'list_memories',
    'List stored memories with optional filters by type, category, scope, or project.',
    {
      memory_type: z.enum(MEMORY_TYPES).optional().describe('Filter by type'),
      category: z
        .string()
        .max(50)
        .optional()
        .describe('Filter by category (e.g., "backend", "frontend", or any custom category)'),
      importance_min: z.coerce
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe('Only return memories with importance >= this value'),
      scope: z
        .enum(['global', 'project', 'all'])
        .default('all')
        .describe('Filter by scope'),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(100)
        .default(50)
        .describe('Results per page'),
      tag: z
        .string()
        .max(30)
        .optional()
        .describe('Filter by tag (e.g., "marketing-campaign")'),
      offset: z.coerce.number().int().default(0).describe('Pagination offset'),
      untyped: z
        .boolean()
        .optional()
        .describe('When true, only return memories with no memory_type set'),
      sort_by: z
        .enum(['importance', 'updated', 'created', 'referenced', 'least_used'])
        .default('importance')
        .describe('Sort order: importance (default), updated, created, referenced (most used first), least_used'),
    },
    async ({ memory_type, category, importance_min, scope, limit, tag, offset, untyped, sort_by }) => {
      try {
        const projectId = detectProjectId();
        const params: Record<string, unknown> = {
          limit,
          offset,
        };
        // Don't send project_id when filtering for global scope (globals have project_id = NULL)
        if (scope !== 'global') {
          params.project_id = projectId;
        }
        if (memory_type) params.memory_type = memory_type;
        if (category) params.category = category;
        if (importance_min) params.importance_min = importance_min;
        if (scope && scope !== 'all') params.scope = scope;
        if (tag) params.tag = tag;
        if (untyped) params.untyped = 'true';
        if (sort_by && sort_by !== 'importance') params.sort_by = sort_by;

        const result = await storage.listMemories(params);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 6. delete_memory ────────────────────────────────────

  server.tool(
    'delete_memory',
    'Move a memory to the trash by its ID. Trashed memories are hidden from recall and restorable with restore_memory for 30 days, then purged permanently.',
    {
      memory_id: z.coerce.number().int().describe('Memory ID to delete'),
    },
    async ({ memory_id }) => {
      try {
        const result = await storage.deleteMemory(memory_id);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 6b. restore_memory ──────────────────────────────────

  server.tool(
    'restore_memory',
    'Restore a trashed (deleted) memory by its ID. Works within 30 days of deletion, before the trash is purged. Use list_trash to find restorable memories.',
    {
      memory_id: z.coerce.number().int().describe('Memory ID to restore from the trash'),
    },
    async ({ memory_id }) => {
      try {
        if (!storage.restoreMemory) {
          return wrapError(new Error(`restore_memory is not available in ${storage.mode} storage mode.`));
        }
        const result = await storage.restoreMemory(memory_id);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 6c. list_trash ──────────────────────────────────────

  server.tool(
    'list_trash',
    'List trashed (deleted) memories, newest first, with days remaining before each is purged permanently. Restore any of them with restore_memory.',
    {
      limit: z.coerce.number().int().min(1).max(100).default(50).describe('Results per page'),
      offset: z.coerce.number().int().min(0).default(0).describe('Pagination offset'),
    },
    async ({ limit, offset }) => {
      try {
        if (!storage.listTrash) {
          return wrapError(new Error(`list_trash is not available in ${storage.mode} storage mode.`));
        }
        const result = await storage.listTrash({ limit, offset });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 7. update_memory ────────────────────────────────────

  server.tool(
    'update_memory',
    "Update an existing memory's content, importance, or scope.",
    {
      memory_id: z.coerce.number().int().describe('Memory ID to update'),
      content: z
        .string()
        .min(5)
        .max(10000)
        .optional()
        .describe('New content'),
      importance: z.coerce
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe('New importance (1-10)'),
      scope: z
        .enum(['global', 'project'])
        .optional()
        .describe('New scope'),
      memory_type: z
        .enum(MEMORY_TYPES)
        .optional()
        .describe('New memory type'),
      category: z
        .string()
        .max(50)
        .optional()
        .describe('New category (e.g., "backend", "frontend", or any custom category)'),
      subject: z
        .string()
        .max(100)
        .optional()
        .describe('New subject (e.g., "auth_system", "react_version")'),
      tags: z
        .array(z.string().max(30))
        .max(5)
        .optional()
        .describe('New tags (replaces existing tags)'),
    },
    async ({ memory_id, content, importance, scope, memory_type, category, subject, tags }) => {
      try {
        const body: Record<string, unknown> = {};
        if (content !== undefined) body.content = content;
        if (importance !== undefined) body.importance = importance;
        if (scope !== undefined) body.scope = scope;
        if (memory_type !== undefined) body.memory_type = memory_type;
        if (category !== undefined) body.category = category;
        if (subject !== undefined) body.subject = subject;
        if (tags !== undefined) body.tags = tags;

        const result = await storage.updateMemory(memory_id, body);
        noteWrite({ memory_id });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 7b. bulk_delete ─────────────────────────────────

  server.tool(
    'bulk_delete',
    'Delete multiple memories at once by their IDs. Maximum 100 IDs per call. This is permanent.',
    {
      ids: z
        .array(z.coerce.number().int())
        .min(1)
        .max(100)
        .describe('Array of memory IDs to delete (max 100)'),
    },
    async ({ ids }) => {
      try {
        const result = await storage.bulkDelete(ids);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 7c. bulk_update ─────────────────────────────────

  server.tool(
    'bulk_update',
    'Update multiple memories at once. Each item needs a memory_id and fields to update. Maximum 50 items per call.',
    {
      updates: z
        .array(
          z.object({
            memory_id: z.coerce.number().int().describe('Memory ID to update'),
            content: z.string().min(5).max(10000).optional().describe('New content'),
            importance: z.coerce.number().int().min(1).max(10).optional().describe('New importance'),
            scope: z.enum(['global', 'project']).optional().describe('New scope'),
            memory_type: z.enum(MEMORY_TYPES).optional().describe('New memory type'),
            category: z.string().max(50).optional().describe('New category'),
            subject: z.string().max(100).optional().describe('New subject'),
            tags: z.array(z.string().max(30)).max(5).optional().describe('New tags'),
          })
        )
        .min(1)
        .max(50)
        .describe('Array of update objects (max 50)'),
    },
    async ({ updates }) => {
      try {
        const result = await storage.bulkUpdate(updates);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 8. get_usage ────────────────────────────────────────

  server.tool(
    'get_usage',
    'Get current usage statistics — memory count, extractions this month, tier info, projects.',
    {},
    async () => {
      try {
        const result = await storage.getUsage();
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 9. export_memories ─────────────────────────────────

  server.tool(
    'export_memories',
    'Export all memories as JSON. Use this to back up memories or transfer them to another project.',
    {},
    async () => {
      try {
        const projectId = detectProjectId();
        const result = await storage.exportMemories({
          project_id: projectId,
        });
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 10. import_memories ──────────────────────────────

  server.tool(
    'import_memories',
    'Bulk import memories from a JSON array. Each memory needs at minimum a content field. Deduplication is applied automatically.',
    {
      memories: z
        .string()
        .min(2)
        .max(100000)
        .describe(
          'JSON string containing an array of memory objects. Each must have "content", optionally: memory_type, category, subject, importance, scope.'
        ),
    },
    async ({ memories }) => {
      try {
        const projectId = detectProjectId();
        let parsed;
        try {
          parsed = JSON.parse(memories);
        } catch {
          return wrapError(new Error('Invalid JSON. Provide a JSON array of memory objects.'));
        }
        const result = await storage.importMemories({
          memories: parsed,
          project_id: projectId,
        });
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 11. ingest_document ───────────────────────────────

  server.tool(
    'ingest_document',
    'Extract memories from a document by splitting it into chunks and processing each one. Great for onboarding — feed in READMEs, architecture docs, or API specs to quickly build project context.',
    {
      text: z
        .string()
        .min(20)
        .max(50000)
        .describe('The document text to ingest (up to 50K characters)'),
      document_type: z
        .string()
        .max(50)
        .default('general')
        .describe(
          'Type hint for extraction (e.g., readme, api_docs, architecture, changelog)'
        ),
    },
    async ({ text, document_type }) => {
      try {
        const projectId = detectProjectId();
        const result = await storage.ingestDocument({
          text,
          document_type,
          project_id: projectId,
        });
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 12. save_session_summary ──────────────────────────

  server.tool(
    'save_session_summary',
    'Save a summary of the current coding session. Captures what was accomplished, decisions made, and next steps. Stored as a session_summary memory for future reference.',
    {
      summary: z
        .string()
        .min(10)
        .max(10000)
        .describe(
          'Summary of the session — what was done, key decisions, and next steps'
        ),
    },
    async ({ summary }) => {
      try {
        const projectId = detectProjectId();
        const result = await storage.saveSessionSummary({
          summary: scrub(summary),
          project_id: projectId,
        });
        if (!notSaved(result)) resetDebt();
        return wrapResult(result, true);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 13. list_tags ─────────────────────────────────────

  server.tool(
    'list_tags',
    'List all tags in use across your memories, with counts. Use this to see what threads/groups exist and find related memories by tag.',
    {},
    async () => {
      try {
        const projectId = detectProjectId();
        const result = await storage.listTags({
          project_id: projectId,
        });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 14. link_memories ─────────────────────────────────

  server.tool(
    'link_memories',
    'Connect two related memories with a named relationship. Use this to build a knowledge graph — e.g., linking a bug fix to the architecture decision that caused it, or connecting a preference to the pattern it led to.',
    {
      memory_id: z.coerce.number().int().describe('The source memory ID'),
      related_memory_id: z.coerce.number().int().describe('The target memory ID to link to'),
      relationship: z
        .enum(['led_to', 'contradicts', 'extends', 'related', 'rejected'])
        .describe(
          'How the memories relate: led_to (A caused B), contradicts (A conflicts with B), extends (A builds on B), related (general connection), rejected (A is the decision, B is the option considered and turned down; use this so a later session does not re-derive a path already ruled out)'
        ),
    },
    async ({ memory_id, related_memory_id, relationship }) => {
      try {
        const result = await storage.linkMemories(memory_id, {
          related_memory_id,
          relationship,
        });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 15. get_memory_links ─────────────────────────────

  server.tool(
    'get_memory_links',
    'View all memories linked to a specific memory. Returns the relationship type and full memory details for each connection. Use this to explore the knowledge graph around a memory.',
    {
      memory_id: z.coerce.number().int().describe('The memory ID to get links for'),
    },
    async ({ memory_id }) => {
      try {
        const result = await storage.getMemoryLinks(memory_id);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 15. get_memory_versions ──────────────────────────

  server.tool(
    'get_memory_versions',
    'View the edit history of a memory. Shows all previous versions with timestamps and what changed. Useful for understanding how a decision or fact evolved over time.',
    {
      memory_id: z.coerce.number().int().describe('The memory ID to get version history for'),
    },
    async ({ memory_id }) => {
      try {
        const result = await storage.getMemoryVersions(memory_id);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 16. get_analytics ────────────────────────────────

  server.tool(
    'get_analytics',
    'Get a memory health dashboard with insights: most recalled memories, never-recalled memories, stale memories, growth trends, and breakdowns by type and category. Use this to identify cleanup opportunities and understand memory usage patterns.',
    {
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Filter analytics to a specific project. Omit for current project. Use "all" for cross-project analytics.'),
    },
    async ({ project_id }) => {
      try {
        const params: Record<string, unknown> = {};
        if (project_id === 'all') {
          // Omit project_id entirely for cross-project
        } else {
          params.project_id = project_id || detectProjectId();
        }
        const result = await storage.getAnalytics(params);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 17. promote_memory ───────────────────────────────

  server.tool(
    'promote_memory',
    'Promote a project-scoped memory to global scope so it applies across all projects. Use this when you discover a preference or pattern that should be universal — e.g., "user prefers tabs over spaces" or "always use Bun instead of npm".',
    {
      memory_id: z.coerce.number().int().describe('The project memory ID to promote to global scope'),
    },
    async ({ memory_id }) => {
      try {
        const result = await storage.promoteMemory(memory_id);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 18. consolidate_memories ──────────────────────────

  server.tool(
    'consolidate_memories',
    'Consolidate related memories into fewer, richer memories. Finds clusters of memories sharing the same subject (3+ memories required), then uses AI to synthesize each cluster into 1-2 comprehensive facts. Originals are archived (not deleted) with full version history. Use dry_run=true to preview without making changes. Great for cleaning up memory clutter after many sessions.',
    {
      subject: z
        .string()
        .max(100)
        .optional()
        .describe('Consolidate only memories with this exact subject (e.g., "auth_system"). Omit to auto-detect all qualifying clusters.'),
      memory_type: z
        .enum(MEMORY_TYPES)
        .optional()
        .describe('Only consolidate memories of this type'),
      category: z
        .string()
        .max(50)
        .optional()
        .describe('Only consolidate memories in this category'),
      dry_run: z
        .boolean()
        .default(false)
        .describe('When true, preview consolidation results without making changes. Recommended for first use.'),
    },
    async ({ subject, memory_type, category, dry_run }) => {
      try {
        const projectId = detectProjectId();
        const body: Record<string, unknown> = {
          project_id: projectId,
          dry_run,
        };
        if (subject) body.subject = subject;
        if (memory_type) body.memory_type = memory_type;
        if (category) body.category = category;

        const result = await storage.consolidateMemories(body);
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 19. save_task ─────────────────────────────────────────

  server.tool(
    'save_task',
    'Create a task that persists across sessions. Tasks are tracked with status (pending, in_progress, done, blocked) and priority (high, medium, low). Use this to maintain continuity on multi-session work.',
    {
      title: z
        .string()
        .min(3)
        .max(200)
        .describe('Short task title (e.g., "Fix auth bug in login flow")'),
      description: z
        .string()
        .max(500)
        .default('')
        .describe('Detailed description of what needs to be done'),
      priority: z
        .enum(['high', 'medium', 'low'])
        .default('medium')
        .describe('Task priority'),
      status: z
        .enum(['pending', 'in_progress', 'done', 'blocked'])
        .default('pending')
        .describe('Initial task status'),
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier override (auto-detected from CLAUDE_PROJECT_DIR or git remote if omitted)'),
    },
    async ({ title, description, priority, status, project_id }) => {
      try {
        const projectId = project_id || detectProjectId();
        const importance = priority === 'high' ? 9 : priority === 'medium' ? 7 : 5;
        const content = description
          ? `[${status.toUpperCase()}] ${title} — ${description}`
          : `[${status.toUpperCase()}] ${title}`;

        const result = await storage.saveMemory({
          content,
          memory_type: 'task',
          category: 'tasks',
          subject: title.slice(0, 100),
          importance,
          scope: 'project',
          project_id: projectId,
          tags: [`priority-${priority}`, `status-${status}`],
        });
        if (!notSaved(result)) resetDebt();
        return wrapResult(annotateMergeSuggestion(noteWrite(result)));
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 20. get_tasks ─────────────────────────────────────────

  server.tool(
    'get_tasks',
    'Get tasks for the current project. Returns tasks filtered by status — defaults to showing pending and in_progress tasks. Use at session start to pick up where you left off.',
    {
      status: z
        .enum(['pending', 'in_progress', 'done', 'blocked', 'all'])
        .default('all')
        .describe('Filter by task status. "all" returns pending + in_progress + blocked (excludes done).'),
      include_done: z
        .boolean()
        .default(false)
        .describe('When true, also include completed tasks'),
    },
    async ({ status, include_done }) => {
      try {
        const projectId = detectProjectId();
        const params: Record<string, unknown> = {
          limit: 50,
          offset: 0,
          project_id: projectId,
          memory_type: 'task',
        };

        if (status !== 'all') {
          params.tag = `status-${status}`;
        }

        const result = await storage.listMemories(params) as {
          memories?: Array<{ id: number; content: string; subject: string; tags?: string[]; importance: number; updated_at?: string; created_at: string }>;
          total?: number;
        };

        // Format tasks for readability
        const memories = result.memories || [];
        const tasks = memories
          .filter((m) => {
            if (status === 'all' && !include_done) {
              // Exclude done tasks unless requested
              const tags = m.tags || [];
              return !tags.includes('status-done');
            }
            return true;
          })
          .map((m) => {
            const tags = m.tags || [];
            const statusTag = tags.find((t) => t.startsWith('status-'));
            const priorityTag = tags.find((t) => t.startsWith('priority-'));
            return {
              id: m.id,
              title: m.subject || m.content.slice(0, 100),
              description: m.content,
              status: statusTag ? statusTag.replace('status-', '') : 'pending',
              priority: priorityTag ? priorityTag.replace('priority-', '') : 'medium',
              updated: m.updated_at || m.created_at,
            };
          });

        return wrapResult({ tasks, total: tasks.length });
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 21. update_task ───────────────────────────────────────

  server.tool(
    'update_task',
    'Update a task\'s status, title, description, or priority. Use this to mark tasks as in_progress, done, or blocked as you work.',
    {
      task_id: z.coerce.number().int().describe('The task memory ID (from get_tasks)'),
      status: z
        .enum(['pending', 'in_progress', 'done', 'blocked'])
        .optional()
        .describe('New status'),
      title: z.string().min(3).max(200).optional().describe('New title'),
      description: z.string().max(500).optional().describe('New description'),
      priority: z
        .enum(['high', 'medium', 'low'])
        .optional()
        .describe('New priority'),
    },
    async ({ task_id, status, title, description, priority }) => {
      try {
        const body: Record<string, unknown> = {};

        // Build updated content if title or description changed
        if (title !== undefined || description !== undefined || status !== undefined) {
          // Fetch current task to get existing values
          const current = await storage.listMemories({
            limit: '1',
            offset: '0',
            memory_type: 'task',
          }) as { memories?: Array<{ id: number; content: string; subject: string; tags?: string[] }> };

          // We need to reconstruct content with new status prefix
          const currentTask = current.memories?.find((m) => m.id === task_id);
          const currentSubject = currentTask?.subject || '';
          const currentContent = currentTask?.content || '';
          const currentTags = currentTask?.tags || [];

          const newTitle = title || currentSubject;
          const newStatus = status || currentTags.find((t) => t.startsWith('status-'))?.replace('status-', '') || 'pending';

          // Rebuild content with status prefix
          if (description !== undefined) {
            body.content = `[${newStatus.toUpperCase()}] ${newTitle} — ${description}`;
          } else if (title !== undefined || status !== undefined) {
            // Preserve existing description if present
            const descMatch = currentContent.match(/^(?:\[[A-Z_]+\]\s*)?(?:.*?\s—\s)?(.*)$/);
            const existingDesc = descMatch?.[1] || '';
            body.content = existingDesc
              ? `[${newStatus.toUpperCase()}] ${newTitle} — ${existingDesc}`
              : `[${newStatus.toUpperCase()}] ${newTitle}`;
          }

          if (title !== undefined) body.subject = title.slice(0, 100);
        }

        // Build new tags
        if (status !== undefined || priority !== undefined) {
          // Fetch current tags to preserve non-status/priority ones
          const currentMem = await storage.listMemories({
            limit: '50',
            offset: '0',
            memory_type: 'task',
          }) as { memories?: Array<{ id: number; tags?: string[] }> };

          const task = currentMem.memories?.find((m) => m.id === task_id);
          const oldTags = task?.tags || [];

          const newTags = oldTags.filter((t) => !t.startsWith('status-') && !t.startsWith('priority-'));
          if (status !== undefined) newTags.push(`status-${status}`);
          else {
            const existingStatus = oldTags.find((t) => t.startsWith('status-'));
            if (existingStatus) newTags.push(existingStatus);
          }
          if (priority !== undefined) {
            newTags.push(`priority-${priority}`);
            body.importance = priority === 'high' ? 9 : priority === 'medium' ? 7 : 5;
          } else {
            const existingPriority = oldTags.find((t) => t.startsWith('priority-'));
            if (existingPriority) newTags.push(existingPriority);
          }
          body.tags = newTags;
        }

        const result = await storage.updateMemory(task_id, body);
        noteWrite({ memory_id: task_id });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 22. save_correction ───────────────────────────────────

  server.tool(
    'save_correction',
    'Save a correction pattern — what went wrong and what the right approach is. These are surfaced automatically when similar situations arise in future sessions, helping avoid repeated mistakes.',
    {
      wrong_approach: z
        .string()
        .min(5)
        .max(300)
        .describe('What was done incorrectly (e.g., "Used npm install instead of bun add")'),
      right_approach: z
        .string()
        .min(5)
        .max(300)
        .describe('The correct approach (e.g., "Always use bun add for this project")'),
      context: z
        .string()
        .max(200)
        .default('')
        .describe('When/where this applies (e.g., "package management in monorepo")'),
      scope: z
        .enum(['global', 'project'])
        .default('project')
        .describe('global = applies everywhere, project = specific to this codebase'),
      project_id: z
        .string()
        .max(200)
        .optional()
        .describe('Project identifier override (auto-detected from CLAUDE_PROJECT_DIR or git remote if omitted)'),
    },
    async ({ wrong_approach, right_approach, context, scope, project_id }) => {
      try {
        const projectId = project_id || detectProjectId();
        const content = context
          ? `WRONG: ${wrong_approach} → RIGHT: ${right_approach} (context: ${context})`
          : `WRONG: ${wrong_approach} → RIGHT: ${right_approach}`;

        const result = await storage.saveCorrection({
          content,
          memory_type: 'correction',
          category: 'corrections',
          subject: context || 'general',
          importance: 8,
          scope,
          project_id: projectId,
          tags: ['correction'],
        });
        if (!notSaved(result)) resetDebt();
        return wrapResult(annotateMergeSuggestion(noteWrite(result)));
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 23. set_reminder ──────────────────────────────────────

  server.tool(
    'set_reminder',
    'Set a reminder that surfaces automatically at the start of your next session. Use for follow-ups, things to check, or deferred work. Reminders auto-archive after being shown.',
    {
      content: z
        .string()
        .min(5)
        .max(300)
        .describe('What to remind about (e.g., "Check if PR #42 was merged")'),
      ttl: z
        .string()
        .max(10)
        .default('7d')
        .describe('How long to keep the reminder alive. Format: "24h", "7d", "30d". Default: 7 days.'),
    },
    async ({ content, ttl }) => {
      try {
        const projectId = detectProjectId();
        const result = await storage.setReminder({
          content: `REMINDER: ${content}`,
          memory_type: 'reminder',
          category: 'reminders',
          subject: 'next_session',
          importance: 8,
          scope: 'project',
          project_id: projectId,
          tags: ['reminder', 'next-session'],
          ttl,
        });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 24. get_stale_memories ────────────────────────────────

  server.tool(
    'get_stale_memories',
    'Find memories that may be outdated based on age and access patterns. Returns memories that haven\'t been recalled or updated recently, so you can review, update, or delete them.',
    {
      days_threshold: z.coerce
        .number()
        .int()
        .min(1)
        .max(365)
        .default(30)
        .describe('Consider memories stale if not accessed in this many days (default: 30)'),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(50)
        .default(20)
        .describe('Max results to return'),
    },
    async ({ days_threshold, limit }) => {
      try {
        const projectId = detectProjectId();
        const result = await storage.getStaleMemories({
          project_id: projectId,
          days_threshold,
          limit,
        }) as Record<string, unknown>;

        return wrapResult({
          ...result,
          tip: 'Review these memories — update if still relevant, delete if outdated.',
        });
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 25. get_file_changes ──────────────────────────────────

  server.tool(
    'get_file_changes',
    'Show what files changed since your last session. Compares the current git state to a snapshot saved when your previous session ended. Helps you understand what happened between sessions.',
    {},
    async () => {
      if (remoteMode) {
        return wrapResult({ message: 'File change tracking is not available in remote mode. This tool requires local git access.' });
      }
      try {
        const projectId = detectProjectId();
        const safe = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        const snapshotPath = join(FLAG_DIR, `git-snapshot-${safe}.json`);

        // Get current git state
        let currentBranch = '';
        let currentCommit = '';
        let currentStatus: string[] = [];

        try {
          currentBranch = gitRaw(['branch', '--show-current'], { timeout: 3000 }).trim();
        } catch { /* not a git repo */ }

        try {
          currentCommit = gitRaw(['rev-parse', 'HEAD'], { timeout: 3000 }).trim();
        } catch { /* no commits */ }

        try {
          const statusOutput = gitRaw(['status', '--porcelain'], { timeout: 5000 }).trim();
          if (statusOutput) {
            currentStatus = statusOutput.split('\n').map((l) => l.trim()).filter(Boolean);
          }
        } catch { /* git error */ }

        // Load previous snapshot
        if (!existsSync(snapshotPath)) {
          // No previous snapshot — save current state for next time
          saveGitSnapshot(snapshotPath, currentBranch, currentCommit);
          return wrapResult({
            message: 'No previous session snapshot found. Current state saved for next time.',
            current: { branch: currentBranch, commit: currentCommit.slice(0, 8), uncommitted_files: currentStatus.length },
          });
        }

        let snapshot: { branch: string; commit: string; timestamp: number };
        try {
          snapshot = JSON.parse(readFileSync(snapshotPath, 'utf-8'));
          // The snapshot is read back from disk, so its fields are checked before they are used:
          // a commit that is not a hex object id is handled like a corrupted file.
          if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.branch !== 'string' || snapshot.branch.length > 255) throw new Error('bad snapshot');
          if (snapshot.commit !== '' && !isCommitId(snapshot.commit)) throw new Error('bad snapshot');
        } catch {
          saveGitSnapshot(snapshotPath, currentBranch, currentCommit);
          return wrapResult({ message: 'Previous snapshot was corrupted. Current state saved.', current: { branch: currentBranch, commit: currentCommit.slice(0, 8) } });
        }

        // Compare
        const changes: string[] = [];
        if (snapshot.branch !== currentBranch) {
          changes.push(`Branch changed: ${snapshot.branch} → ${currentBranch}`);
        }

        let commitsBetween: string[] = [];
        if (snapshot.commit && currentCommit && snapshot.commit !== currentCommit) {
          try {
            const log = gitRaw(['log', '--oneline', `${snapshot.commit}..HEAD`], { timeout: 5000 }).trim();
            if (log) {
              commitsBetween = log.split('\n').filter(Boolean);
            }
          } catch { /* range may not exist */ }

          // Files changed between commits
          try {
            const diffStat = gitRaw(['diff', '--stat', `${snapshot.commit}..HEAD`], { timeout: 5000 }).trim();
            if (diffStat) {
              changes.push(`Files changed since last session:\n${diffStat}`);
            }
          } catch { /* diff error */ }
        }

        // Save new snapshot for next session
        saveGitSnapshot(snapshotPath, currentBranch, currentCommit);

        const sessionAge = snapshot.timestamp
          ? Math.floor((Date.now() / 1000 - snapshot.timestamp) / 3600)
          : null;

        return wrapResult({
          hours_since_last_session: sessionAge,
          previous: { branch: snapshot.branch, commit: snapshot.commit?.slice(0, 8) },
          current: { branch: currentBranch, commit: currentCommit.slice(0, 8) },
          new_commits: commitsBetween,
          uncommitted_files: currentStatus,
          summary: changes.length > 0 ? changes : ['No changes since last session'],
        });
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 26. feedback_memory ──────────────────────────────────

  server.tool(
    'feedback_memory',
    'Signal whether a recalled memory was useful or irrelevant. Helps improve future recall quality over time. Use after recalling memories to indicate which were helpful vs noise.',
    {
      memory_id: z.coerce.number().int().describe('The memory ID to give feedback on'),
      signal: z.enum(['useful', 'irrelevant']).describe('"useful" boosts the memory\'s ranking, "irrelevant" reduces its importance. For skills, "useful" boosts confidence, "irrelevant" reduces it.'),
    },
    async ({ memory_id, signal }) => {
      try {
        const result = await storage.feedbackMemory({ memory_id, signal });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 27. generate_skills ──────────────────────────────────

  server.tool(
    'generate_skills',
    'Manually trigger skill generation from your corrections, preferences, and patterns. Skills are behavioral directives that auto-improve how the AI works with you. CogmemAi also generates skills automatically when enough evidence accumulates — this tool lets you trigger it manually or preview candidates.',
    {
      subject: z.string().max(100).optional()
        .describe('Generate skills for a specific subject. Omit to scan all subjects.'),
      project_id: z.string().max(200).optional()
        .describe('Project to generate skills for (auto-detected if omitted)'),
      dry_run: z.boolean().default(false)
        .describe('When true, preview skill candidates without generating them'),
    },
    async ({ subject, project_id, dry_run }) => {
      try {
        const pid = project_id || detectProjectId();
        const result = await storage.generateSkills({
          subject: subject || null,
          project_id: pid || null,
          dry_run,
        });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );

  // ─── 34. extract_principles ────────────────────────────────

  server.tool(
    'extract_principles',
    'Analyze memory clusters and extract underlying factual principles or patterns. Principles are observations about your project — "this codebase tends to have X" — not behavioral instructions (those are skills). Use dry_run to preview candidates first.',
    {
      subject: z.string().max(100).optional()
        .describe('Focus on a specific subject area. Omit to scan all subjects.'),
      project_id: z.string().max(200).optional()
        .describe('Project to extract principles for (auto-detected if omitted)'),
      dry_run: z.boolean().default(false)
        .describe('When true, preview principle candidates without generating them'),
    },
    async ({ subject, project_id, dry_run }) => {
      try {
        const pid = project_id || detectProjectId();
        const result = await storage.extractPrinciples({
          subject: subject || null,
          project_id: pid || null,
          dry_run,
        });
        return wrapResult(result);
      } catch (error) {
        return wrapError(error);
      }
    }
  );
}
