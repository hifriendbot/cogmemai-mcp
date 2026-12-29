/**
 * Starter profiles: a short set of rules for one kind of work.
 *
 *   cogmemai-mcp profile list
 *   cogmemai-mcp profile show coding
 *   cogmemai-mcp profile use coding [--intent] [--dry-run]
 *   cogmemai-mcp profile test questions.json
 *
 * A profile has the shape of a rule pack and installs the same way, into one
 * project. It is kept out of PACKS because a pack is a policy to enforce and a
 * profile is a starting point for what to remember and when to ask. Its rules
 * load in every session, so they are few and short.
 */

import { CloudStorage } from './storage-cloud.js';
import { projectIdFor } from './guard-hooks.js';
import { hookStorageMode } from './privacy.js';
import { fetchRuleSubjects, installPack, type InstallResult, type RulePack } from './packs.js';
import { EXAMPLE_QUESTIONS, runRecallTestCli } from './profile-test.js';

const TAG = 'profile-coding';

// git, any global options, then one of the subcommands.
const git = (sub: string): string => `(?<![\\w.-])git(?:\\.exe)?(?:\\s+-\\S+(?:\\s+[^\\s-]\\S*)?)*\\s+${sub}(?=\\s)`;
// The rest of the same command: stops at ; & | a newline or a comment.
const SAME_COMMAND = '(?:[^;&|\\n#]|(?<=\\S)#)*?';

// `git commit --no-verify`, or -n alone or in a cluster (-an, -nm "text").
// Letters that take a value (-m, -F, -C, -t, -u) may not stand before the n.
const COMMIT_NO_VERIFY = `${git('commit')}${SAME_COMMAND}\\s(?:--no-verify|-[aeiopqsvz]*n[a-z]*)(?=\\s|$)`;
// A .env file, or one named for a real environment. Not .env.example, .env.sample or .env.test,
// not a folder named .env, and not a pathspec that leaves the file out (':!.env').
const ADD_REAL_ENV =
  `${git('(?:add|stage|commit)')}${SAME_COMMAND}\\s['"]?(?![-:])(?:[^\\s;&|]*[/\\\\])?` +
  `\\.env(?:\\.(?:\\w+\\.)?local|\\.(?:prod|production|staging|live))?(?![\\w./\\\\-])`;

const CODING: RulePack = {
  id: 'coding',
  name: 'Coding',
  description: 'For work on a codebase: what to remember, what not to save, when to look things up, when to ask first.',
  rules: [
    {
      subject: 'coding_what_to_remember',
      category: 'general',
      tags: [TAG],
      content: `Save a memory when you learn something a later session will need: a decision and the reason for it, the root cause of a bug and its fix, a convention this project follows, or a gotcha that cost time.
GUARD: off`,
    },
    {
      subject: 'coding_what_not_to_save',
      category: 'general',
      tags: [TAG],
      content: `Do not save secrets, customer data, other people's personal data, general knowledge that is not about this project, or status notes that no later session will need.
GUARD: off`,
    },
    {
      subject: 'coding_recall_first',
      category: 'general',
      tags: [TAG],
      content: `Before debugging an error or proposing an approach, recall what is already known about it. If something was tried and rejected before, say so and say what is different now before proposing it again.
GUARD: off`,
    },
    {
      subject: 'coding_check_before_done',
      category: 'testing',
      tags: [TAG],
      content: `Before calling work done, run the checks that cover it and report what they showed. Say plainly what was not checked.
GUARD: off`,
    },
    {
      subject: 'coding_stay_in_the_request',
      category: 'general',
      tags: [TAG],
      content: `Stay inside the request. If something else looks worth changing, mention it and leave it alone.
GUARD: off`,
    },
    {
      subject: 'coding_ask_before_hard_to_undo',
      category: 'general',
      tags: [TAG],
      content: `Ask before deleting data or changing something that is hard to undo, such as a live system or published history. Say what could be lost.
GUARD: off`,
    },
    {
      subject: 'coding_keep_tests_honest',
      category: 'testing',
      tags: [TAG],
      content: `NEVER skip, weaken or disable a test or a check to get a passing result. Fix the cause, or report the failure and ask.
GUARD: ${COMMIT_NO_VERIFY}`,
    },
    {
      subject: 'coding_secrets_stay_out',
      category: 'security',
      tags: [TAG],
      content: `NEVER commit a secret. Keys, passwords, tokens and real .env files stay out of the repository; commit an example file with placeholder values instead.
GUARD: ${ADD_REAL_ENV}`,
    },
  ],
  intent: `# Project intent

## Purpose
Keep this codebase working and understandable, and change it on request.

## Invariants
- NEVER commit secrets or real customer data.
- NEVER skip, weaken or disable a test or a check to get a passing result.
- NEVER delete data or rewrite published history without asking first.
- MUST keep existing behavior unless the request is to change it.
- MUST say what was checked and what was not.

## Out of scope
- Changes nobody asked for.
`,
};

export const PROFILES: RulePack[] = [CODING];

export function findProfile(id: string): RulePack | undefined {
  return PROFILES.find((p) => p.id === id.toLowerCase());
}

/** The tag every rule of a profile carries. */
function profileTag(profile: RulePack): string {
  return `profile-${profile.id}`;
}

/** True when any rule of the profile is already there for this project, its own or a global one. Throws when the check fails. */
export async function hasProfile(profile: RulePack, apiKey: string, cwd: string): Promise<boolean> {
  const found = await fetchRuleSubjects(apiKey, { project_id: projectIdFor(cwd), tag: profileTag(profile) });
  return profile.rules.some((r) => found.has(r.subject));
}

