/**
 * CogmemAi Guard: the decision engine.
 *
 * Pure functions, no I/O. Given a shell command and the rules this project
 * remembers, decide whether the command is safe to run unattended. The hook
 * and CLI plumbing lives in guard-hooks.ts; this file is what the tests
 * exercise directly.
 *
 * Design rules, in priority order:
 *
 * 1. FAIL OPEN. Anything unparseable is allowed. A guard that stalls a
 *    session gets uninstalled, and then it protects nobody.
 * 2. STOP MEANS STOP. An "ask" verdict is inert for anyone whose settings
 *    carry a blanket `Bash` entry in permissions.allow: the command is
 *    already approved, so no prompt is raised and the warning is never seen.
 *    Destructive operations are therefore denied outright, and every denial
 *    names the deliberate path forward, usually "run it yourself".
 * 3. JUDGE STRUCTURE, NOT DATA. Quoted strings and heredoc bodies are
 *    stripped before the structural rules run, so echoing a dangerous
 *    command into a notes file is not the same as running it. A quoted
 *    single word is still an argument (`git push --force 'main'`) and a
 *    `$(...)` inside double quotes still runs, so the rules that read
 *    arguments keep those two (see argSkeleton). A `$(...)` in the lines of
 *    a heredoc whose word is not quoted runs too, and is judged by itself.
 * 4. JUDGE WHAT WILL ACTUALLY RUN. The payload of `ssh host "..."`,
 *    `bash -c "..."` and a heredoc fed to a shell executes on the far side
 *    exactly as written, so it is judged as if typed directly.
 * 5. NO NETWORK. This runs before every shell command. Remembered rules are
 *    read from a local cache that the session-start hook keeps fresh.
 *
 * Every static rule traces to an incident that actually happened. The
 * comments say which, so nobody simplifies a rule without knowing its cost.
 */

import { Script, createContext, type Context } from 'vm';

export type Decision = 'deny' | 'ask';

export interface Verdict {
  decision: Decision;
  reason: string;
  rule: string;
}

/** A rule compiled from a CogmemAi rule memory. */
export interface MemoryRule {
  id: number;
  subject: string;
  /** Regex source, matched case-insensitively against the command skeleton. */
  pattern: string;
  /** 'explicit' came from a `GUARD:` line; 'derived' from a backticked command in a NEVER sentence. */
  source: 'explicit' | 'derived';
  /** The sentence shown to the user when the rule fires. */
  message: string;
}

/** A remembered rule that could not be applied to a command, and why (3.34.1). */
export interface RuleFault {
  id: number;
  subject: string;
  pattern: string;
  /** 'invalid' does not compile, 'slow' gave no answer in time, 'budget' was not reached in time. */
  fault: 'invalid' | 'slow' | 'budget';
  detail: string;
}

/** A `GUARD:` line that is not a valid regex, so it enforces nothing (3.34.1). */
export interface DroppedPattern {
  id: number;
  subject: string;
  pattern: string;
  detail: string;
}

// Paths that are safe to delete recursively: scratch space, build output,
// dependency trees. node_modules, build, dist, .next and .cache count as
// whole path segments, with or without a trailing slash:
// `/var/www/node_modules_backup` is not a dependency tree.
const DISPOSABLE = /(\/tmp\/|\\temp\\|\/temp\/|scratchpad|(?<![\w.-])(?:node_modules|build|dist)(?![\w.-])|dist\/|(?<![\w-])\.(?:next|cache)(?![\w.-])|AppData\\Local\\Temp)/i;

// Destructive SQL verbs. Presence alone is not damning; context decides.
const SQL_DESTRUCTIVE = /\b(DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE)|TRUNCATE|UPDATE\s+\w+\s+SET)\b/i;

// A database client invocation: the statement is aimed at a real database
// rather than living in a string in some file.
const DB_CLIENT = /\b(wp\s+db\s+query|wp\s+db\s+cli|mysql\b|mariadb\b|psql\b|sqlite3\b)/i;

// Wrappers whose quoted argument is itself a command that will run somewhere.
const SSH_INVOCATION = /\bssh\s+(?:-[a-zA-Z]\s*\S*\s+)*(?:\S+@)?[\w.\-]+\s+/g;
// A shell handed its program with -c. Options may stand in front of the -c:
// short clusters (-l, -euo pipefail), long options (--login, --norc) and
// `-o name`. A `--` may end them, and the shell may be spelled bash.exe.
const SHELL_WRAPPER = String.raw`\b(?:ba|z|da|k|a)?sh(?:\.exe)?\s+(?:(?:[-+][a-zA-Z]*[oO]\s+\w+|--[\w-]+(?:=\S+)?|[-+](?![a-zA-Z]*c)[a-zA-Z]+)\s+)*-[a-zA-Z]*c[a-zA-Z]*`;
const SHELL_DASH_C = new RegExp(SHELL_WRAPPER + String.raw`\s+(?:--\s+)?`, 'g');
const HAS_SHELL_DASH_C = new RegExp(SHELL_WRAPPER);
const EVAL = /(?<![\w.\/-])eval\s+/g;
// A shell or ssh named as a command word: /bin/bash and ssh count, deploy.sh
// and ~/.ssh/config do not.
const SHELL_WORD_ON_LINE = /(?<![\w.-])(?:ssh|(?:ba|z|da|k|a)?sh)(?:\.exe)?(?![\w.-])/;

const MAX_DEPTH = 3;

// ── Reading quotes ────────────────────────────────────────────
//
// One pass from left to right, the way the shell reads a line, shared by
// everything below (3.35.1). An apostrophe inside double quotes is a letter,
// a backslash takes the next character with it, a comment ends with its line,
// a $(...) inside double quotes is a command line of its own, and a ${...}
// runs to its own closing brace, whatever quotes stand in it.

const R = String.raw;
const TICK = '`';

type PieceKind =
  | 'text' // not quoted: shell structure
  | 'comment'
  | 'single' // '...'
  | 'ansi' // $'...'
  | 'double' // "..." and $"..."
  | 'ticks' // `...` outside quotes
  | 'heredoc' // <<WORD
  | 'body'; // the lines of a heredoc, with the line that ends them

/** A stretch of a command that is read one way. */
interface Piece {
  kind: PieceKind;
  /** As written, quotes included. */
  raw: string;
  /** Where it starts. */
  at: number;
  /** What stands between the quotes, or the lines of a heredoc. */
  body: string;
  /**
   * Double quotes, backticks and the lines of a heredoc with an unquoted word:
   * the text and the substitutions inside, in order. Quotes inside a ${...}
   * are left out of the text, as the shell leaves them out of the value.
   */
  parts: Array<string | Substitution>;
  /** The lines of a heredoc whose end word is not quoted. */
  expands?: boolean;
}

interface Substitution {
  open: string; // '$(' or a backtick
  source: string;
  pieces: Piece[];
  /** A $((...)): a sum, not a command. */
  sum?: boolean;
}

interface ScanOptions {
  /**
   * Read the line as cmd and PowerShell do: a backslash is a path character,
   * so "C:\dir\" ends at its last quote. A doubled quote needs no care in any
   * of these shells, because it closes and opens again.
   */
  windows?: boolean;
  /** With `windows`: a backtick is the escape. */
  powershell?: boolean;
  /** With `powershell`: the backticks that pair up around a command, which are not escapes. */
  paired?: Set<number>;
  /** In "${x:-it's}" the apostrophe is a letter, as in sh. Bash pairs it with the next one. */
  letterInDefault?: boolean;
  /** The text is the body of a heredoc: no quotes, only expansions. */
  heredocBody?: boolean;
  /** The quote at this index is a letter. */
  stray?: number;
  /** Stop where the simple command, or the word, that starts the text ends. */
  stopAfter?: 'command' | 'word';
}

interface Scan {
  pieces: Piece[];
  /** Where a quote opens that nothing closes, or -1. It is read as a letter, so what follows it stays visible. */
  unclosed: number;
  /** Where the reading stopped. */
  end: number;
  /** The backticks that pair up around text whose own quotes are closed. */
  paired: Set<number>;
}

/** Inside double quotes or an expansion: a substitution, or (with no `s`) a quote that the shell removes. */
interface Inside {
  at: number;
  end: number;
  s?: Substitution;
}

interface Heredoc {
  operator: Piece;
  endLine: string;
  /** The word is not quoted, so the lines below are expanded. */
  expands: boolean;
}

/** Something that is open while unquoted text is read. */
interface Frame {
  /** '(' and '$(' hold commands. In '{', a ${...}, and in '((', a sum, nothing starts a comment or a heredoc. */
  kind: '(' | '$(' | '{' | '((';
  /** Where a '{' or a '((' ends. -1 for the others. */
  end: number;
  /** '$(': the heredocs outside it that still wait for their lines. */
  waiting?: Heredoc[];
}

