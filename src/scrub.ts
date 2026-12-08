/**
 * CogmemAi shared secret scrubber.
 *
 * One place that knows what a credential looks like.
 *
 * What goes through scrub() before it leaves this machine (3.34.1):
 *   - everything the hooks send to the CogmemAi server, and every line they
 *     write to the session events log;
 *   - the text of the guard_check and review_work tools, the draft sent by
 *     voice check and the notes sent by migrate gate;
 *   - the session text passed along by the save_session_summary and
 *     extract_memories tools.
 * There, a key pasted into a prompt, typed into a shell command, written
 * into a file or sitting in a diff is sent as "[redacted:kind]" and nothing
 * else.
 * (Reported privately 2026-12-02: the hooks sent that text as it was.)
 *
 * What does not: a memory saved on purpose is stored exactly as written.
 * save_memory, save_rule, update_memory, import_memories, ingest_document,
 * corrections and reminders are not scrubbed.
 *
 * What it promises:
 *   - Where the secret is the value of an assignment, the key name stays and
 *     only the value is replaced, so the reader still sees what was set.
 *   - Linear time. Every pattern either starts at a literal and gives up
 *     after a bounded number of characters, or consumes what it scans. The
 *     input is cut into segments of at most MAX_SEGMENT characters before
 *     any pattern runs, and the patterns with a nested quantifier (the
 *     key-name tail, the dotted-name test) only ever see a short string.
 *   - Ordinary prose, file paths, git hashes, UUIDs and commit ids are left
 *     byte for byte as they were.
 *   - scrub(scrub(x)) === scrub(x).
 *
 * What it cannot promise: a secret written as plain prose ("the password is
 * tulip") has no shape to match.
 *
 * No imports, no file access, no network: safe to load from any hook.
 */

// ── Patterns kept for the callers that already used them ──────
// Moved here unchanged from guard-review.ts (SECRET_PATTERNS) and guard.ts
// (REDACT, redact), which import and re-export them, so their own output is
// what it was.

/** Anything that looks like a live credential landing in tracked source. */
export const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_\-]{20,}/, 'an Anthropic API key'],
  [/\bSG\.[A-Za-z0-9_\-]{20,}/, 'a SendGrid API key'],
  [/\bghp_[A-Za-z0-9]{30,}/, 'a GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\bcm_[a-f0-9]{32,}/, 'a CogmemAi API key'],
  [/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/, 'a private key'],
  [/\b0x[a-fA-F0-9]{64}\b/, 'what looks like a raw private key'],
];