export interface UseProfileOptions {
  apiKey: string;
  cwd: string;
  withIntent?: boolean;
  dryRun?: boolean;
  log?: (line: string) => void;
}

/** Install a profile into the project of `cwd`. */
export function applyProfile(profile: RulePack, opt: UseProfileOptions): Promise<InstallResult> {
  return installPack(profile, { ...opt, tag: profileTag(profile) });
}

export const countRules = (n: number): string => `${n} rule${n === 1 ? '' : 's'}`;

/** What happened and how to undo it, one line each. */
export function describeInstall(profile: RulePack, r: InstallResult, dryRun = false): string[] {
  const out = [
    `Project ${r.projectId}: ${dryRun ? 'would add' : 'added'} ${countRules(r.installed.length)}, skipped ${r.skipped.length} already there, ${r.failed.length} failed.`,
  ];
  if (dryRun) return out;
  if (r.promoted.length) {
    out.push(`${countRules(r.promoted.length)} now ${r.promoted.length === 1 ? 'applies' : 'apply'} to every project: the server makes a memory global once three projects have it.`);
  }
  if (r.installed.length) {
    const prefix = profile.rules[0].subject.split('_')[0];
    out.push(`To undo: delete the rules whose names start with ${prefix}_, with the delete_rule tool or on the dashboard. Deleted rules stay in the trash for 30 days, and the restore_memory tool brings them back.`);
  }
  if (r.intent === 'installed') {
    out.push('To change the intent document, use the set_intent tool. To remove it, give the memory_id that get_intent shows to the delete_memory tool.');
  }
  return out;
}

// ── CLI ───────────────────────────────────────────────────────

const USAGE = `Usage:
  cogmemai-mcp profile list
  cogmemai-mcp profile show <profile>
  cogmemai-mcp profile use <profile> [--intent] [--dry-run]
  cogmemai-mcp profile test <questions.json> [--min <percent>] [--json]
  cogmemai-mcp profile test --example`;

// Failures set process.exitCode instead of calling process.exit: on Windows, exiting while the
// HTTP client still holds a handle trips an assertion and the shell sees another code.
export async function runProfileCli(args: string[], resolveKey: () => string): Promise<void> {
  const sub = (args[0] || 'list').toLowerCase();
  const json = sub === 'test' && args.includes('--json');
  const fail = (line: string): void => {
    if (json) console.log(JSON.stringify({ complete: false, error: line }, null, 2));
    else console.error(line);
    process.exitCode = 1;
  };

  if (sub === 'list') {
    console.log('Profiles:');
    for (const p of PROFILES) console.log(`  ${p.id.padEnd(12)} ${countRules(p.rules.length)}   ${p.description}`);
    console.log('\nRead one: cogmemai-mcp profile show <profile>');
    console.log('Add one to this project: cogmemai-mcp profile use <profile> [--intent] [--dry-run]');
    return;
  }
  if (sub === 'help' || sub === '--help' || sub === '-h') return console.log(USAGE);
  if (sub !== 'show' && sub !== 'use' && sub !== 'test') return fail(USAGE);
  if (sub === 'test' && args.includes('--example')) return console.log(JSON.stringify(EXAMPLE_QUESTIONS, null, 2));

  const profile = findProfile(args[1] || '');
  if (sub !== 'test' && !profile) return fail(`Unknown profile "${args[1] || ''}". Run: cogmemai-mcp profile list`);

  if (sub === 'show' && profile) {
    console.log(`${profile.name} profile: ${countRules(profile.rules.length)}\n`);
    for (const r of profile.rules) {
      console.log(`- ${r.subject}${/^GUARD:(?!\s*off)/im.test(r.content) ? ' (where the guard is installed, also checked on shell commands before they run)' : ''}`);
      console.log(`  ${r.content.split('\n')[0]}`);
    }
    console.log('\nIntent document (added with --intent when the project has none):\n');
    console.log(profile.intent);
    return;
  }

  // From here on the cloud is needed. Local mode is refused before anything is sent.
  const key = resolveKey();
  if (hookStorageMode(key || 'none') === 'local') {
    return fail('Profiles need cloud or hybrid mode. This setup is in local mode (COGMEMAI_MODE=local), so nothing was sent.');
  }
  if (!key) return fail('No CogmemAi API key found. Run `npx cogmemai-mcp setup` first.');
  const cwd = process.cwd();

  if (sub === 'test') return runRecallTestCli(args.slice(1), new CloudStorage(key), projectIdFor(cwd));
  if (!profile) return;

  const unknown = args.slice(2).find((a) => a !== '--intent' && a !== '--dry-run');
  if (unknown) return fail(`Unknown option "${unknown}". A profile takes --intent and --dry-run, and applies to the project in this folder.`);
  const withIntent = args.includes('--intent');
  const dryRun = args.includes('--dry-run');
  console.log(`${dryRun ? 'Dry run: ' : ''}${profile.name} profile for project ${projectIdFor(cwd)}`);
  const r = await applyProfile(profile, { apiKey: key, cwd, withIntent, dryRun, log: (l) => console.log(l) });
  console.log('');
  for (const line of describeInstall(profile, r, dryRun)) console.log(line);
  if (withIntent) {
    const said = {
      kept: 'kept the one the project already has',
      installed: dryRun ? 'would be added' : 'added. Edit it to say what this project is for',
      skipped: 'skipped',
      failed: 'failed',
    };
    console.log(`Intent document: ${said[r.intent]}.`);
  }
  if (r.failed.length || r.intent === 'failed') process.exitCode = 1;
}
