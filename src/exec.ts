/**
 * Child processes (3.34.1).
 *
 * git is started with an argument array and no shell, so nothing inside an
 * argument is ever read as a command. Values that arrive from outside the
 * program (a --since flag, a commit id read back from a file, an API key)
 * are checked against the shape they must have before they are used.
 */

import { execFileSync, execSync } from 'child_process';

// Windows looks in the working directory before PATH when a program is named
// without a folder, so a git.cmd or git.exe sitting in a project root would
// run in place of git. This switch turns that lookup off for every child this
// process starts (cmd.exe and direct launches both honour it).
if (process.platform === 'win32' && !process.env.NoDefaultCurrentDirectoryInExePath) {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

export interface RunOptions {
  cwd?: string;
  timeout?: number;
}

/** Run git with an argument array and no shell. Returns stdout; throws when git fails, is missing or times out. */
export function gitRaw(args: string[], opt: RunOptions = {}): string {
  return execFileSync('git', args, {
    cwd: opt.cwd || undefined,
    encoding: 'utf-8',
    timeout: opt.timeout ?? 8000,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** The same, returning '' on any failure. */
export function git(args: string[], opt: RunOptions = {}): string {
  try {
    return gitRaw(args, opt);
  } catch {
    return '';
  }
}

/** A full or abbreviated git object id: hex only. */
export function isCommitId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{7,64}$/i.test(v);
}

/**
 * A value git can take as a revision: a tag, a branch, a commit id, HEAD~3,
 * main@{2 days ago}. It reaches git as one argument, so the only things to
 * refuse are a leading dash (git would read it as an option), control
 * characters and line breaks, and anything longer than 200 characters.
 */
export function isGitRev(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && !v.startsWith('-') && !/[\x00-\x1f\x7f]/.test(v);
}

/** The shape of a CogmemAi API key: cm_ followed by letters, digits, _ or -. Nothing a shell, a JSON string or a command line would interpret. */
export function isApiKeyShape(v: unknown): v is string {
  return typeof v === 'string' && /^cm_[A-Za-z0-9_-]{16,200}$/.test(v);
}

const CLI_TOKEN = /^[A-Za-z0-9_.=@:\/-]+$/;

/**
 * Run the Claude Code CLI. `claude` can be a .cmd file on Windows, which only
 * a shell can start, so the command is one line on every platform. Each
 * argument must be a plain token first (letters, digits and _ . = @ : / -):
 * an argument with anything else throws before a process is started.
 */
export function runClaude(args: string[], timeout: number): void {
  for (const a of args) {
    if (typeof a !== 'string' || !CLI_TOKEN.test(a)) throw new Error('refusing to pass an unsafe argument to the claude CLI');
  }
  execSync('claude ' + args.join(' '), { stdio: 'pipe', timeout, windowsHide: true });
}