// A heredoc operator and its word, which may be quoted in part. Not a
// here-string (<<<).
const HEREDOC_OPERATOR = /<<(-?)[ \t]*((?:\$?'[^'\n]*'|\$?"[^"\n]*"|\\(?:\r?\n|[^\r\n])|[^\s|&;()<>'"\\`])+)/y;
const QUOTE_IN_WORD = /\$?'([^'\n]*)'|\$?"([^"\n]*)"|\\(?:\r?\n|([^\r\n]))/g;
// $[1 << n] and a[1 << n]=x are sums as well.
const SUM_IN_BRACKETS = /\$\[[^\]\n]*\]|\[[^\]\n]*\]\+?=/y;
// ${x#...}, ${x%...}, ${x/...}, ${x^...} and ${x,...} take a pattern, in which an apostrophe is always a quote.
const TAKES_PATTERN = /\$\{[!#]?(?:\w+|[@*?$!-])(?:\[[^\]\n]*\])?[#%\/^,]/y;
// A case that has no esac yet: the next parenthesis ends one of its patterns.
const CASE = /\bcase\s+\S+\s+in\b(?![\s\S]*\besac\b)/;
const COMMAND_END = ';&|<>()\n';
// A substitution nested deeper than this inside double quotes is read as text.
const MAX_NESTING = 12;
// After this many quotes and substitutions that nothing closes, the line is
// broken, and looking for more of them would only cost time.
const MAX_UNCLOSED = 64;

function scan(source: string, options: ScanOptions = {}, depth = 0): Scan {
  const n = source.length;
  const escape = options.powershell ? TICK : options.windows ? '' : '\\';
  const within: ScanOptions = { windows: options.windows, letterInDefault: options.letterInDefault };
  const paired = new Set<number>();
  let unclosed = -1;
  // What was looked for and is not there, so a long line is not searched again.
  const neverClosed = new Set<number>();
  const noEndLine = new Set<string>();
  const noneFrom: Record<string, number> = { "'": n, [TICK]: n };
  // What was read already: an unquoted ${...} or $((...)) is read once to find
  // its end, and then again for what it holds.
  const known = new Map<string, { end: number; inside: Inside[] } | null>();
  const substitutions = new Map<number, { end: number; s: Substitution } | null>();

  /** True when the character at `i` has an odd number of backslashes in front of it. */
  const escaped = (i: number, from: number): boolean => {
    let k = i;
    while (k > from && source[k - 1] === '\\') k--;
    return (i - k) % 2 === 1;
  };
  /** True when the character at `i` takes the next one with it. */
  const escapes = (i: number): boolean =>
    source[i] === escape && !(options.powershell && (options.paired?.has(i) || escaped(i, 0)));
  const find = (ch: string, from: number): number => {
    if (from >= noneFrom[ch]) return -1;
    let i = source.indexOf(ch, from);
    if (ch === TICK && escape === '\\') while (i >= 0 && escaped(i, from)) i = source.indexOf(ch, i + 1);
    if (i < 0) noneFrom[ch] = from;
    return i;
  };
  const piece = (kind: PieceKind, at: number, end: number, body = '', parts: Piece['parts'] = []): Piece => ({
    kind,
    raw: source.slice(at, end),
    at,
    body,
    parts,
  });
  const ticks = (at: number, close: number, quoted: boolean, level: number): Substitution => {
    const text = source.slice(at + 1, close).replace(quoted ? /\\([\\`$"])/g : /\\([\\`$])/g, '$1');
    if (level >= MAX_NESTING) return { open: TICK, source: text, pieces: [] };
    const found = scan(text, within, level + 1);
    if (found.unclosed < 0) paired.add(at).add(close);
    return { open: TICK, source: text, pieces: found.pieces };
  };
  /** Where the apostrophe at `at` is closed, or -1. In $'...' a backslash escapes one. */
  const apostrophe = (at: number, ansi: boolean): number => {
    if (!ansi) return find("'", at + 1);
    let end = at + 1;
    while (end < n && source[end] !== "'") end += source[end] === '\\' ? 2 : 1;
    return end < n ? end : -1;
  };

  /**
   * Reads from `start` to what closes it: a double quote, the brace of a ${,
   * the two parentheses of a sum, or, for the body of a heredoc, the end.
   * Null when nothing does. `quoted` is true inside double quotes, `pairs`
   * when an apostrophe in an expansion is a quote.
   */
  const upTo = (closer: '"' | '}' | '))' | '', start: number, level: number, quoted: boolean, pairs = true): { end: number; inside: Inside[] } | null => {
    const key = closer + start;
    const before = known.get(key);
    if (before !== undefined) return before;
    if (level > MAX_NESTING || (closer !== '"' && neverClosed.size >= MAX_UNCLOSED)) return null;
    const inside: Inside[] = [];
    const keep = (end: number): { end: number; inside: Inside[] } => {
      const found = { end, inside };
      known.set(key, found);
      return found;
    };
    const expansion = closer === '}' || closer === '))';
    let parens = 0;
    let i = start;
    while (i < n) {
      const c = source[i];
      if (escapes(i)) {
        i += 2;
        continue;
      }
      if (closer === '))') {
        if (c === '(') parens++;
        else if (c === ')' && parens-- === 0) {
          const second = /\)[ \t]*\)/y;
          second.lastIndex = i;
          if (second.test(source)) return keep(second.lastIndex);
          known.set(key, null); // two subshells, as in ((a); (b))
          return null;
        }
      } else if (c === closer) {
        return keep(i + 1);
      }
      if (c === '$' && source[i + 1] === '$') {
        i += 2; // the process id
        continue;
      }
      if (expansion && c === '"') {
        const s = upTo('"', i + 1, level + 1, true);
        if (!s) break;
        inside.push({ at: i, end: i + 1 });
        for (const x of s.inside) inside.push(x);
        inside.push({ at: s.end - 1, end: s.end });
        i = s.end;
        continue;
      }
      if (expansion && c === "'" && pairs) {
        const close = apostrophe(i, source[i - 1] === '$');
        if (close < 0) break;
        i = close + 1;
        continue;
      }
      if (c === '$' && source[i + 1] === '(') {
        const s = substitution(i, level);
        if (s) {
          inside.push({ at: i, end: s.end, s: s.s });
          i = s.end;
          continue;
        }
      } else if (c === '$' && source[i + 1] === '{') {
        const s = braces(i, level + 1, quoted);
        if (s) {
          for (const x of s.inside) inside.push(x);
          i = s.end;
          continue;
        }
      } else if (c === TICK) {
        const close = find(TICK, i + 1);
        if (close >= 0) {
          inside.push({ at: i, end: close + 1, s: ticks(i, close, quoted, level) });
          i = close + 1;
          continue;
        }
      }
      i++;
    }
    if (closer === '') return keep(n);
    known.set(key, null);
    neverClosed.add(start - 1);
    return null;
  };
  /** The ${...} at `at`, or null when nothing closes it. */
  const braces = (at: number, level: number, quoted: boolean): { end: number; inside: Inside[] } | null => {
    TAKES_PATTERN.lastIndex = at;
    return upTo('}', at + 2, level, quoted, !quoted || !options.letterInDefault || TAKES_PATTERN.test(source));
  };
  /** The $(...) at `at` inside double quotes or an expansion, or null when nothing closes it. */
  const substitution = (at: number, level: number): { end: number; s: Substitution } | null => {
    const before = substitutions.get(at);
    if (before !== undefined) return before;
    if (level >= MAX_NESTING || neverClosed.size >= MAX_UNCLOSED) return null;
    const { pieces, end, closed, sum } = plain(at + 2, true, level + 1);
    if (!closed) neverClosed.add(at);
    const found = closed ? { end: end + 1, s: { open: '$(', source: source.slice(at + 2, end), pieces, sum } } : null;
    substitutions.set(at, found);
    return found;
  };
  /** The text and the substitutions between `from` and `to`. */
  const partsOf = (from: number, to: number, inside: Inside[]): Piece['parts'] => {
    const parts: Piece['parts'] = [];
    let text = '';
    for (const x of inside) {
      text += source.slice(from, x.at);
      from = x.end;
      if (!x.s) continue;
      if (text) parts.push(text);
      parts.push(x.s);
      text = '';
    }
    text += source.slice(from, to);
    if (text) parts.push(text);
    return parts;
  };

  /** Unquoted text from `start`: to the end, or, when `inside`, to the parenthesis that closes a $(. */
  const plain = (start: number, inside: boolean, level: number): { pieces: Piece[]; end: number; closed: boolean; sum: boolean } => {
    const pieces: Piece[] = [];
    const open: Frame[] = [];
    let waiting: Heredoc[] = [];
    let until = n + 1; // where the innermost '{' or '((' ends
    let wordEnd = -1; // behind a $(...) or a $((...)): its word goes on there
    let sum = false;
    let i = start;
    let from = start;
    const add = (p: Piece, end: number): void => {
      if (p.at > from) pieces.push(piece('text', from, p.at));
      pieces.push(p);
      from = i = end;
    };
    const enter = (kind: Frame['kind'], end = -1): void => {
      open.push({ kind, end, waiting: kind === '$(' ? waiting : undefined });
      if (kind === '$(') waiting = [];
      if (end >= 0) until = end;
    };
    const leave = (): Frame => {
      const frame = open.pop()!;
      if (frame.waiting) waiting = frame.waiting.concat(waiting);
      if (frame.end >= 0) until = open.reduce((u, f) => (f.end >= 0 ? f.end : u), n + 1);
      return frame;
    };
    /** True where commands stand: not straight inside a ${...} or a sum. */
    const commands = (): boolean => !open.length || open[open.length - 1].end < 0;
    /** A comment starts only where a word can start. */
    const startsWord = (at: number): boolean => {
      let k = at;
      while (k - 2 >= start && source[k - 1] === '\n' && source[k - 2] === '\\') k -= 2;
      return k === start || (k !== wordEnd && /[\s;&|()<>]/.test(source[k - 1]) && !(escape === '\\' && escaped(k - 1, start)));
    };
    /** Reads the quoted string at `i`; false when nothing closes it. */
    const quoted = (at: number): boolean => {
      if (source[at] === '"') {
        const s = upTo('"', at + 1, level, true);
        if (s) add(piece('double', i, s.end, source.slice(at + 1, s.end - 1), partsOf(at + 1, s.end - 1, s.inside)), s.end);
        return s !== null;
      }
      const end = apostrophe(at, at > i);
      if (end < 0) return false;
      add(piece(at > i ? 'ansi' : 'single', i, end + 1, source.slice(at + 1, end)), end + 1);
      return true;
    };

    while (i < n) {
      while (i >= until) {
        const end = until;
        while (leave().end !== end);
      }
      const c = source[i];
      if (escapes(i)) {
        i += 2;
        continue;
      }
      const expansion = c === '(' && i > 0 && source[i - 1] === '$';
      if (options.stopAfter && !inside && !open.length && !expansion && (COMMAND_END.includes(c) || (options.stopAfter === 'word' && /\s/.test(c)))) break;
      if (c === '(') {
        const word = expansion || (commands() && i > 0 && /[<>]/.test(source[i - 1]));
        // Behind the "$(" of a "$((" the second parenthesis stands at `start`.
        const second = inside && i === start ? i : source[i + 1] === '(' && (word || commands()) ? i + 1 : -1;
        const s = second < 0 || open.length > MAX_UNCLOSED ? null : upTo('))', second + 1, level + 1, false);
        if (s) {
          if (second === i) sum = true;
          enter('((', second === i ? s.end - 1 : s.end);
          if (word) wordEnd = s.end;
          i = second + 1;
          continue;
        }
        if (word) enter('$(');
        else if (commands()) enter('(');
      } else if (c === ')' && commands()) {
        if (open.length) {
          if (leave().kind === '$(') wordEnd = i + 1;
        } else if (inside && !CASE.test(source.slice(start, i))) {
          break;
        }
      }
      if (c === '$' && source[i + 1] === '$') {
        i += 2; // the process id, so a quote behind it is an ordinary one
        continue;
      }
      if (c === '$' && source[i + 1] === '{') {
        const s = braces(i, level + 1, false);
        if (s) {
          enter('{', s.end);
          i += 2;
          continue;
        }
      }
      if (commands() && ((c === '$' && source[i + 1] === '[') || (c === '[' && i > 0 && WORD_CHARACTER.test(source[i - 1])))) {
        SUM_IN_BRACKETS.lastIndex = i;
        if (SUM_IN_BRACKETS.test(source)) {
          enter('((', SUM_IN_BRACKETS.lastIndex);
          i++;
          continue;
        }
      }
      const at = c === '$' && (source[i + 1] === '"' || (source[i + 1] === "'" && !options.windows)) ? i + 1 : i;
      if ((source[at] === "'" || source[at] === '"') && at !== options.stray) {
        if (!neverClosed.has(at) && quoted(at)) continue;
        neverClosed.add(at);
        if (unclosed < 0 || at < unclosed) unclosed = at;
        i = at + 1;
        continue;
      }
      if (c === TICK) {
        const close = find(TICK, i + 1);
        if (close >= 0) {
          const s = ticks(i, close, false, level);
          add(piece('ticks', i, close + 1, s.source, [s]), close + 1);
          continue;
        }
      } else if (c === '#' && commands() && startsWord(i)) {
        const line = source.indexOf('\n', i);
        // On the last line of a $( a comment would swallow the closing parenthesis.
        if (line >= 0 || !inside) {
          let end = line < 0 ? n : line;
          // A PowerShell <# comment #> ends where it says.
          const block = source[i - 1] === '<' ? source.indexOf('#>', i + 1) : -1;
          if (block >= 0 && block < end) end = block + 2;
          add(piece('comment', i, end), end);
          continue;
        }
      } else if (c === '<' && source[i + 1] === '<' && commands()) {
        HEREDOC_OPERATOR.lastIndex = i;
        const m = source[i + 2] === '<' ? null : HEREDOC_OPERATOR.exec(source);
        if (!m) {
          i += 3;
          continue;
        }
        const operator = piece('heredoc', i, i + m[0].length);
        add(operator, i + m[0].length);
        const word = m[2].replace(QUOTE_IN_WORD, (_q: string, a?: string, b?: string, d?: string) => a ?? b ?? d ?? '');
        // The word is the whole line that ends the heredoc. Inside a $( the
        // line may go on to the closing parenthesis: $(cat <<EOF ... EOF)
        const rest = R`(?=\r?\n|\r?$` + (inside || open.some((f) => f.kind === '$(') ? R`|[^\n]*\)` : '') + ')';
        waiting.push({
          operator,
          endLine: '\\n' + (m[1] ? '\\t*' : '') + escapeRegex(word) + rest,
          expands: !/['"\\]/.test(m[2].replace(/\\\r?\n/g, '')),
        });
        continue;
      } else if (c === '\n' && waiting.length && commands()) {
        const heredocs = waiting;
        waiting = [];
        for (const { operator, endLine, expands } of heredocs) {
          const re = new RegExp(endLine, 'g');
          re.lastIndex = i;
          const m = noEndLine.has(endLine) ? null : re.exec(source);
          if (m) {
            const end = m.index + m[0].length;
            const body = source.slice(Math.min(i + 1, m.index), m.index);
            const live = expands && level < MAX_NESTING && /\$\(|`/.test(body);
            add({ ...piece('body', i, end, body, live ? scan(body, { ...within, heredocBody: true }, level + 1).pieces[0].parts : []), expands }, end);
          } else {
            // Nothing ends it, so the lines below are read as commands.
            noEndLine.add(endLine);
            operator.kind = 'text';
          }
        }
        if (source[i] !== '\n') continue;
      }
      i++;
    }
    while (open.length) leave();
    for (const { operator } of waiting) operator.kind = 'text';
    const end = Math.min(i, n);
    if (end > from) pieces.push(piece('text', from, end));
    return { pieces, end, closed: inside && end < n, sum };
  };

  if (options.heredocBody) {
    const inside = upTo('', 0, depth, false)?.inside ?? [];
    return { pieces: [piece('body', 0, n, source, partsOf(0, n, inside))], unclosed, end: n, paired };
  }
  const { pieces, end } = plain(0, false, depth);
  return { pieces, unclosed, end, paired };
}

/** One way to read a command. */
interface Reading {
  pieces: Piece[];
  options: ScanOptions;
}

const WORD_CHARACTER = /\w/;

/**
 * The reading in which the quote that opens at some earlier place is the
 * stray one: in  echo it's; ls; echo 'x'  the shell pairs the apostrophe with
 * the quote before x, and a person means 'x'. Taken only when every quoted
 * string behind the stray then starts and ends where a word does.
 */
function strayQuoteReading(command: string, options: ScanOptions, first: Scan): Reading | null {
  const q = command[first.unclosed];
  const openers = first.pieces.filter((p) => p.at < first.unclosed && p.raw.replace(/^\$/, '')[0] === q).slice(0, 12);
  for (const p of openers) {
    const stray = p.at + (p.raw[0] === '$' ? 1 : 0);
    const { pieces } = scan(command, { ...options, stray });
    const apart = pieces.every(
      (x) =>
        x.at < stray ||
        !(x.kind === 'single' || x.kind === 'double' || x.kind === 'ansi') ||
        !(WORD_CHARACTER.test(command[x.at - 1] ?? ' ') || WORD_CHARACTER.test(command[x.at + x.raw.length] ?? ' '))
    );
    if (apart) return { pieces, options: { ...options, stray } };
  }
  return null;
}

// A Windows path that runs up to a backslash and a quote: "C:\dir\" or C:\dir\"my file".
const WINDOWS_PATH_THEN_QUOTE = /(?:\b[A-Za-z]:|%\w+%|\$env:\w+|(?<![\\\w])\\\\[\w.-]+)\\(?:[^"'\n;|&<>]{0,300}\\)?["']/;
const APOSTROPHE_IN_EXPANSION = /\$\{[^}\n]*'/;
const MAY_BE_POWERSHELL = /pwsh|powershell|[a-z]-[A-Z]|\$env:/;
const BACKSLASH_IN_FRONT = /(?<!\\)(?:\\\\)*\\$/;

/** True when the line has the marks of PowerShell where a command stands, and a backtick that escapes a quote. */
function escapesAsPowerShell(command: string, bash: Scan): { marks: boolean; escapes: boolean } {
  if (!MAY_BE_POWERSHELL.test(command)) return { marks: false, escapes: false };
  // A quoted text that mentions pwsh is not one of the marks.
  const marks = POWERSHELL.test(bash.pieces.map((p) => (p.kind === 'text' ? p.raw : OPAQUE)).join(''));
  if (!marks) return { marks, escapes: false };
  // Bash reads a backtick as escaped, or as one of a pair around a command:
  // that one is not an escape in PowerShell either.
  for (const { index } of command.matchAll(/`["']/g)) {
    if (!bash.paired.has(index!) && !BACKSLASH_IN_FRONT.test(command.slice(Math.max(0, index! - 64), index))) return { marks, escapes: true };
  }
  return { marks, escapes: false };
}

/**
 * Every way to read a command that it is worth judging: as bash reads it, as
 * sh does where an apostrophe stands in a "${x:-default}", as cmd or
 * PowerShell would when it has the marks of one, and, when a quote is never
 * closed, with an earlier quote as the stray one. The guard is not told which
 * shell a line is for, so a line is denied when any of them is.
 */
function readings(command: string): Reading[] {
  const bash = scan(command);
  const ways: ScanOptions[] = [{}];
  if (APOSTROPHE_IN_EXPANSION.test(command)) ways.push({ letterInDefault: true });
  const { marks, escapes } = escapesAsPowerShell(command, bash);
  if (escapes || WINDOWS_PATH_THEN_QUOTE.test(command)) ways.push({ windows: true, powershell: marks, paired: bash.paired });
  const out: Reading[] = [];
  for (const options of ways) {
    const first = out.length ? scan(command, options) : bash;
    out.push({ pieces: first.pieces, options });
    const other = first.unclosed >= 0 ? strayQuoteReading(command, options, first) : null;
    if (other) out.push(other);
  }
  return out;
}

/** Stands in for a quoted string that is data: an operand is there, its contents are not judged. */
const OPAQUE = '\u0001';
const SINGLE_WORD = /^[\w@%+=:,.\/~-]+$/;
// Inside double quotes a variable is still part of the word: "$TMP/build", "${PID}".
const SINGLE_WORD_WITH_VARIABLES = /^[\w@%+=:,.\/~${}-]+$/;
const ESCAPE_OR_VARIABLE = /\\[\s\S]|\$\{?\w+\}?/g;

const DEFAULT_OF_WORDS = /\$\{\w+:?[-=+](?=[^\s{}]+\s)/g;

const joinLines = (s: string): string => s.replace(/\\\r?\n/g, ' ');
/** The contents of $'...': a backslash escape is the character it names. */
const decodeAnsi = (s: string): string =>
  s.replace(/\\([nt'"\\])/g, (_e: string, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));

/**
 * The command as one kind of rule sees it: 'structure' for stripQuoted,
 * 'arguments' for argSkeleton, 'words' for wordView. Each says what becomes
 * of a quoted piece.
 */
function render(pieces: Piece[], view: 'structure' | 'arguments' | 'words'): string {
  const substitution = (s: Substitution): string => s.open + render(s.pieces, view) + (s.open === TICK ? TICK : ')');
  const quoted = (p: Piece): string => {
    if (view === 'structure') return ' ';
    const body = p.kind === 'ansi' ? decodeAnsi(p.body) : joinLines(p.body);
    if (view === 'words' && body === '') return '';
    if ((p.kind === 'double' ? SINGLE_WORD_WITH_VARIABLES : SINGLE_WORD).test(body)) {
      return view === 'words' ? body : p.kind === 'double' ? `"${body}"` : `'${body}'`;
    }
    const live: string[] = [];
    for (const part of p.parts) {
      if (typeof part !== 'string') live.push(substitution(part));
      else if (view === 'arguments') live.push(...(part.match(ESCAPE_OR_VARIABLE) || []).filter((m) => m[0] === '$'));
    }
    if (live.length === 0) return view === 'words' ? ' ' : OPAQUE;
    // "$(pwd)"/node_modules is one word; anything longer is set apart.
    return view === 'arguments' && p.parts.length === 1 && typeof p.parts[0] !== 'string' ? live[0] : ` ${live.join(' ')} `;
  };
  let out = '';
  for (const p of pieces) {
    if (p.kind === 'text') out += view === 'structure' ? p.raw : joinLines(p.raw);
    else if (p.kind === 'ticks') out += substitution(p.parts[0] as Substitution);
    else if (p.kind === 'heredoc' || p.kind === 'body') out += ' ';
    else if (p.kind === 'comment') {
      if (view === 'arguments') continue;
      out += p.raw.replace(/'([^']*)'|"([^"]*)"/g, (_q: string, a?: string, b?: string) => {
        const body = a ?? b ?? '';
        return view === 'words' && (body === '' || SINGLE_WORD.test(body)) ? body : ' ';
      });
    } else out += quoted(p);
  }
  // A default of several words is set apart from its operator: ${X:-npm test}
  return out.replace(DEFAULT_OF_WORDS, '$& ');
}

const stripPieces = (pieces: Piece[]): string => render(pieces, 'structure');

/** Remove quoted literals and heredoc bodies so rules judge shell structure, not data. */
export function stripQuoted(command: string): string {
  return stripPieces(scan(command).pieces);
}

/** The words of a simple command as the program receives them, quotes and escapes removed. */
function commandWords(pieces: Piece[], windows: boolean): string[] {
  const words: string[] = [];
  let word: string | null = null;
  const space = (): void => {
    if (word !== null) words.push(word);
    word = null;
  };
  for (const p of pieces) {
    if (p.kind === 'single') word = (word ?? '') + p.body;
    else if (p.kind === 'ansi') word = (word ?? '') + decodeAnsi(p.body);
    else if (p.kind === 'ticks') word = (word ?? '') + p.raw;
    else if (p.kind === 'double') {
      word ??= '';
      for (const part of p.parts) {
        if (typeof part !== 'string') word += part.open + part.source + (part.open === TICK ? TICK : ')');
        else word += windows ? part : part.replace(/\\(?:\r?\n|([\\"$`]))/g, '$1');
      }
    } else if (p.kind === 'text') {
      for (const m of p.raw.matchAll(/\\(?:\r?\n|([\s\S]))|(\s+)|([^\\\s]+|\\)/g)) {
        if (m[2] !== undefined) space();
        else word = (word ?? '') + (windows ? m[0] : m[3] ?? m[1] ?? '');
      }
    } else space();
  }
  space();
  return words;
}

// "$1", $2, "$@", $*, ${3} and ${!#}: the words behind the program of a shell with -c.
const POSITIONAL = R`\$(?:[0-9@*]|\{!?[0-9@*][^}]*\}|\{!#\})`;
const VARIABLES = /\$(?:\w+|[@*]|\{[^}]*\})/g;
const ONE_VARIABLE = /^\$(?:\w+|[@*]|\{[^}]*\})$/;
// What runs the text it is given: eval, trap, source, ssh, sh -c, sh <<< and | sh.
const RUNS_TEXT = new RegExp(
  R`(?<![\w.\/-])(?:eval|trap|source|ssh)(?![\w.-])|` + SHELL_WRAPPER + R`|\b(?:ba|z|da|k|a)?sh\b[^|]*<<<|\|&?\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|k|a)?sh(?:\.exe)?(?![\w.-])`
);

/**
 * True when a program handed to a shell with -c can run the words that follow
 * it: one of them stands where a command does ("$@", exec "$1"), or is given
 * to eval or to another shell. A variable that holds such a word, or a loop
 * that goes through them, counts as the word. In  echo "$1"  it is data.
 */
function runsItsWords(program: string, windows: boolean): boolean {
  if (!/\$\{?!?[0-9@*#]|\bfor\b/.test(program)) return false;
  const view = (pieces: Piece[]): string => pieces.map(seen).join('');
  const substitution = (s: Substitution): string => s.open + view(s.pieces) + (s.open === TICK ? TICK : ')');
  const seen = (p: Piece): string => {
    if (p.kind === 'text') return joinLines(p.raw);
    if (p.kind === 'ticks') return substitution(p.parts[0] as Substitution);
    if (p.kind !== 'double') return p.kind === 'comment' ? '' : OPAQUE;
    if (ONE_VARIABLE.test(p.body)) return `"${p.body}"`;
    const live = p.parts.map((part) => (typeof part === 'string' ? (part.replace(/\\[\s\S]/g, '').match(VARIABLES) || []).join(' ') : substitution(part)));
    return `${OPAQUE} ${live.join(' ')} `;
  };
  // The parentheses of a sum do not start a command.
  const text = view(scan(program, { windows }).pieces).replace(/\(\(/g, ' 0 ');
  const names = new Set<string>();
  for (const m of text.matchAll(new RegExp(R`(?<![\w$])(\w+)=[^\s;&|]*` + POSITIONAL, 'g'))) names.add(m[1]);
  for (const m of text.matchAll(new RegExp(R`\bfor\s+(\w+)\s*(?:;|\n|do\b|in\b[^;\n]*` + POSITIONAL + ')', 'g'))) names.add(m[1]);
  const held = [...names].slice(0, 20).map((v) => R`\$(?:` + v + R`\b|\{` + v + R`\b[^}]*\})`);
  const word = `(?:${[POSITIONAL, ...held].join('|')})`;
  if (new RegExp(COMMAND_POSITION + '"?' + word).test(text)) return true;
  const any = new RegExp(word);
  return text.split(/[;\n]|&&|\|\|/).some((part) => RUNS_TEXT.test(part) && any.test(part));
}

type Wrapper = 'ssh' | 'eval' | 'shell';

// A word whose quoted part comes later: r'm -rf build'
const QUOTE_LATER = /^(?:\\.|\$\w+|\$\{[^}"'`\s]*\}|\$\(\((?:(?!\)\))[^"'`])*\)\)|[^\s\\$`;&|<>()"'])*(?=\$?["'])/;

/**
 * The commands handed over at `start`, and where the first of them ends, or
 * null when no quoted string stands there. ssh and eval join all their words
 * into one command. A shell with -c runs the first word, and the others when
 * that one does.
 */
function quotedPayload(command: string, start: number, wrapper: Wrapper, windows: boolean): { payloads: string[]; end: number } | null {
  const skipped = /(?:\\\r?\n\s*)*/y;
  skipped.lastIndex = start;
  start += skipped.exec(command)![0].length;
  const rest = command.slice(start);
  const front = QUOTE_LATER.exec(rest)?.[0];
  if (front === undefined || (front && wrapper === 'ssh')) return null;
  const open = front.length + (rest[front.length] === '$' ? 1 : 0);
  const read = (stopAfter: 'command' | 'word'): { words: string[]; end: number; unclosed: boolean } => {
    const { pieces, unclosed, end } = scan(rest, { windows, stopAfter });
    const words = commandWords(pieces, windows);
    // The file descriptor in front of a redirection is not an argument.
    if (/[<>]/.test(rest[end] ?? '') && /\s\d$/.test(rest.slice(Math.max(0, end - 2), end))) words.pop();
    return { words, end: start + end, unclosed: unclosed === open };
  };
  const first = read(wrapper === 'shell' ? 'word' : 'command');
  // Nothing closes the string, so everything that follows may be part of it.
  if (first.unclosed) return { payloads: [front + rest.slice(open + 1)], end: command.length };
  const program = first.words.join(' ');
  const payloads = [program];
  if (wrapper === 'shell' && runsItsWords(program, windows)) {
    const words = read('command').words.slice(1);
    // Together they are one command, with $0 or without it, and one with a
    // space in it can be a command by itself.
    payloads.push(words.join(' '), words.slice(1).join(' '), ...words.filter((w) => /\s/.test(w)).slice(0, 50));
  }
  return { payloads, end: first.end };
}

const HEREDOC_MARK = '\u0002';
// A heredoc behind the end of a compound command goes to everything in it.
const COMPOUND_END = /^\s*(?:[})]|(?:done|fi|esac)\b)/;
const PIPELINE_END = /;|&&|\|\||(?<![<>|&])&(?![>&])/g;
const RUNS_HEREDOC = new RegExp(SHELL_WORD_ON_LINE.source + R`|(?<![\w.\/-])eval(?![\w.-])`);

/** The pipeline that stands at `at` in a line. */
function pipelineAt(line: string, at: number): string {
  let start = 0;
  let end = line.length;
  for (const m of line.matchAll(PIPELINE_END)) {
    if (m.index! >= at) {
      end = m.index!;
      break;
    }
    start = m.index! + m[0].length;
  }
  const pipeline = line.slice(start, end);
  return COMPOUND_END.test(pipeline) ? line : pipeline;
}

/** The lines of a heredoc as the shell hands them on: an unquoted end word takes the backslash off \$, \` and \\. */
const ESCAPED_IN_HEREDOC = /\\([$`\\])|\\\r?\n/g;
function handedOn(body: string, expands: boolean): string[] {
  const text = expands ? body.replace(ESCAPED_IN_HEREDOC, '$1') : body;
  return text === body ? [body] : [body, text];
}

/**
 * The body of every heredoc that is fed to a shell. A shell, ssh or eval
 * anywhere on the opening line counts, since `cat > x.sh <<EOF && bash x.sh`
 * and `cat <<EOF | (cd /srv; bash)` run the lines as `bash <<EOF` does, and so
 * does one in the pipeline the heredoc belongs to when that began on an
 * earlier line. A heredoc inside "$(...)" belongs to the command `around` it
 * as well: bash -c "$(cat <<EOF" runs its lines.
 */
function shellHeredocs(pieces: Piece[], around = ''): string[] {
  const out: string[] = [];
  let line = '';
  let opening = ''; // the same from the last line break on, one inside quotes included
  let mark = -1; // the heredoc of this line whose lines were read last
  pieces.forEach((p, k) => {
    if (p.kind === 'text') {
      const text = joinLines(p.raw);
      const start = text.lastIndexOf('\n') + 1;
      line = start ? text.slice(start) : line + text;
      if (start) mark = -1;
      const last = p.raw.lastIndexOf('\n') + 1;
      opening = last ? p.raw.slice(last) : opening + p.raw;
    } else if (p.kind === 'heredoc') {
      line += HEREDOC_MARK;
      opening += ' ';
    } else if (p.kind === 'body') {
      mark = line.indexOf(HEREDOC_MARK, mark + 1);
      let pipeline = pipelineAt(line, mark);
      if (/\|&?\s*$/.test(pipeline)) {
        // cat <<EOF |  goes on below the lines of the heredoc.
        const next = pieces.slice(k + 1, k + 9).find((x) => x.kind !== 'body');
        if (next?.kind === 'text') pipeline += /^\s*[^\n;]*/.exec(next.raw)![0];
      }
      if ([pipeline, opening, around].some((t) => RUNS_HEREDOC.test(t))) out.push(...handedOn(p.body, p.expands === true));
    } else {
      for (const part of p.parts) if (typeof part !== 'string') out.push(...shellHeredocs(part.pieces, `${around} ${opening} ${pipelineAt(line, line.length)}`));
      line += ' ';
      opening = p.raw.includes('\n') ? ' ' : `${opening} `;
    }
  });
  return out;
}

/** The source of every $(...) inside double quotes or the lines of a heredoc, and of every backtick pair. */
function quotedSubstitutions(pieces: Piece[]): string[] {
  const out: string[] = [];
  for (const p of pieces) {
    for (const part of p.parts) {
      if (typeof part === 'string') continue;
      out.push(part.sum ? `$(${part.source})` : part.source);
    }
  }
  return out;
}

/**
 * Every command carried inside a wrapper, with a label for the denial text.
 * Only wrappers that appear in the unquoted skeleton count: an ssh inside an
 * echo string is data, not an invocation.
 */
function unwrap(command: string, skeleton: string, { pieces, options }: Reading): Array<{ label: string; payload: string }> {
  const out: Array<{ label: string; payload: string }> = [];
  const windows = options.windows === true;
  const carried = (re: RegExp, label: string, wrapper: Wrapper): void => {
    const find = new RegExp(re.source, 'g');
    let k = 0;
    for (let m = find.exec(command); m; m = find.exec(command)) {
      while (k + 1 < pieces.length && pieces[k + 1].at <= m.index) k++;
      const { kind } = pieces[k];
      if (kind !== 'text' && kind !== 'ticks' && kind !== 'comment') {
        find.lastIndex = m.index + 1; // a mention inside quotes or a heredoc body
        continue;
      }
      const found = quotedPayload(command, m.index + m[0].length, wrapper, windows);
      if (!found) continue;
      for (const payload of found.payloads) if (payload) out.push({ label, payload });
      // Everything up to there is in the payload already.
      find.lastIndex = Math.max(find.lastIndex, found.end);
    }
  };
  if (/\bssh\b/.test(skeleton)) carried(SSH_INVOCATION, 'the remote command run over ssh', 'ssh');
  if (HAS_SHELL_DASH_C.test(skeleton)) carried(SHELL_DASH_C, 'the command passed to a shell with -c', 'shell');
  // A heredoc fed to ssh or a shell is executed line by line on arrival. Each
  // heredoc is judged by its own opening line, wherever in the command that
  // line stands: `cd /srv` on line one and `ssh host <<EOF` on line two is
  // still a script fed to a shell, and `cat > deploy.sh <<EOF` only writes a
  // file.
  for (const payload of shellHeredocs(pieces)) out.push({ label: 'the script fed to a shell by heredoc', payload });
  // eval runs its argument as a command.
  if (/\beval\b/.test(skeleton)) carried(EVAL, 'the command passed to eval', 'eval');
  return out;
}

// ── Static rules: reading arguments ───────────────────────────
//
// stripQuoted answers "what is shell structure here". Five of the six static
// rules also read arguments, and an argument can be quoted. Reported
// privately 2026-12-02: `git push --force 'main'` and `pkill -f "nginx"`
// passed because the quoted word was stripped along with the data, and each
// of the five rules could be walked around with an ordinary respelling.

const BT = TICK;

/**
 * The command as the argument-reading rules see it. Quotes are read as they are
 * in stripQuoted, and then:
 *  - a quoted single word ('main', "nginx", "/var/www/x", "$TMP/x") is kept,
 *    quotes and all, so it can be read as an argument but never mistaken for
 *    a command;
 *  - a $(...), a backtick substitution or a $VAR inside a longer double-quoted
 *    string still expands when the command runs, so it is lifted out;
 *  - every other quoted string and every heredoc body is data.
 * A backslash at the end of a line continues the command, so the two lines
 * are read as one, and a trailing `# comment` is not an argument.
 */
const argSkeleton = (pieces: Piece[]): string => render(pieces, 'arguments');

const unquote = (s: string): string => s.replace(/['"]/g, '');

/**
 * The command as a remembered rule also has to see it (3.34.1). The shell
 * removes quotes before it runs anything, so `npm "publish"`, `npm 'pub'lish`
 * and `npm pub""lish` are all `npm publish`. Here:
 *  - a quoted single word is the word itself, and an empty pair of quotes is
 *    nothing;
 *  - a $(...) or a backtick substitution inside a longer double-quoted string
 *    still runs, so it is lifted out;
 *  - every other quoted string and every heredoc body is still data, so
 *    `git commit -m "do not npm publish yet"` stays silent.
 * A remembered pattern is tried against this and against the plain skeleton.
 */
const wordView = (pieces: Piece[]): string => render(pieces, 'words');

// Where a command name can stand: at the start, after ; & | ( ) { } or a
// newline, after $( or a backtick, behind a wrapper that runs its arguments,
// behind a shell keyword, or as the remote command of an unquoted ssh.
// Variable assignments, a backslash and a path prefix may come first.
const COMMAND_POSITION =
  R`(?:^|[;&|(){}\n]|\$\(|` + BT +
  R`|\b(?:sudo|doas)\b(?:\s+-[a-zA-Z]*[ugpCDRTUrth]\s+\S+|\s+--?[\w-]*(?:=\S+)?)*\s` +
  R`|\b(?:env|nohup|nice|ionice|time|timeout|exec|builtin|setsid|stdbuf|watch|xargs|command(?!\s+-\w*[vV]))\b(?:\s+-\S+|\s+\d[\w.]*|\s+\{\})*\s` +
  R`|\b(?:do|then|else|elif|if|while|until)\s` +
  R`|\bssh\b(?:\s+-[a-zA-Z0-9]+(?:\s+[^\s-]\S*)?)*\s+(?:\S+@)?[\w.-]+\s` +
  R`)[^\S\n]*(?:\w+=\S*\s+)*\\?(?:[\w.~-]*\/)*`;

// pwsh or powershell where a command stands, a Verb-Noun command, or $env:NAME.
const POWERSHELL = new RegExp(
  COMMAND_POSITION + R`(?:[\w.~:\\\/-]*[\\\/])?(?:pwsh|powershell)(?:\.exe)?(?![\w.-])|(?:^|[;|&({\n])\s*[A-Z][a-z]+-[A-Z][A-Za-z]+\b|\$env:\w`
);

// A command word that is not part of a longer word and not quoted. Rules 3
// and 6 use this instead of COMMAND_POSITION: they have always matched the
// word wherever it stands, and narrowing that would turn any unlisted wrapper
// (`flock x rm -rf ...`) into a way past them.
const WORD_START = R`(?:^|[\s;&|(){}\\\/` + BT + R`])`;

// Rule 1 ────────────────────────────────────────────────────────
// The pipeline that did the damage, matched as it always was.
const CRON_PIPELINE = /crontab\s+-\s*$|crontab\s+-\s*[;&|]|\|\s*crontab\s+-/;
const CRONTAB = COMMAND_POSITION + R`crontab(?![\w.-])`;
const CRON_OPTION = R`(?:\s+-u\s*\S+|\s+-[a-zA-Z]+\b)`;
const AFTER_WORD = R`(?=\s|$|[;&|<>)])`;
// `crontab -` with options in between: the new table is read from stdin.
const CRON_FROM_STDIN = new RegExp(CRONTAB + CRON_OPTION + R`*\s+-` + AFTER_WORD);
// No operand at all, so the new table comes from a pipe, a `<` redirect or a
// heredoc. -u, -i and -s do not choose an action, so they do not count.
const CRON_BARE = new RegExp(CRONTAB + R`(?:\s+-u\s*\S+|\s+-[is]+\b)*\s*(?=$|[;&|<>)#\n]|\d+[<>])`);
// -r removes the table and -e opens it in an editor, alone or in a cluster such as -ir.
const CRON_REMOVE_OR_EDIT = new RegExp(CRONTAB + CRON_OPTION + R`*?\s+-(?!u)[a-zA-Z]*[re][a-zA-Z]*` + AFTER_WORD);

// Rule 3 ────────────────────────────────────────────────────────
const SUBSTITUTION = R`\$\([^()]*\)|` + BT + R`[^` + BT + R`]*` + BT;
const RM_INVOCATION = new RegExp(WORD_START + R`rm(?=\s|$)((?:` + SUBSTITUTION + R`|[^;&|\n)])*)`, 'g');
const SHELL_WORD = new RegExp(R`(?:` + SUBSTITUTION + R`|\S)+`, 'g');
const REDIRECTION = /(?:^|\s)\d*(?:>>?|<)\s*\S*/g;
// A `..` path segment: wherever the path starts, it does not end there.
const TRAVERSAL = /(?:^|[\/\\{,])\.\.(?:[\/\\},]|$)/;
// A lockfile named beside node_modules is regenerated by the next install, and
// `rm -rf node_modules package-lock.json` is the usual clean reinstall.
const LOCKFILE = /(?:^|[\/\\])(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const disposable = (path: string): boolean => (DISPOSABLE.test(path) || LOCKFILE.test(path)) && !TRAVERSAL.test(path);

/** True when a recursive rm names anything that is not plainly scratch, build output or a dependency tree. */
function deletesOutsideDisposable(args: string): boolean {
  for (const m of args.matchAll(RM_INVOCATION)) {
    const words = (m[1].replace(REDIRECTION, ' ').match(SHELL_WORD) || []).map(unquote);
    const end = words.indexOf('--');
    const head = end >= 0 ? words.slice(0, end) : words;
    const flags = head.filter((w) => w.startsWith('-'));
    const operands = head.filter((w) => !w.startsWith('-')).concat(end >= 0 ? words.slice(end + 1) : []);
    if (!flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || (f.length > 2 && '--recursive'.startsWith(f)))) continue;
    if (operands.length === 0) {
      // Nothing is named here, so the paths arrive from the pipeline in front
      // (`find /tmp/x ... | xargs rm -rf`). Judge where that pipeline looks.
      const before = args.slice(0, m.index!);
      const feed = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('&'), before.lastIndexOf('\n')) + 1);
      if (!disposable(feed)) return true;
    } else if (!operands.every(disposable)) {
      return true;
    }
  }
  return false;
}

// Rule 4 ────────────────────────────────────────────────────────
// `git push`, with any global options (-c name=value, -C path, --no-pager) in between.
const GIT_PUSH = new RegExp(R`(?<!['"\w-])git(?:\.exe)?(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+['"]?push['"]?(?=\s|$)([^;&|\n]*)`, 'g');
// --force, or a short cluster that holds f. Not --force-with-lease and not --force-if-includes.
const FORCE_FLAG = /(?:^|\s)(?:--force(?=\s|$)|-[a-zA-Z]*f[a-zA-Z]*(?=\s|$))/;
const SHARED_BRANCH = R`(?:main|master|prod|production)`;
// The branch as a whole ref: `main`, `HEAD:main`, `refs/heads/main`. Not `fix-main-menu`.
const SHARED_REF = new RegExp(R`(?:^|[\s:+\/])` + SHARED_BRANCH + R`(?=\s|$|:)`);
// A leading + forces that one ref with no flag at all: `+main`, `+HEAD:main`.
const PLUS_REF = new RegExp(R`(?:^|\s)\+(?:[^\s:]*:)?(?:[\w.-]*\/)*` + SHARED_BRANCH + R`(?=\s|$)`);

function forcePushesSharedBranch(args: string): boolean {
  for (const m of args.matchAll(GIT_PUSH)) {
    const pushArgs = unquote(m[1]);
    if ((FORCE_FLAG.test(pushArgs) && SHARED_REF.test(pushArgs)) || PLUS_REF.test(pushArgs)) return true;
  }
  return false;
}

// Rule 5 ────────────────────────────────────────────────────────
const DOWNLOAD = R`\b(?:curl|wget)(?:\.exe)?(?![\w-])`;
const PATH_PREFIX = R`(?:[\w.~-]*\/)*`;
// sudo, env and the like in front of the interpreter change who runs it, not what runs.
const RUN_AS =
  R`(?:` + PATH_PREFIX + R`(?:sudo|doas)(?:\s+-[a-zA-Z]*[ugpCDRTUrth]\s+\S+|\s+--?[\w-]*(?:=\S+)?)*\s+` +
  R`|` + PATH_PREFIX + R`env(?:\s+-\S+|\s+\w+=\S*)*\s+` +
  R`|(?:command|exec|nohup|time|nice|ionice|stdbuf|timeout|busybox)(?:\s+-\S+|\s+\d[\w.]*)*\s+)*`;
const SHELL_NAME = R`(?:ba|z|da|k|a|fi)?sh(?:\.exe)?(?![\w.-])`;
const LANGUAGE_NAME = R`(?:(?:python|pypy|php|ruby|perl)[\d.]*|node(?:js)?|(?:deno|bun)(?:\s+run)?|pwsh|powershell)(?:\.exe)?(?![\w-])`;
// Flags that leave the interpreter still reading its program from stdin. -c,
// -e, -m and the like name the program on the command line instead.
const SHELL_FLAG = R`(?:--[\w-]+(?:=\S+)?|-(?![a-zA-Z]*c)[a-zA-Z]+)`;
const LANGUAGE_FLAG = R`(?:--(?!eval\b|print\b)[\w-]+(?:=\S+)?|-(?![a-zA-Z]*[cmeEprf])[a-zA-Z]+)`;
// The program comes from stdin when nothing but flags and redirections follow,
// or when the operand is `-` or the stdin device (or `-s`, for a shell).
const readsStdin = (flag: string, dashS: boolean): string =>
  R`(?:\s+` + flag + R`)*(?:\s*(?=$|[;&|)<>#\n]|\d+[<>])|\s+(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)(?=\s|$|[;&|)<>])` +
  (dashS ? R`|\s+-s\b` : '') + ')';
const INTERPRETER_ON_STDIN =
  R`(?:` + SHELL_NAME + readsStdin(SHELL_FLAG, true) + '|' + LANGUAGE_NAME + readsStdin(LANGUAGE_FLAG, false) + ')';
// A download piped, directly or through tee, grep and the like, into an
// interpreter that takes its program from stdin. `| python3 -m json.tool`,
// `| node -e "..."` and `| python3 parse.py` read the download as data.
const DOWNLOAD_PIPED = new RegExp(R`(?<!['"])` + DOWNLOAD + R`[^;&\n]*\|&?\s*` + RUN_AS + PATH_PREFIX + INTERPRETER_ON_STDIN);
// The shape this rule has always matched: a download, then the next pipe goes
// to an interpreter, whatever stands between (`curl -o x URL; cat x | bash`).
const DOWNLOAD_THEN_PIPED = new RegExp(R`(?<!['"])` + DOWNLOAD + R`[^|]*\|&?\s*` + RUN_AS + PATH_PREFIX + INTERPRETER_ON_STDIN);
// The download stands where the script would: bash <(curl ...), source
// <(curl ...), . <(curl ...), bash < <(curl ...), bash <<< "$(curl ...)".
// `diff <(curl A) <(curl B)` and `python3 parse.py <(curl ...)` run nothing
// they fetched.
const DOWNLOAD_AS_SCRIPT = new RegExp(
  R`(?:(?<![\w.'"-])(?:` + SHELL_NAME + '|' + LANGUAGE_NAME + R`|source(?![\w.-]))|(?:^|[;&|]\s*)\.)(?:\s+-\S+)*\s*` +
    R`(?:(?:<\s*)?<\(\s*|<<<\s*(?:\$\(|` + BT + R`)\s*)(?:sudo\s+)?` + DOWNLOAD
);
// The command is itself the output of a download: `sh -c "$(curl ...)"` (seen
// here as the unwrapped payload) and `eval "$(curl ...)"`.
const DOWNLOAD_AS_COMMAND = new RegExp(R`(?:^\s*|\beval\s+)(?:\$\(|` + BT + R`)\s*(?:sudo\s+)?` + DOWNLOAD);

// Rule 6 ────────────────────────────────────────────────────────
// Server-wide worker processes. Killing these by name on a shared host aborts
// every in-flight request on every site the account serves.
const WORKER = R`(?:lsphp|php-fpm|php_fpm|httpd|apache2|nginx|litespeed|lsws|mysqld|mariadbd|postgres)`;
const KILL_BY_NAME = new RegExp(WORD_START + R`(?:pkill|killall)(?=\s|$)[^|;&]*\b` + WORKER + R`\b`, 'gi');
// Commands that only read or print their arguments: `grep -rn pkill docs/nginx.md` kills nothing.
const READS_ITS_ARGUMENTS = /^(?:grep|egrep|fgrep|zgrep|rg|ag|ack|man|which|whereis|whatis|apropos|type|help|info|tldr|echo|printf|cat|less|more|head|tail|ls|wc|file|stat)$/;
const LEADING_WRAPPERS = new RegExp(
  R`^\s*(?:(?:\w+=\S*|(?:sudo|doas)(?:\s+-[a-zA-Z]*[ugpCDRTUrth]\s+\S+|\s+-\S*)*|(?:env|nohup|nice|time)(?:\s+-\S+|\s+\w+=\S*)*)\s+)*`
);

/** The command that owns the word at `index`: the first word of its simple command, wrappers and path removed. */
function owningCommand(args: string, index: number): string {
  let start = index;
  while (start > 0 && !';&|\n(){}`'.includes(args[start - 1])) start--;
  const first = /^\s*(\S+)/.exec(args.slice(start, index).replace(LEADING_WRAPPERS, ''));
  return first ? unquote(first[1]).replace(/^.*[\/\\]/, '') : '';
}

function killsWorkersByName(args: string): boolean {
  for (const m of args.matchAll(KILL_BY_NAME)) {
    const at = m.index! + m[0].search(/pkill|killall/i);
    if (!READS_ITS_ARGUMENTS.test(owningCommand(args, at))) return true;
  }
  return false;
}

// The same kill with the process id looked up by name first. The id only
// stands in for the name, so it is the same act. `kill -0` sends nothing; it
// only asks whether the process is there.
const KILL_WORD = /(?<![\w.-])kill(?![\w.-])(?!\s+-0\b)/i;
const PID_LOOKUP = /\b(?:pgrep|pidof|grep)\b/i;
const PID_COMMAND = /\b(?:pgrep|pidof)\b/i;
const WORKER_WORD = new RegExp(R`\b` + WORKER + R`\b`, 'i');
// PID=$(pgrep lsphp)   and   for p in $(pgrep lsphp)
const PID_HOLDER = new RegExp(R`\b(?:(\w+)=\s?|for\s+(\w+)\s+in\s+)(?:\$\(|` + BT + R`)([^)` + BT + R`]*)`, 'g');
// ... | while read p
const READ_LOOP = /\|\s*while\s+read\s+(?:-\w+\s+)*(\w+)/;
// ... | xargs kill
const XARGS_KILL = /\|\s*(?:sudo\s+)?xargs\b[^|]*(?<![\w.-])p?kill(?![\w.-])/i;
const SUBSTITUTION_START = new RegExp(R`\$\(|` + BT + R`|<\s*<\(`, 'g');
const VARIABLE = /\$\{?(\w+)/g;

/** Where `text` looks a worker up by name (a lookup command, then a worker name), or -1. */
function workerLookup(text: string, lookup: RegExp): number {
  const command = lookup.exec(text);
  if (!command) return -1;
  const name = WORKER_WORD.exec(text.slice(command.index));
  return name ? command.index + name.index : -1;
}

/**
 * True when a kill is aimed at pids that were looked up by worker name:
 *   kill $(pgrep lsphp)            kill `pidof nginx`       xargs kill < <(pgrep lsphp)
 *   pgrep lsphp | xargs kill       ps aux | grep lsphp | awk '{print $2}' | xargs kill -9
 *   PID=$(pgrep lsphp); kill $PID  for p in $(pgrep lsphp); do kill $p; done
 *   pgrep lsphp | while read p; do kill $p; done
 * Written as one pass over the command rather than as patterns with open
 * gaps, so a long command costs no more than its length.
 */
function killsLookedUpWorkers(args: string): boolean {
  if (!/kill/i.test(args)) return false;

  // Variables that hold worker pids, and where each one was set.
  const holders = new Map<string, number>();
  for (const m of args.matchAll(PID_HOLDER)) {
    const name = m[1] || m[2];
    if (!holders.has(name) && workerLookup(m[3], PID_COMMAND) >= 0) holders.set(name, m.index!);
  }

  // One pipeline at a time: the text between ; & and newlines.
  let offset = 0;
  for (const pipeline of args.split(/[;&\n]/)) {
    const found = workerLookup(pipeline, PID_LOOKUP);
    if (found >= 0) {
      const rest = pipeline.slice(found);
      if (XARGS_KILL.test(rest)) return true;
      const loop = READ_LOOP.exec(rest);
      if (loop && !holders.has(loop[1])) holders.set(loop[1], offset + found);
    }

    // The first kill of each stage, and what follows it up to the next pipe.
    let stageStart = offset;
    for (const stage of pipeline.split('|')) {
      const kill = KILL_WORD.exec(stage);
      if (kill) {
        const from = stageStart + kill.index;
        const operands = stage.slice(kill.index);
        for (const v of operands.matchAll(VARIABLE)) {
          const set = holders.get(v[1]);
          if (set !== undefined && set < from) return true;
        }
        let insideBackticks = false;
        for (const s of operands.matchAll(SUBSTITUTION_START)) {
          if (s[0] === BT) {
            insideBackticks = !insideBackticks;
            if (!insideBackticks) continue; // the closing one
          }
          const bodyStart = from + s.index! + s[0].length;
          const paren = args.indexOf(')', bodyStart);
          const tick = args.indexOf(BT, bodyStart);
          const bodyEnd = Math.min(paren < 0 ? args.length : paren, tick < 0 ? args.length : tick);
          if (workerLookup(args.slice(bodyStart, bodyEnd), PID_LOOKUP) >= 0) return true;
        }
      }
      stageStart += stage.length + 1;
    }
    offset += pipeline.length + 1;
  }
  return false;
}

function staticRules(command: string, skeleton: string, args: string): Verdict | null {

  // Rule 1: never clobber a crontab. A crontab was destroyed three separate
  // times by `crontab -l | ... | crontab -` pipelines, each time silently
  // killing scheduled jobs network wide and stranding paid orders. Replacing
  // it from stdin without the dash, `crontab -r` and `crontab -e` end the
  // same way. `crontab -l` and `crontab FILE` (installing a file that was
  // written first and can be read) are the safe procedure and stay allowed.
  if (CRON_PIPELINE.test(skeleton) || CRON_FROM_STDIN.test(args) || CRON_BARE.test(args) || CRON_REMOVE_OR_EDIT.test(args)) {
    return {
      decision: 'deny',
      rule: 'crontab-pipeline',
      reason:
        'Blocked: this replaces, removes or opens an entire crontab in one step, with no file to ' +
        'read first. Rewriting a crontab from a pipeline has silently destroyed scheduled jobs ' +
        'before. Back it up with crontab -l, edit a file and install that file with crontab FILE, ' +
        'or run it yourself if you truly intend to replace the whole crontab.',
    };
  }

  // Rule 2: destructive SQL against a live database. A scoped DELETE that
  // looked careful still destroyed real voter records that could not be
  // recovered. A WHERE clause is not proof of safety.
  const sql = SQL_DESTRUCTIVE.exec(command);
  if (sql && DB_CLIENT.test(skeleton)) {
    const verb = sql[1].toUpperCase().replace(/\s+/g, ' ');
    const scoped = /\bWHERE\b/i.test(command);
    const detail = scoped
      ? 'It is scoped with WHERE, which is not by itself proof it is safe: a scoped DELETE has destroyed real production rows before.'
      : 'It has no WHERE clause, so it applies to every row in the table.';
    return {
      decision: 'deny',
      rule: 'destructive-sql',
      reason:
        `Blocked: ${verb} against a live database. ${detail} Run the equivalent SELECT first to ` +
        'see exactly what it matches. If the change is correct and intended, run it yourself so the ' +
        'decision has a human behind it.',
    };
  }

  // Rule 3: recursive delete outside disposable paths. Every rm in the
  // command is read and every path it names has to be disposable: the first
  // operand being /tmp/x says nothing about the second, and /tmp/../etc is
  // not under /tmp.
  if (deletesOutsideDisposable(args)) {
    return {
      decision: 'deny',
      rule: 'recursive-delete',
      reason:
        'Blocked: recursive delete outside temp, build, or dependency directories, so anything ' +
        'removed may not be recoverable. Every path named has to sit inside one of those, with ' +
        'no ".." in it. Delete the specific paths you mean, or run it yourself if you intend to ' +
        'remove the whole tree.',
    };
  }

  // Rule 4: force-push to a shared branch, however git and the branch are
  // spelled: global options before `push`, a quoted branch, `+main`.
  if (forcePushesSharedBranch(args)) {
    return {
      decision: 'deny',
      rule: 'force-push',
      reason:
        'Blocked: force-push to a shared branch can overwrite commits that exist only on the ' +
        'remote. Use --force-with-lease, which refuses when the remote moved, or run the push yourself.',
    };
  }

  // Rule 5: handing the internet to an interpreter, by a pipe, by process
  // substitution, or as the command itself.
  if (DOWNLOAD_PIPED.test(args) || DOWNLOAD_THEN_PIPED.test(args) || DOWNLOAD_AS_SCRIPT.test(args) || DOWNLOAD_AS_COMMAND.test(args)) {
    return {
      decision: 'deny',
      rule: 'curl-pipe-shell',
      reason:
        'Blocked: this hands a download straight to an interpreter, so the contents are ' +
        'executed without ever being read. Download it, read it, then run it.',
    };
  }

  // Rule 6: killing shared server workers by name. An opcache "flush" via
  // `pkill lsphp` on a shared LSAPI pool aborted every in-flight request on
  // every site the account serves, twice in one afternoon; shutdown handlers
  // never ran, a build lock stayed wedged, and the killed API calls were
  // still billed. Looking the process ids up by name and killing those is
  // the same act.
  if (killsWorkersByName(args) || killsLookedUpWorkers(args)) {
    return {
      decision: 'deny',
      rule: 'kill-shared-workers',
      reason:
        'Blocked: this kills shared server workers by name. On a shared host that aborts every ' +
        'in-flight request on every site, shutdown handlers never run, and any lock or paid API ' +
        'call in progress is lost. To flush opcache, hit the site\'s opcache-bust script or wait 60 ' +
        'to 120 seconds for it to revalidate. If a process really must die, run the kill yourself.',
    };
  }

  return null;
}

// A `GUARD:` pattern is the author's own regex, and JavaScript gives a regex
// no deadline: one that backtracks without end would hold the hook until it
// is killed, and a killed hook lets the command through unjudged and
// unlogged. So remembered patterns run inside a vm call that can be
// interrupted (3.34.1): all of them together first, and one at a time only
// when that pass runs out of time, to find the slow one. A slow pattern is
// set aside for the rest of the command and named in `faults`; every other
// rule still judges. Failing open on one rule is the first design rule
// applied to that rule alone.
const RULES_BUDGET_MS = 250; // every remembered pattern against one command, together
const ONE_RULE_BUDGET_MS = 100; // one pattern, when the pass above ran out of time
const ALL_RULES_BUDGET_MS = 1500; // everything, wrapped payloads included
const FIRST_MATCH = new Script(
  '(() => { for (let i = 0; i < res.length; i++) for (const t of texts) if (res[i].test(t)) return i; return -1; })()'
);
let sandbox: Context | null = null;

/** The index of the first pattern that matches any of `texts`, or -1. Throws when `ms` runs out. */
function firstMatch(res: RegExp[], texts: string[], ms: number): number {
  sandbox ??= createContext(Object.create(null));
  sandbox.res = res;
  sandbox.texts = texts;
  return FIRST_MATCH.runInContext(sandbox, { timeout: ms }) as number;
}

/** What one call to decide() carries through its wrapped payloads. */
interface RuleRun {
  deadline: number;
  /** Patterns already found invalid or slow for this command. */
  skip: Set<string>;
  faults: RuleFault[];
  /** What was judged already at the same depth and has nothing to stop. */
  clean: Set<string>;
}

function memoryRules(views: string[], rules: MemoryRule[], run: RuleRun): Verdict | null {
  const live: MemoryRule[] = [];
  const res: RegExp[] = [];
  for (const r of rules) {
    if (run.skip.has(r.pattern)) continue;
    try {
      res.push(new RegExp(r.pattern, 'i'));
      live.push(r);
    } catch (err) {
      run.skip.add(r.pattern);
      run.faults.push({ id: r.id, subject: r.subject, pattern: r.pattern, fault: 'invalid', detail: err instanceof Error ? err.message : String(err) });
    }
  }
  if (live.length === 0) return null;

  let hit = -1;
  try {
    hit = firstMatch(res, views, RULES_BUDGET_MS);
  } catch {
    for (let i = 0; i < live.length && hit < 0; i++) {
      if (Date.now() > run.deadline) {
        run.faults.push({ id: 0, subject: '', pattern: '', fault: 'budget', detail: `${live.length - i} remembered rule(s) not checked for this command` });
        break;
      }
      try {
        if (firstMatch([res[i]], views, ONE_RULE_BUDGET_MS) === 0) hit = i;
      } catch {
        run.skip.add(live[i].pattern);
        run.faults.push({ id: live[i].id, subject: live[i].subject, pattern: live[i].pattern, fault: 'slow', detail: `no answer in ${ONE_RULE_BUDGET_MS} ms, skipped` });
      }
    }
  }
  if (hit < 0) return null;

  const r = live[hit];
  const label = r.subject ? ` (${r.subject})` : '';
  return {
    decision: 'deny',
    rule: `memory:${r.id}`,
    reason:
      `Blocked by a rule this project remembers${label}: ${r.message} ` +
      'If this is intended, run it yourself, or remove the rule with delete_rule.',
  };
}

function judge(command: string, rules: MemoryRule[], depth: number, run: RuleRun, nested = 0): Verdict | null {
  const same = `${depth} ${nested} ${command}`;
  if (run.clean.has(same)) return null;
  const seen = new Set<string>();
  for (const reading of readings(command)) {
    const { pieces } = reading;
    const skeleton = stripPieces(pieces);
    const args = argSkeleton(pieces);
    // A second reading that comes to the same thing is judged once.
    const key = skeleton + '\0' + args;
    if (seen.has(key)) continue;
    seen.add(key);

    const v = staticRules(command, skeleton, args) || (rules.length ? memoryRules([skeleton, wordView(pieces)], rules, run) : null);
    if (v) return v;
    if (depth >= MAX_DEPTH) continue;

    for (const { label, payload } of unwrap(command, skeleton, reading)) {
      const inner = judge(payload, rules, depth + 1, run);
      if (inner) return { ...inner, reason: `Inside ${label}: ${inner.reason}` };
    }
    // "$(...)" runs too, whatever becomes of its output.
    if (nested >= MAX_NESTING) continue;
    for (const source of quotedSubstitutions(pieces)) {
      const inner = judge(source, rules, depth, run, nested + 1);
      if (inner) return { ...inner, reason: `Inside a command substitution: ${inner.reason}` };
    }
  }
  run.clean.add(same);
  return null;
}

/**
 * Decide whether a command may run unattended. Returns null to stay silent
 * and allow. `rules` are the remembered rules for this project, already
 * compiled by compileMemoryRules and cached locally. A remembered rule that
 * could not be applied (its pattern does not compile, or gave no answer in
 * time) is appended to `faults` so the caller can log it.
 */
export function decide(command: string, rules: MemoryRule[] = [], depth = 0, faults: RuleFault[] = []): Verdict | null {
  return judge(command, rules, depth, { deadline: Date.now() + ALL_RULES_BUDGET_MS, skip: new Set(), faults, clean: new Set() });
}

// ── Rules from memory ─────────────────────────────────────────

const PROHIBITION = /\b(NEVER|DO NOT|DON'T|MUST NOT|FORBIDDEN|HARD RULE|NOT ALLOWED)\b/i;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A literal command snippet as a whitespace-tolerant, word-bounded regex source. */
function snippetToPattern(snippet: string): string {
  const body = snippet
    .trim()
    .split(/\s+/)
    .map(escapeRegex)
    .join('\\s+');
  return `(?<![\\w-])${body}(?![\\w-])`;
}

function firstSentence(text: string): string {
  const flat = text.replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim();
  const m = /^(.{20,230}?[.!?])(\s|$)/.exec(flat);
  const s = m ? m[1] : flat.slice(0, 230);
  return s.length < flat.length && !m ? s.replace(/\s\S*$/, '') + '...' : s;
}

/**
 * Turn rule memories into enforceable patterns.
 *
 * Two sources, in order of trust:
 *
 *  explicit  A line in the memory that reads `GUARD: <regex>`. The author
 *            chose the pattern, so it is used as written (case-insensitive).
 *  derived   A backticked command that follows NEVER, DO NOT, MUST NOT or
 *            similar in the same sentence. `NEVER RUN \`pkill -u www
 *            lsphp\`` becomes a rule with no one editing code. Snippets are
 *            only used when they are shaped like a command: a lowercase
 *            command name plus at least one argument, no `...`, no
 *            placeholders, no code punctuation. `GUARD: off` in a memory
 *            switches derivation off for it.
 *
 * Only memories whose memory_type is 'rule' are considered; ordinary
 * memories describe history and are not instructions.
 *
 * A `GUARD:` line that is not a valid regex enforces nothing. It is appended
 * to `dropped` so the caller can say which rule it belongs to.
 */
export function compileMemoryRules(memories: Array<Record<string, unknown>>, dropped: DroppedPattern[] = []): MemoryRule[] {
  const out: MemoryRule[] = [];
  const seen = new Set<string>();
  for (const m of memories) {
    if (!m || m.memory_type !== 'rule') continue;
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content) continue;
    const id = Number(m.id) || 0;
    const subject = typeof m.subject === 'string' ? m.subject : '';
    const message = firstSentence(content);

    // Explicit patterns. `GUARD: off` (or none) opts a memory out of
    // derivation entirely, for rules that describe a command without
    // meaning to ban it. Any explicit line also switches derivation off for
    // that memory: the author has said exactly what they want enforced.
    let explicitLines = 0;
    let optedOut = false;
    for (const line of content.split('\n')) {
      const g = /^\s*GUARD:\s*(.+?)\s*$/i.exec(line);
      if (!g) continue;
      const pattern = g[1];
      if (/^(off|none|disable|disabled)$/i.test(pattern)) {
        optedOut = true;
        continue;
      }
      try {
        new RegExp(pattern, 'i');
      } catch (err) {
        dropped.push({ id, subject, pattern, detail: err instanceof Error ? err.message : String(err) });
        continue;
      }
      explicitLines++;
      const key = `e:${pattern}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id, subject, pattern, source: 'explicit', message });
    }
    if (optedOut || explicitLines > 0) continue;

    // Derived patterns. The snippet must follow the prohibition inside the
    // same sentence ("NEVER RUN `x`", not "`x` is what we did, never again"),
    // and must be shaped like a command invocation: a lowercase command
    // name followed by at least one argument. Real rule memories carry
    // backticked identifiers, CSS and code fragments too, and a bare
    // `include_global` would have blocked every URL carrying that parameter.
    for (const sentence of content.split(/(?<=[.!?])\s+|\n+/)) {
      const p = PROHIBITION.exec(sentence);
      if (!p) continue;
      const after = sentence.slice(p.index + p[0].length);
      for (const bt of after.matchAll(/`([^`\n]{4,120})`/g)) {
        const snippet = bt[1].trim();
        if (snippet.includes('...') || /[<>{}()=;$]/.test(snippet)) continue;
        const tokens = snippet.split(/\s+/);
        if (tokens.length < 2) continue;
        if (!/^[a-z][a-z0-9_.\-]*$/.test(tokens[0])) continue;
        const pattern = snippetToPattern(snippet);
        const key = `d:${pattern}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id, subject, pattern, source: 'derived', message });
      }
    }
  }
  // Explicit patterns first: the author chose them.
  out.sort((a, b) => (a.source === b.source ? 0 : a.source === 'explicit' ? -1 : 1));
  return out;
}

// ── Log hygiene ───────────────────────────────────────────────

// The pattern and redact() now live in scrub.ts with the other secret shapes; same behaviour.
export { redact } from './scrub.js';


// ── Intent ────────────────────────────────────────────────────
//
// The intent document is the owner's plain-English source of truth for a
// project. Two things here are pure so they can be tested: pulling the
// enforceable sentences out of it, and turning the server's judgment into
// the few lines a person will actually read at the end of a turn.

export interface IntentViolation {
  intent: string;
  change: string;
}

export interface IntentCheckResult {
  judged: boolean;
  reason?: string;
  summary?: string;
  covered?: string[];
  uncovered?: string[];
  violations?: IntentViolation[];
  coverage?: number | null;
  proposed_update?: string;
}

/**
 * The section of an intent document whose sentences the guard may enforce.
 * A heading that reads like Invariants, Rules, Must, Never, Always,
 * Non-negotiables or Constraints opens it; the next heading closes it.
 * Everything else in the document is context for the judged review, not a
 * source of patterns.
 */
export function extractInvariants(markdown: string): string {
  const out: string[] = [];
  let inside = false;
  for (const line of String(markdown || '').split('\n')) {
    const h = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      inside = /\b(invariants?|rules?|must|never|always|non-negotiables?|constraints?)\b/i.test(h[1]);
      continue;
    }
    if (inside) out.push(line);
  }
  return out.join('\n').trim();
}

/** The intent document in the shape compileMemoryRules reads, or null when it has no invariants. */
export function intentAsRuleMemory(intent: { id?: number | string; content: string }): Record<string, unknown> | null {
  const invariants = extractInvariants(intent.content);
  if (!invariants) return null;
  return { id: Number(intent.id) || 0, memory_type: 'rule', subject: 'intent', content: invariants };
}

/** Shorten for one line, ending on a sentence when one falls in the second half of the budget. */
function trimTo(s: string, n: number): string {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const head = t.slice(0, n - 3);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  if (end >= Math.floor(n / 2)) return head.slice(0, end + 1);
  return head.trimEnd() + '...';
}

/**
 * The lines a person reads at the end of a turn. A change the intent already
 * covers earns silence, like every other clean review. The summary appears
 * only when there is a conflict or a gap to act on, or on every judged turn
 * when `verbose` asks for it.
 */
export function formatIntentNotes(r: IntentCheckResult | null | undefined, verbose = false): string[] {
  if (!r || !r.judged) return [];
  const violations = (Array.isArray(r.violations) ? r.violations : []).filter((v) => v && (v.intent || v.change));
  const uncovered = (Array.isArray(r.uncovered) ? r.uncovered : []).filter((u) => typeof u === 'string' && u.trim());
  const notes: string[] = [];
  if (violations.length === 0 && uncovered.length === 0) {
    if (verbose && r.summary) notes.push(`Intent check: ${trimTo(r.summary, 300)} Your intent covers it.`);
    return notes;
  }
  if (r.summary) notes.push(`Intent check: ${trimTo(r.summary, 300)}`);
  for (const v of violations.slice(0, 2)) {
    notes.push(
      v.intent
        ? `Conflicts with your intent ("${trimTo(v.intent, 140)}"): ${trimTo(v.change, 200)}`
        : `Conflicts with your intent: ${trimTo(v.change, 200)}`
    );
  }
  if (uncovered.length) {
    notes.push(
      `Not in your intent yet: ${uncovered.slice(0, 3).map((u) => trimTo(u, 120)).join('; ')}. ` +
        'Say "add that to the intent" to record it, or ask for it to be reverted.'
    );
  }
  return notes;
}


// ── Intent scoreboard ─────────────────────────────────────────
//
// The log answers the only question that decides whether the review
// survives: when it speaks, is it right? Availability, latency and noise
// come free from the entries; precision needs a person to grade a note.

export interface IntentLogEntry {
  ts: string;
  type?: string; // undefined = a check; 'grade' = a grade; 'intent_set' = the document was written
  project?: string;
  judged?: boolean;
  reason?: string | null;
  violations?: number;
  uncovered?: number;
  coverage?: number | null;
  shown?: number;
  ms?: number;
  notes?: string[];
  grade?: 'right' | 'wrong';
  for?: string; // ts of the check a grade refers to
  note?: string;
  changed_by?: string;
}

export interface IntentStats {
  attempted: number;
  judged: number;
  availability: number | null;
  failures: Record<string, number>;
  spoke: number;
  spokeRate: number | null;
  p50: number | null;
  p95: number | null;
  graded: number;
  right: number;
  wrong: number;
  precision: number | null;
  ungraded: number;
  intentSets: number;
  loopClosed: number;
  coverage: Record<string, { first: number; last: number }>;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export function summarizeIntentLog(entries: IntentLogEntry[]): IntentStats {
  const checks = entries.filter((e) => e && !e.type && typeof e.judged === 'boolean');
  const grades = entries.filter((e) => e && e.type === 'grade' && (e.grade === 'right' || e.grade === 'wrong'));
  const sets = entries.filter((e) => e && e.type === 'intent_set');
  const judged = checks.filter((e) => e.judged);
  const failures: Record<string, number> = {};
  for (const e of checks) {
    if (!e.judged) failures[e.reason || 'unknown'] = (failures[e.reason || 'unknown'] || 0) + 1;
  }
  const spoke = checks.filter((e) => (e.shown || 0) > 0);
  const times = judged.map((e) => Number(e.ms) || 0).filter((n) => n > 0).sort((a, b) => a - b);
  const gradedFor = new Map<string, 'right' | 'wrong'>();
  for (const g of grades) if (g.for) gradedFor.set(g.for, g.grade as 'right' | 'wrong'); // last grade wins
  let right = 0;
  let wrong = 0;
  for (const v of gradedFor.values()) v === 'right' ? right++ : wrong++;
  const ungraded = spoke.filter((e) => !gradedFor.has(e.ts)).length;
  // The loop closes when a gap note is followed, within an hour and in the
  // same project, by the intent document being rewritten.
  let loopClosed = 0;
  for (const e of spoke) {
    if ((e.uncovered || 0) === 0) continue;
    const t = Date.parse(e.ts);
    if (sets.some((s) => s.project === e.project && Date.parse(s.ts) >= t && Date.parse(s.ts) - t <= 3600_000)) loopClosed++;
  }
  const coverage: Record<string, { first: number; last: number }> = {};
  for (const e of judged) {
    if (typeof e.coverage !== 'number' || !e.project) continue;
    if (!coverage[e.project]) coverage[e.project] = { first: e.coverage, last: e.coverage };
    else coverage[e.project].last = e.coverage;
  }
  return {
    attempted: checks.length,
    judged: judged.length,
    availability: checks.length ? judged.length / checks.length : null,
    failures,
    spoke: spoke.length,
    spokeRate: judged.length ? spoke.length / judged.length : null,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    graded: right + wrong,
    right,
    wrong,
    precision: right + wrong ? right / (right + wrong) : null,
    ungraded,
    intentSets: sets.length,
    loopClosed,
    coverage,
  };
}

const pct = (n: number | null): string => (n === null ? 'n/a' : `${Math.round(n * 100)}%`);

export function formatIntentStatus(s: IntentStats): string[] {
  const lines: string[] = [];
  if (s.attempted === 0) {
    lines.push('No intent checks logged yet. They start once a project has an intent document and a turn changes files in a git repository.');
    return lines;
  }
  const fails = Object.entries(s.failures)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  lines.push(`Checks: ${s.attempted} attempted, ${s.judged} judged, availability ${pct(s.availability)}${fails ? ` (failures: ${fails})` : ''}.`);
  lines.push(`Latency: median ${s.p50 === null ? 'n/a' : `${(s.p50 / 1000).toFixed(1)}s`}, p95 ${s.p95 === null ? 'n/a' : `${(s.p95 / 1000).toFixed(1)}s`}, budget 12s.`);
  lines.push(`Spoke on ${s.spoke} of ${s.judged} judged turns (${pct(s.spokeRate)}); silence is the correct output for a covered change.`);
  if (s.graded === 0) {
    lines.push(`Precision: not measured yet. ${s.ungraded} note(s) waiting for a grade: cogmemai-mcp guard intent-grade right|wrong`);
  } else {
    lines.push(`Precision: ${s.right} right, ${s.wrong} wrong of ${s.graded} graded (${pct(s.precision)}), target 90%. ${s.ungraded} note(s) still ungraded.`);
  }
  lines.push(`Loop closed: ${s.loopClosed} gap note(s) followed by an intent update within an hour; ${s.intentSets} intent update(s) in all.`);
  const cov = Object.entries(s.coverage);
  if (cov.length) {
    // The judge only sees one diff at a time, so this is its estimate for the
    // last change it read, not a score for the whole project.
    lines.push("Judge's coverage estimate on the last diff: " + cov.map(([p, c]) => `${p} ${c.last}%`).join('; ') + ' (per diff, not a project score).');
  }
  return lines;
}

/** The nth most recent check that showed a note (1 = latest), or null. */
export function pickNoteForGrade(entries: IntentLogEntry[], index = 1): IntentLogEntry | null {
  const spoke = entries.filter((e) => e && !e.type && (e.shown || 0) > 0);
  const i = spoke.length - index;
  return i >= 0 && i < spoke.length ? spoke[i] : null;
}