export const REDACT = /((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*)\S+|(Bearer\s+)\S+|\b(cm_|sk-|ghp_|npm_)[A-Za-z0-9_\-]{6,}|(-p)(?=\S)\S+/gi;

/** Strip credentials from a command before it is written to the verdict log. */
export function redact(command: string): string {
  return command.replace(REDACT, (_m, a, b, c, d) => (a || b || c || d || '') + '[redacted]');
}

/**
 * The marker kinds scrub() leaves behind for the seven shapes SECRET_PATTERNS
 * names, with the same wording. The events log is scrubbed before it reaches
 * the disk, so the end-of-turn review reads the marker where it used to read
 * the key and can still say what was pasted.
 */
export const MARKER_LABELS: Record<string, string> = {
  'anthropic-key': 'an Anthropic API key',
  'sendgrid-key': 'a SendGrid API key',
  'github-token': 'a GitHub token',
  'aws-access-key-id': 'an AWS access key id',
  'cogmemai-key': 'a CogmemAi API key',
  'private-key': 'a private key',
  'hex-key': 'what looks like a raw private key',
};

/** The kind named by the first marker in a line, or '' when it has none. */
export function markerKind(line: string): string {
  const i = line.indexOf('[redacted:');
  if (i < 0) return '';
  const j = line.indexOf(']', i);
  if (j < 0 || j - i > 40) return '';
  return line.slice(i + 10, j);
}

// ── The scrubber ──────────────────────────────────────────────

const MAX_SEGMENT = 32768;

const mark = (kind: string): string => `[redacted:${kind}]`;
const IS_MARKER = /^\[redacted(?::[a-z0-9-]+)?\]/;

/** True for a value that points at a secret instead of being one. */
function isReference(v: string): boolean {
  if (!v) return true;
  if (IS_MARKER.test(v)) return true;
  if (v[0] === '$' || v[0] === '<') return true;
  if (v.startsWith('{{') || v.startsWith('#{')) return true;
  if (v.includes('${') || v.includes('$(') || v.includes('{{')) return true;
  if (v.length <= 64 && /^\{[\w.\[\]'"\s]*\}$/.test(v)) return true; // {token}, {0}
  if (/^%(?:\(\w{1,40}\))?[sd]$/.test(v)) return true; // %s, %(token)s
  if (/^%[A-Za-z_]\w{0,60}%$/.test(v)) return true; // %TOKEN%
  if (/^(?:\*{3,}|x{4,}|\.{3,})$/i.test(v)) return true;
  if (v.length <= 64 && PLACEHOLDER.test(v)) return true; // your_api_key_here, cm_YOUR_KEY
  return false;
}

// What documentation writes where a secret would go.
const PLACEHOLDER = /^(?:(?:[a-z]{1,4}[_\-])?your[_\- ][a-z_\- ]*|[a-z_\- ]*[_\- ]here|changeme|placeholder|example)$/i;

const LITERALS = new Set([
  'true', 'false', 'null', 'nil', 'none', 'undefined', 'yes', 'no', 'on', 'off', 'required', 'optional',
  'string', 'str', 'number', 'int', 'integer', 'float', 'bool', 'boolean', 'any', 'unknown', 'object', 'array',
  'bytes', 'buffer', 'void', 'never', 'text', 'new', 'await', 'async', 'function', 'this', 'self',
  'redacted', 'hidden', 'masked', 'enabled', 'disabled', 'uint8array', 'arraybuffer', 'varchar',
  'n/a', 'tbd', 'todo', 'unset', 'empty', 'base64', 'base32', 'sha1', 'sha256', 'sha512', 'md5', 'utf8', 'utf-8',
  'bcrypt', 'argon2', 'hs256', 'rs256', 'es256', 'oauth2', 'jwt',
]);

const SECRET_WORD = /token|secret|pass|pwd|key|auth|cred/i;

/** A name that refers to a secret (userToken, key2, config.db.password), not a literal one. */
function isNameReference(v: string): boolean {
  if (v.length > 120) return false;
  if (/^[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$0-9]*)+$/.test(v)) return true; // a.b.c
  return /^[A-Za-z_$]+\d{0,2}$/.test(v) && SECRET_WORD.test(v);
}

/** Long enough and mixed enough to be a credential, not a word. */
function tokenLike(s: string): boolean {
  if (s.length < 8) return false;
  if (s.length >= 24) return true;
  if (/\d/.test(s)) return true;
  return /[a-z]/.test(s) && /[A-Z]/.test(s.slice(1));
}

/** A value that reads as a password even in the middle of a sentence: letters plus a digit or a symbol. */
function strongValue(v: string): boolean {
  const bare = v.replace(/[.,:;!?]+$/, '');
  return bare.length >= 6 && /[A-Za-z]/.test(bare) && (/\d/.test(bare) || /[!@#$%^&*+=~|]/.test(bare));
}

/** At least one run of 16 letters and digits holding both: what a generated key has and a hyphenated name does not. */
function looksGenerated(s: string): boolean {
  for (const part of s.split(/[_\-]/)) {
    if (part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part)) return true;
  }
  return false;
}

// Tokens recognisable by their own shape. One pass, each alternative anchored
// at a literal. An alternative that scans a long run also consumes it, so no
// character is looked at twice.
const TOKEN_KINDS = [
  'anthropic-key', 'sk-key', 'sendgrid-key', 'github-token', 'npm-token', 'slack-token',
  'stripe-key', 'google-api-key', 'aws-access-key-id', 'cogmemai-key', 'jwt', 'hex-key',
  'gitlab-token', 'huggingface-token',
];
const TOKEN_RE = new RegExp(
  [
    '(sk-ant-[A-Za-z0-9_\\-]{20,})',
    '\\b(sk-[A-Za-z0-9_\\-]{20,})',
    '\\b(SG\\.[A-Za-z0-9_\\-]{16,}\\.[A-Za-z0-9_\\-]{16,})',
    '\\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})',
    '\\b(npm_[A-Za-z0-9]{30,})',
    '\\b(xox[abeprs]-[A-Za-z0-9\\-]{10,}|xapp-[A-Za-z0-9\\-]{10,})',
    '\\b((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,})',
    '\\b(AIza[A-Za-z0-9_\\-]{35})',
    '\\b((?:AKIA|ASIA)[0-9A-Z]{16})\\b',
    '\\b(cm_[a-f0-9]{32,})',
    '\\b(eyJ[A-Za-z0-9_\\-]{8,}(?:\\.[A-Za-z0-9_\\-]{4,}){0,2})',
    '\\b(0x[a-fA-F0-9]{64})\\b',
    '\\b(glpat-[A-Za-z0-9_\\-]{20,})',
    '\\b(hf_[A-Za-z0-9]{30,})',
  ].join('|'),
  'g'
);

function scrubTokens(seg: string): string {
  return seg.replace(TOKEN_RE, (m, ...groups) => {
    let idx = -1;
    for (let i = 0; i < TOKEN_KINDS.length; i++) {
      if (groups[i] !== undefined) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return m;
    const kind = TOKEN_KINDS[idx];
    if (kind === 'sk-key' && !looksGenerated(m.slice(3))) return m; // sk-some-css-class-name
    if (kind === 'slack-token' && !/\d/.test(m)) return m;
    if (kind === 'jwt' && m.split('.').length !== 3) return m; // base64 of JSON, not a signed token
    // hf_ and one long lowercase word is an identifier. A token has a digit or mixed case.
    if (kind === 'huggingface-token' && !/\d/.test(m) && !(/[a-z]/.test(m.slice(3)) && /[A-Z]/.test(m))) return m;
    return mark(kind);
  });
}

// scheme://user:password@host, and scheme://token@host.
const URL_USERINFO = /:\/\/([^\s:@\/?#"'<>\\]{0,64}):([^\s@\/?#"'<>\\]{1,128})@/g;
const URL_TOKEN_USER = /:\/\/([^\s:@\/?#"'<>\\]{16,128})@/g;

function scrubUrls(seg: string): string {
  if (seg.indexOf('://') < 0) return seg;
  return seg
    .replace(URL_USERINFO, (m, user: string, pass: string) => (isReference(pass) ? m : `://${user}:${mark('url-password')}@`))
    .replace(URL_TOKEN_USER, (m, user: string) => (isReference(user) || !/\d/.test(user) ? m : `://${mark('url-credential')}@`));
}

// Assignments: a key whose name says it holds a secret, then = or :, then a
// value. Found by the core word; everything around it is checked in code.
const CORE_RE = new RegExp(
  [
    'pass(?:word|wort|wd|phrase)?',
    'pwd',
    // The word for password in German, Spanish, Portuguese, French, Dutch,
    // Russian, Chinese and Japanese.
    'kennwort',
    'contrase(?:ñ|n)a',
    'senha',
    'mot[_\\-. ]?de[_\\-. ]?passe',
    'wachtwoord',
    'пароль',
    '密[码碼]',
    'パスワード',
    'cred(?:ential)?s?',
    'client[_\\-. ]?secret',
    'secret',
    'token',
    'api[_\\-. ]?key',
    'access[_\\-. ]?(?:key|code)',
    'private[_\\-. ]?key',
    '(?:encryption|signing|master)[_\\-. ]?key',
    '(?:nonce|logged[_\\-.]?in)[_\\-.](?:key|salt)',
    'auth(?:orization)?',
    'mnemonic',
    'seed[_\\-. ]?phrase',
  ].join('|'),
  'gi'
);
const LONG_CORE = /^(?:password|passwd|passphrase|passwort|kennwort|secret|token|mnemonic|authorization|credentials?)$/i;
// What may follow the core word inside the key name (DB_PASSWORD_2,
// SECRET_KEY_BASE, client_secret_value, AUTH_SALT). Only ever tested against
// a tail of at most 32 characters.
const KEY_TAIL = /^(?:[_\-.]?(?:key|token|secret|salt|value|val|string|str|code|pass|password|b64|base64|base|access|private|plain|raw|live|test|prod|dev|v?\d{1,2}))*$/i;
/** A character that can be part of a key name: a letter, a digit, or one of _ - . $ */
function isKeyChar(s: string, i: number): boolean {
  const c = s.charCodeAt(i);
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 45 || c === 46 || c === 36;
}
const LINE_START = /^[\s+\->*]*(?:\d{1,3}[.)]\s+)?(?:(?:export|set|setx|declare|local|readonly|env)\s+)?$/i;
// A call whose first argument names what its second sets: define(, setItem(,
// headers.set(, add_option(, getenv( with a default. Not __( or t(, whose
// second argument is a text domain or a label.
const SETTER_CALL = /(?:^|[^A-Za-z0-9_$])(?:define|putenv|setenv|getenv|env|header|setdefault|append|login|connect|authenticate|(?:set|put|add|update|store|save|get|config)[A-Za-z0-9_$]*)\(\s*$/i;
const PHRASE_CORE = /^(?:passphrase|mnemonic|seed[_\-. ]?phrase)$/i;
const WORDS_ONLY = /^[a-z]+(?: [a-z]+){3,}\s*$/;
const SCHEME = /^(?:bearer|basic|token|digest|negotiate|apikey|api-key)$/i;
const QUOTED_SCHEME = /^(bearer|basic|token|digest|negotiate|apikey|api-key)(\s+)(\S[\s\S]*)$/i;

const FOREIGN_PASSWORD = /^(?:kennwort|contrase|senha|mot|wachtwoord|пароль|密|パス)/;
// fetch(url, { credentials: 'include' }): a mode, not a credential.
const CREDENTIALS_MODE = /^(?:include|omit|same-origin)$/i;
// The full-width colon and equals sign a CJK input method types for : and =.
const WIDE_COLON = '：';
const WIDE_EQUALS = '＝';

function kindForKey(key: string, core: string): string {
  const k = key.toLowerCase();
  if (/secret[_\-. ]?access[_\-. ]?key/.test(k)) return 'aws-secret-key';
  if (/client[_\-. ]?secret/.test(k)) return 'client-secret';
  if (/private[_\-. ]?key/.test(k)) return 'private-key';
  const c = core.toLowerCase();
  if (c.startsWith('pass') || c === 'pwd' || FOREIGN_PASSWORD.test(c)) return 'password';
  if (c.startsWith('cred')) return 'credentials';
  if (c.startsWith('api')) return 'api-key';
  if (c.startsWith('access')) return c.endsWith('code') ? 'access-code' : 'access-key';
  if (c === 'mnemonic' || c.startsWith('seed')) return 'seed-phrase';
  if (c === 'token') return 'token';
  if (c.startsWith('auth')) return 'auth';
  return 'secret';
}

const isQuote = (ch: string | undefined): boolean => ch === '"' || ch === "'" || ch === '`';
const isBlank = (ch: string | undefined): boolean => ch === ' ' || ch === '\t';

/** Index of the first character at or after `from` that is not a space or tab, looking at most 40 ahead (aligned config files pad). */
function skipBlanks(s: string, from: number): number {
  let i = from;
  while (i < s.length && i - from < 40 && isBlank(s[i])) i++;
  return i;
}

// An ampersand ends a value only where it separates: && in a shell line, or
// &name= in a query string. Inside a password it is just a character.
const AMP_SEPARATES = /^&(?:&|amp;|[A-Za-z_][\w.\-\[\]%]{0,40}=)/;

/**
 * End of an unquoted value: the first whitespace or, with `stopAtPunct`, the
 * first structural character. No length bound is needed for linear time:
 * the caller never looks at these characters again, whether it replaces the
 * value or leaves it.
 */
function unquotedEnd(s: string, from: number, stopAtPunct: boolean): number {
  let i = from;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
    // Full-width comma, full stop, semicolon and enumeration comma: never part of a value.
    if (ch === '，' || ch === '。' || ch === '；' || ch === '、') break;
    if (ch === '&' && AMP_SEPARATES.test(s.slice(i, i + 48))) break;
    if (!stopAtPunct) continue;
    if (
      ch === '"' || ch === "'" || ch === '`' || ch === ',' || ch === ';' || ch === '|' || ch === '<' || ch === '>' ||
      ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === '\\'
    ) {
      break;
    }
  }
  return i;
}

/** True when nothing but blanks, a comment or the line end follows position `i`. */
function atLineEnd(s: string, i: number): boolean {
  let j = i;
  while (j < s.length && isBlank(s[j])) j++;
  return j >= s.length || s[j] === '\n' || s[j] === '\r' || s[j] === '#';
}

const flat = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function scrubAssignments(seg: string): string {
  CORE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let out = '';
  let copied = 0; // everything before this index is already in `out`
  while ((m = CORE_RE.exec(seg)) !== null) {
    const coreStart = m.index;
    const core = m[0];
    let pos = coreStart + core.length;

    // The rest of the key name, which must be nothing or a known suffix.
    let tailEnd = pos;
    while (tailEnd < seg.length && tailEnd - pos <= 32 && seg[tailEnd] !== '$' && isKeyChar(seg, tailEnd)) tailEnd++;
    // A trailing dot or dash belongs to the sentence, not the name.
    while (tailEnd > pos && (seg[tailEnd - 1] === '.' || seg[tailEnd - 1] === '-')) tailEnd--;
    const tail = seg.slice(pos, tailEnd);
    if (tail.length > 32 || !KEY_TAIL.test(tail)) continue;

    // The core word must start a word, unless it is long enough to be
    // unmistakable (mypassword) or follows a camelCase hump (dbPass).
    const before = coreStart > 0 ? seg[coreStart - 1] : '';
    if (/[A-Za-z]/.test(before) && !LONG_CORE.test(core)) {
      const hump = /[a-z]/.test(before) && /[A-Z]/.test(core[0]);
      if (!hump) continue;
    }

    let keyStart = coreStart;
    while (keyStart > 0 && coreStart - keyStart < 64 && isKeyChar(seg, keyStart - 1)) keyStart--;
    const key = seg.slice(keyStart, tailEnd);
    const isFlag = key.startsWith('--');
    const isAuth = /^auth/i.test(core);
    const kind = kindForKey(key, core);

    // Where the key sits: at the start of a line, or first thing inside a quoted string.
    // Only the 64 characters before the key are looked at, so a long line
    // costs the same as a short one.
    let lineFrom = keyStart;
    const floor = Math.max(0, keyStart - 65);
    while (lineFrom > floor && seg[lineFrom - 1] !== '\n') lineFrom--;
    const lineInView = lineFrom === 0 || seg[lineFrom - 1] === '\n';
    const lead = seg.slice(lineFrom, keyStart);
    let leadBare = lead;
    let keyQuoted = false;
    if (isQuote(lead[lead.length - 1])) {
      keyQuoted = true;
      leadBare = lead.slice(0, -1);
      if (leadBare.endsWith('\\')) leadBare = leadBare.slice(0, -1);
    }
    const lineStart = lineInView && LINE_START.test(leadBare);

    // Closing quote of a quoted key, then the separator.
    pos = tailEnd;
    let keyClosed = false;
    if (seg[pos] === '\\' && isQuote(seg[pos + 1])) {
      pos += 2;
      keyClosed = true;
    } else if (isQuote(seg[pos])) {
      pos += 1;
      keyClosed = true;
    }
    if (keyClosed && seg[pos] === ']') pos += 1; // config["password"] = ...
    const afterKey = pos;
    pos = skipBlanks(seg, pos);
    const gapBefore = pos - afterKey;
    let form: 'tight' | 'spaced' | 'colon' | 'flag' | 'comma' | 'is';
    const wide = seg[pos] === WIDE_COLON || seg[pos] === WIDE_EQUALS;
    const sep = seg[pos] === WIDE_COLON ? ':' : seg[pos] === WIDE_EQUALS ? '=' : seg[pos];
    if (sep === '=') {
      const next = seg[pos + 1];
      if (next === '=' || next === '~') continue; // a comparison
      pos += next === '>' ? 2 : 1;
      form = 'spaced';
    } else if (sep === ':') {
      const next = seg[pos + 1];
      if (next === ':') continue; // Token::new
      if (next === '=') {
        pos += 2;
        form = 'spaced';
      } else {
        pos += 1;
        form = 'colon';
      }
    } else if (sep === ',' && keyClosed && SETTER_CALL.test(leadBare)) {
      pos += 1; // define('DB_PASSWORD', '...'), setItem('token', '...')
      form = 'comma';
    } else if (isFlag && gapBefore >= 1 && sep !== undefined && sep !== '-' && sep !== '\n' && sep !== '\r') {
      form = 'flag'; // --password value
    } else if (gapBefore >= 1 && !keyClosed && (seg.startsWith('is ', pos) || seg.startsWith('was ', pos))) {
      pos += seg[pos] === 'i' ? 2 : 3; // "the password is ..." in a sentence
      form = 'is';
    } else {
      continue;
    }
    const valueFrom = pos;
    pos = skipBlanks(seg, pos);
    const gapAfter = pos - valueFrom;
    if (form === 'spaced' && gapBefore === 0 && gapAfter === 0) form = 'tight';

    // A string prefix (f"...", rb'...') is part of the quoting.
    if (/[fFrRbBuU]/.test(seg[pos] || '')) {
      if (isQuote(seg[pos + 1])) pos += 1;
      else if (/[fFrRbB]/.test(seg[pos + 1] || '') && isQuote(seg[pos + 2])) pos += 2;
    }

    // ── Quoted value ──
    let q = '';
    let escaped = false;
    if (isQuote(seg[pos])) q = seg[pos];
    else if (seg[pos] === '\\' && isQuote(seg[pos + 1])) {
      q = seg[pos + 1];
      escaped = true;
    }
    // input("Password: "): the quote after the colon closes the string the
    // key sits in. It does not open a value.
    if (q && keyQuoted && !keyClosed && !escaped && q === lead[lead.length - 1]) continue;
    if (q) {
      // To the closing quote, or to the end of the line when there is none.
      const start = pos + (escaped ? 2 : 1);
      let end = start;
      for (; end < seg.length; end++) {
        const ch = seg[end];
        if (ch === '\n' || ch === '\r') break;
        if (ch === '\\') {
          if (escaped && seg[end + 1] === q) break;
          end++;
          continue;
        }
        if (ch === q) break;
      }
      if (end > seg.length) end = seg.length;
      const content = seg.slice(start, end);
      CORE_RE.lastIndex = Math.max(end, CORE_RE.lastIndex);
      if (!content.trim() || isReference(content)) continue;
      if (/^cred/i.test(core) && CREDENTIALS_MODE.test(content.trim())) continue;
      // A value that only repeats its own key is a label or a field name.
      if (flat(content) === flat(key)) continue;
      // f('password', 'token'): a list of names, not a key and its value.
      if (form === 'comma' && (isNameReference(content) || LITERALS.has(content.toLowerCase()))) continue;
      // The token is "expired": in a sentence only what reads as a password goes.
      if (form === 'is' && !strongValue(content)) continue;
      let replacement = mark(kind);
      if (isAuth) {
        if (SCHEME.test(content.trim())) continue; // "Bearer " + token
        const sm = QUOTED_SCHEME.exec(content);
        if (sm) {
          if (isReference(sm[3])) continue;
          replacement = sm[1] + sm[2] + mark(/^basic$/i.test(sm[1]) ? 'basic-auth' : 'bearer-token');
        }
      }
      out += seg.slice(copied, start) + replacement;
      copied = end;
      continue;
    }

    // ── Unquoted value ──
    if (form === 'comma') continue;
    const bareLineStart = lineStart && !keyQuoted;

    // A passphrase or a seed phrase is several plain words: when the rest of
    // the line is exactly that, all of it goes.
    if (PHRASE_CORE.test(core) && form !== 'flag') {
      let lineEnd = pos;
      while (lineEnd < seg.length && lineEnd - pos < 400 && seg[lineEnd] !== '\n' && seg[lineEnd] !== '\r') lineEnd++;
      if (WORDS_ONLY.test(seg.slice(pos, lineEnd))) {
        CORE_RE.lastIndex = Math.max(lineEnd, CORE_RE.lastIndex);
        out += seg.slice(copied, pos) + mark(kind);
        copied = lineEnd;
        continue;
      }
    }

    let end: number;
    if (form === 'tight' && bareLineStart) {
      // KEY=value at the start of a line: the value runs to the next blank.
      end = unquotedEnd(seg, pos, false);
      if (end > pos + 1 && seg[end - 1] === ';') end--; // export KEY=value; next
      const whole = seg.slice(pos, end);
      const code = whole.endsWith(',') || whole.endsWith(')') || /^[A-Za-z_$][\w$.]*[(\[]/.test(whole);
      if (code) end = unquotedEnd(seg, pos, true);
    } else {
      end = unquotedEnd(seg, pos, true);
    }
    const value = seg.slice(pos, end);
    const next = seg[end];
    CORE_RE.lastIndex = Math.max(end, CORE_RE.lastIndex);
    if (!value) continue;

    // Authorization: Bearer <credential>
    if (isAuth && form === 'colon' && SCHEME.test(value) && isBlank(next)) {
      const credFrom = skipBlanks(seg, end);
      const credEnd = unquotedEnd(seg, credFrom, true);
      const cred = seg.slice(credFrom, credEnd);
      CORE_RE.lastIndex = Math.max(credEnd, CORE_RE.lastIndex);
      if (!cred || isReference(cred) || !tokenLike(cred)) continue;
      out += seg.slice(copied, credFrom) + mark(/^basic$/i.test(value) ? 'basic-auth' : 'bearer-token');
      copied = credEnd;
      continue;
    }

    if (isReference(value) || LITERALS.has(value.toLowerCase()) || isNameReference(value)) continue;
    if (/^cred/i.test(core) && CREDENTIALS_MODE.test(value)) continue;
    if (next === '(' || next === '[') continue; // a call or an index, not a literal
    if (form === 'flag') {
      // --password value. In a sentence the next word is just a word, and
      // after --secret it is often the name of a secret (db-password), so
      // the value has to look like a credential: a digit, a symbol or
      // mixed case.
      const bare = value.replace(/[.,:;!?]+$/, '');
      if (value[0] === '-') continue;
      if (!(/[^A-Za-z\-_.\/:]/.test(bare) || (/[a-z]/.test(bare) && /[A-Z]/.test(bare.slice(1))))) continue;
    } else if (form === 'is') {
      if (!strongValue(value)) continue; // "the token is expired" stays
    } else if (form === 'colon') {
      if (gapAfter === 0 && !keyQuoted && !wide) continue; // a:b, a CSS pseudo-class
      // key: value as configuration or a quoted header: the value stands
      // alone to the end of the line or of the string. Anywhere else, and
      // when more words follow, only what reads as a password goes.
      const closes = keyQuoted && (isQuote(next) || next === '\\');
      const alone = (lineStart || keyQuoted) && (closes || atLineEnd(seg, end));
      if (!alone && !strongValue(value)) continue;
    } else if (form === 'spaced') {
      // key = value, as in an ini file: the value must end the line.
      if (!atLineEnd(seg, end)) continue;
    } else if ((next === ')' || next === ',') && /^[A-Za-z_$]+$/.test(value)) {
      continue; // f(password=pw)
    }
    out += seg.slice(copied, pos) + mark(kind);
    copied = end;
  }
  return copied === 0 ? seg : out + seg.slice(copied);
}

// Passwords given to a command in that command's own syntax.
const DB_TOOL = /\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlshow|mariadb|mariadb-dump|mariadb-admin)\b/g;
const HTTP_TOOL = /\b(?:curl|wget)\b/g;
const DASH_P = /(^|\s)-p(?=[^\s\-=])("[^"\n]{0,256}"|'[^'\n]{0,256}'|\S{1,256})/g;
const DASH_U = /(\s(?:-u|--user|--proxy-user)(?:\s+|=)["']?[^\s:"']{1,128}:)([^\s"']{1,256})/g;
const SSHPASS = /\b(sshpass\s+-p\s*)("[^"\n]{0,256}"|'[^'\n]{0,256}'|\S{1,256})/g;
const DOCKER_LOGIN = /\b(docker\s+login\b[^\n|;&]{0,300}?\s-p\s+)("[^"\n]{0,256}"|'[^'\n]{0,256}'|\S{1,256})/g;

/** Apply `fix` to each command that starts at a match of `tool` and runs to the next pipe, semicolon, && or line end. */
function eachCommand(seg: string, tool: RegExp, fix: (cmd: string) => string): string {
  tool.lastIndex = 0;
  let m: RegExpExecArray | null;
  let out = '';
  let copied = 0;
  while ((m = tool.exec(seg)) !== null) {
    let end = m.index;
    const limit = Math.min(seg.length, m.index + 2000);
    while (end < limit && seg[end] !== '\n' && seg[end] !== '|' && seg[end] !== ';' && !(seg[end] === '&' && seg[end + 1] === '&')) end++;
    out += seg.slice(copied, m.index) + fix(seg.slice(m.index, end));
    copied = end;
    tool.lastIndex = Math.max(end, m.index + 1);
  }
  return copied === 0 ? seg : out + seg.slice(copied);
}

const unquote = (s: string): string => s.replace(/^["']|["']$/g, '');
const password = (lead: string) => (m: string, a: string, pw: string): string => (isReference(unquote(pw)) ? m : a + lead + mark('password'));

function scrubCommands(seg: string): string {
  let s = seg;
  if (/mysql|mariadb/.test(s)) s = eachCommand(s, DB_TOOL, (cmd) => cmd.replace(DASH_P, password('-p')));
  if (/curl|wget/.test(s)) s = eachCommand(s, HTTP_TOOL, (cmd) => cmd.replace(DASH_U, password('')));
  if (s.indexOf('sshpass') >= 0) s = s.replace(SSHPASS, password(''));
  if (s.indexOf('docker') >= 0) s = s.replace(DOCKER_LOGIN, password(''));
  return s;
}

// Secrets whose key and value are not joined by = or :.

const SECRET_PART = new Set([
  'password', 'passwd', 'pass', 'pwd', 'passphrase', 'secret', 'token', 'apikey', 'auth', 'authtoken', 'salt', 'mnemonic',
  'cred', 'creds', 'credential', 'credentials', 'passwort', 'kennwort', 'senha', 'contrasena', 'contraseña',
]);
const KEY_PAIR = new Set(['api', 'access', 'private', 'encryption', 'signing', 'master', 'nonce']);
const TAIL_PART = /^(?:key|token|secret|salt|value|val|string|str|code|pass|password|b64|base64|base|access|private|plain|raw|live|test|prod|dev|v?\d{1,2})$/;

/** True when a variable or option name says it holds a secret (DB_PASSWORD, stripeSecretKey), judged the way assignment keys are. */
function secretName(name: string): boolean {
  if (name.length > 96) return false;
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[_\-.\/:]+/).filter(Boolean);
  let last = -1;
  for (let i = 0; i < parts.length; i++) {
    if (SECRET_PART.has(parts[i])) last = i;
    else if (KEY_PAIR.has(parts[i]) && parts[i + 1] === 'key') last = i + 1;
  }
  if (last < 0) return false;
  for (let i = last + 1; i < parts.length; i++) if (!TAIL_PART.test(parts[i])) return false;
  return true;
}

// - name: DB_PASSWORD      (Kubernetes, Compose)
//   value: ...
const NAME_VALUE = /(\bname:[ \t]*["']?([A-Za-z0-9_.\-]{1,96})["']?[ \t]*\r?\n[ \t+\-]*value:[ \t]*)("[^"\n]*"|'[^'\n]*'|[^\s#"'][^\n#]*)/g;
// wp config set DB_PASSWORD ..., aws configure set aws_secret_access_key ..., wp option update my_api_key ...
const POSITIONAL = /(\b(?:config(?:ure)?[ \t]+set|option[ \t]+(?:update|add|set))[ \t]+["']?([A-Za-z0-9_.\-\/:]{1,96})["']?[ \t]+)("[^"\n]*"|'[^'\n]*'|[^\s"'\-]\S*)/gi;
// ALTER USER ... PASSWORD '...', IDENTIFIED BY '...', PASSWORD('...')
const SQL_PASSWORD = /(\b(?:IDENTIFIED[ \t]+(?:WITH[ \t]+\w{1,40}[ \t]+)?(?:BY|AS)[ \t]+|PASSWORD(?:[ \t]+|[ \t]*\([ \t]*)))'([^'\n]{1,256})'/gi;
// requests.get(url, auth=("user", "..."))
const AUTH_TUPLE = /(\b(?:auth[ \t]*=[ \t]*\(|HTTPBasicAuth\(|HTTPDigestAuth\()[ \t]*(?:"[^"\n]{0,128}"|'[^'\n]{0,128}'|[\w.]{1,64})[ \t]*,[ \t]*)(["'])([^"'\n]{1,256})\2/g;

function quotedMark(value: string, kind: string): string {
  const q = value[0];
  return (q === '"' || q === "'") && value[value.length - 1] === q ? q + mark(kind) + q : mark(kind);
}

function scrubOtherForms(seg: string): string {
  let s = seg;
  if (s.indexOf('value:') >= 0) {
    s = s.replace(NAME_VALUE, (m, lead: string, name: string, value: string) => {
      const bare = unquote(value.trim());
      return !secretName(name) || isReference(bare) || LITERALS.has(bare.toLowerCase()) ? m : lead + quotedMark(value.trim(), 'secret');
    });
  }
  if (/config|option/i.test(s)) {
    s = s.replace(POSITIONAL, (m, lead: string, name: string, value: string) => {
      const bare = unquote(value);
      return !secretName(name) || isReference(bare) || LITERALS.has(bare.toLowerCase()) ? m : lead + quotedMark(value, 'secret');
    });
  }
  if (/identified|password/i.test(s)) {
    s = s.replace(SQL_PASSWORD, (m, lead: string, pw: string) => (isReference(pw) || LITERALS.has(pw.toLowerCase()) ? m : `${lead}'${mark('password')}'`));
  }
  if (/auth/i.test(s)) {
    s = s.replace(AUTH_TUPLE, (m, lead: string, q: string, pw: string) => (isReference(pw) ? m : lead + q + mark('password') + q));
  }
  return s;
}

// A bearer credential outside a header line.
const BEARER = /\b(Bearer[ \t]+)([A-Za-z0-9._~+\/=\-]{8,})/gi;

function scrubBearer(seg: string): string {
  if (!/bearer/i.test(seg)) return seg;
  return seg.replace(BEARER, (m, lead: string, tok: string) => (tokenLike(tok) && !isReference(tok) ? lead + mark('bearer-token') : m));
}

// PEM private key blocks, whole. Each BEGIN line looks a bounded distance
// ahead for its END line and the search result is reused, so a file with
// many BEGIN lines and no END line still costs one pass.
const PEM_BEGIN = /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_SEARCH = 16384;

/**
 * Where the key material after an unterminated BEGIN line stops: the first
 * line that is not base64, a PEM header or blank. Lines may carry a diff
 * marker, and inside a JSON string a line break is the two characters \n.
 */
function keyMaterialEnd(text: string, from: number): number {
  let p = from;
  for (let lines = 0; lines < 400 && p < text.length; lines++) {
    const limit = Math.min(text.length, p + 256);
    let stop = -1;
    let skip = 0;
    for (let i = p; i < limit; i++) {
      const ch = text[i];
      if (ch === '\n') {
        stop = i;
        skip = 1;
        break;
      }
      if (ch === '\\' && (text[i + 1] === 'n' || text[i + 1] === 'r')) {
        stop = i;
        skip = 2;
        break;
      }
    }
    if (stop < 0) {
      if (limit < text.length) break; // too long to be a line of key material
      stop = limit;
    }
    const bare = text.slice(p, stop).replace(/^[+\- >]+/, '').trim();
    const ok = bare === '' ? lines < 4 : /^[A-Za-z0-9+\/=]+$/.test(bare) || (lines < 4 && /^[A-Za-z\-]{2,20}: .{0,80}$/.test(bare));
    if (!ok) break;
    p = stop + skip;
  }
  return p;
}

function scrubPem(text: string): string {
  if (text.indexOf('-----BEGIN ') < 0) return text;
  PEM_BEGIN.lastIndex = 0;
  let m: RegExpExecArray | null;
  let out = '';
  let copied = 0;
  let nextEnd = -2; // the next "-----END " found so far; -1 once there is none left; -2 before the first search
  while ((m = PEM_BEGIN.exec(text)) !== null) {
    const bodyFrom = m.index + m[0].length;
    if (nextEnd !== -1 && nextEnd < bodyFrom) nextEnd = text.indexOf('-----END ', bodyFrom);
    let end = -1;
    if (nextEnd >= 0 && nextEnd - bodyFrom <= PEM_SEARCH) {
      const tail = text.slice(nextEnd + 9, nextEnd + 9 + 64);
      const close = tail.indexOf('-----');
      end = nextEnd + 9 + (close >= 0 ? close + 5 : 0);
    }
    if (end < 0) end = keyMaterialEnd(text, bodyFrom);
    out += text.slice(copied, m.index) + mark('private-key');
    copied = end;
    PEM_BEGIN.lastIndex = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function scrubSegment(seg: string): string {
  if (seg.length < 6) return seg;
  let s = scrubTokens(seg);
  s = scrubUrls(s);
  s = scrubAssignments(s);
  s = scrubCommands(s);
  s = scrubOtherForms(s);
  return scrubBearer(s);
}

/**
 * Replace every secret in `text` with a short marker such as
 * [redacted:password]. Anything that is not a string is returned as it came.
 */
export function scrub(text: string): string {
  if (typeof text !== 'string' || text.length < 6) return text;
  const pem = scrubPem(text);
  if (pem.length <= MAX_SEGMENT) return scrubSegment(pem);
  // Long input: whole lines, grouped into segments of at most MAX_SEGMENT
  // characters. A single line longer than that is cut at a blank where one
  // is near, so a secret is not split across two segments.
  const parts: string[] = [];
  let from = 0;
  while (from < pem.length) {
    let to = Math.min(pem.length, from + MAX_SEGMENT);
    if (to < pem.length) {
      const nl = pem.lastIndexOf('\n', to - 1);
      if (nl > from) to = nl + 1;
      else {
        const sp = pem.lastIndexOf(' ', to - 1);
        if (sp > from + MAX_SEGMENT - 2048) to = sp + 1;
      }
    }
    parts.push(scrubSegment(pem.slice(from, to)));
    from = to;
  }
  return parts.join('');
}

/**
 * scrub() for text that is about to be cut to `max` characters. Scrubbing
 * comes first, on a window wider than the cut, so a secret that straddles
 * the cut is replaced whole instead of leaving its first half behind. The
 * window grows when redaction shrank the text enough to bring its ragged
 * end into view.
 */
export function scrubClip(text: string, max: number, suffix = ''): string {
  if (typeof text !== 'string') return text;
  let window = max + 8192;
  for (;;) {
    const cut = text.length > window;
    const clean = scrub(cut ? text.slice(0, window) : text);
    if (!cut || clean.length >= max + 4096) return clean.length > max ? clean.slice(0, max) + suffix : clean;
    window *= 4;
  }
}

/** scrub() applied to every string inside a JSON-shaped value. Keys are left alone. */
export function scrubDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return scrub(value) as unknown as T;
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubDeep(v, depth + 1);
  return out as T;
}
