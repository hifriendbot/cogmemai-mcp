/**
 * CogmemAi Local Encryption: AES-256-GCM with a quantum-resistant symmetric key.
 *
 * AES-256 is quantum-resistant: Grover's algorithm halves effective key strength
 * to ~AES-128, which remains computationally secure against quantum attack.
 *
 * Two formats are read. Which one is written depends on where the key comes from.
 *
 * QE1:<base64(iv + authTag + ciphertext)>
 *   Key: the auto-generated key file (~/.cogmemai/encryption.key). This is still
 *   what the key-file path writes. Up to 3.33.3 the passphrase path wrote QE1 as
 *   well, with the passphrase stretched over one fixed salt, so those values are
 *   still read that way, forever. Nothing is re-encrypted.
 *
 * QE2:<saltId>:<base64(iv + authTag + ciphertext)>
 *   Key: PBKDF2-SHA512(passphrase, per-install random salt). Written whenever
 *   COGMEMAI_ENCRYPTION_KEY is set. saltId is the first 8 hex characters of
 *   SHA-256(salt), so a failed decrypt can say exactly which salt file it needs.
 *
 * In both formats:
 * - IV: 12 bytes (96-bit, GCM standard)
 * - Auth tag: 16 bytes (128-bit, integrity verification)
 * - Ciphertext: variable length
 */

import { randomBytes, createCipheriv, createDecipheriv, createHash, pbkdf2Sync } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'fs';
import { join, dirname } from 'path';
import { FLAG_DIR, LOCAL_DB_PATH } from './config.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;     // 96-bit IV for GCM
const TAG_LENGTH = 16;    // 128-bit auth tag
const KEY_LENGTH = 32;    // 256-bit key
const PREFIX = 'QE1:';    // Quantum Encryption v1 format marker
const PREFIX_V2 = 'QE2:'; // Passphrase key over a per-install salt
const KEY_FILE = join(FLAG_DIR, 'encryption.key');
const PBKDF2_ITERATIONS = 100_000;
// The fixed salt of the QE1 passphrase path. With it, one passphrase gave the same
// key on every install (reported privately 2026-12-02). It is kept only so values
// written before the change can still be read; nothing new is written with it.
const PBKDF2_SALT = 'cogmemai-quantum-safe-v1';

// QE2: a random salt per install. A salt is not a secret, so it lives beside the
// database (in the default layout that is ~/.cogmemai, next to encryption.key and
// local.db), and a copy of that folder carries it along. The passphrase stays in
// the environment and is never written to disk.
const SALT_LENGTH = 32;
const PBKDF2_ITERATIONS_V2 = 210_000;

/** Where the per-install salt of the passphrase path is kept. */
export const SALT_FILE = join(dirname(LOCAL_DB_PATH), 'encryption.salt');

export type DecryptResult = { ok: true; text: string } | { ok: false; reason: string };

interface Salt { salt: Buffer; id: string }
type SaltRead =
  | ({ state: 'ok' } & Salt)
  | { state: 'missing' }
  | { state: 'unusable'; why: string };

let cachedKey: Buffer | null = null;
let cachedSalt: Salt | null = null;
let cachedKeyV2: { key: Buffer; saltId: string; passphrase: string } | null = null;
const warned = new Set<string>();

/**
 * Check if local encryption is enabled.
 */
export function isEncryptionEnabled(): boolean {
  return process.env.COGMEMAI_LOCAL_ENCRYPTION !== 'off';
}

/**
 * Get or create the QE1 key.
 * Key is derived from either:
 * 1. COGMEMAI_ENCRYPTION_KEY env var (passphrase → PBKDF2 over the fixed salt → 256-bit key).
 *    Read-only since QE2: used to open values written by 3.33.3 and earlier.
 * 2. Auto-generated 256-bit random key stored in ~/.cogmemai/encryption.key
 */
function getKey(): Buffer {
  if (cachedKey) return cachedKey;

  // Option 1: User-provided passphrase via env var
  const passphrase = process.env.COGMEMAI_ENCRYPTION_KEY;
  if (passphrase) {
    cachedKey = pbkdf2Sync(passphrase, PBKDF2_SALT, PBKDF2_ITERATIONS, KEY_LENGTH, 'sha512');
    return cachedKey;
  }

  // Option 2: Auto-generated key file
  if (existsSync(KEY_FILE)) {
    cachedKey = readKeyFile();
    return cachedKey;
  }

  // Generate new key
  mkdirSync(dirname(KEY_FILE), { recursive: true });
  const newKey = randomBytes(KEY_LENGTH);
  writeFileSync(KEY_FILE, newKey.toString('hex'), { mode: 0o600 });
  try { chmodSync(KEY_FILE, 0o600); } catch { /* Windows may not support chmod */ }
  cachedKey = newKey;
  return cachedKey;
}

function readKeyFile(): Buffer {
  const hex = readFileSync(KEY_FILE, 'utf-8').trim();
  const key = Buffer.from(hex, 'hex');
  if (key.length !== KEY_LENGTH) {
    throw new Error('Corrupted encryption key file. Delete ~/.cogmemai/encryption.key to regenerate.');
  }
  return key;
}

function saltIdOf(salt: Buffer): string {
  return createHash('sha256').update(salt).digest('hex').slice(0, 8);
}

/** Read the salt file. Never creates or changes it. */
function readSalt(): SaltRead {
  if (cachedSalt) return { state: 'ok', ...cachedSalt };
  let text: string;
  try {
    text = readFileSync(SALT_FILE, 'utf-8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unusable', why: `it could not be read (${(err as Error).message})` };
  }
  if (!/^[0-9a-fA-F]{64}$/.test(text)) {
    return { state: 'unusable', why: 'it does not hold 32 bytes of hex' };
  }
  const salt = Buffer.from(text, 'hex');
  cachedSalt = { salt, id: saltIdOf(salt) };
  return { state: 'ok', ...cachedSalt };
}

/**
 * The salt for writing. Created on first use, and never replaced once it exists:
 * every value written with a salt needs that same salt to be read again.
 */
function loadOrCreateSalt(): Salt {
  let last: SaltRead = { state: 'missing' };
  for (let attempt = 0; attempt < 5; attempt++) {
    last = readSalt();
    if (last.state === 'ok') return last;
    if (last.state === 'missing') {
      mkdirSync(dirname(SALT_FILE), { recursive: true });
      try {
        // 'wx' fails if the file is already there, so two processes starting
        // together cannot each write a salt of their own over the other's.
        writeFileSync(SALT_FILE, randomBytes(SALT_LENGTH).toString('hex'), { mode: 0o600, flag: 'wx' });
        try { chmodSync(SALT_FILE, 0o600); } catch { /* Windows may not support chmod */ }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      continue; // read back what is on disk: ours, or the one that won the race
    }
    // Unusable: possibly another process halfway through writing it. Wait briefly.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  const why = last.state === 'unusable' ? last.why : 'it could not be created';
  throw new Error(
    `Encryption salt file ${SALT_FILE} is unusable: ${why}. It is never replaced automatically, ` +
    'because memories encrypted with it could not be read again. Restore it from a backup, ' +
    'or move it away to start a new one.',
  );
}

function getKeyV2(passphrase: string, salt: Salt): Buffer {
  if (cachedKeyV2 && cachedKeyV2.saltId === salt.id && cachedKeyV2.passphrase === passphrase) {
    return cachedKeyV2.key;
  }
  const key = pbkdf2Sync(passphrase, salt.salt, PBKDF2_ITERATIONS_V2, KEY_LENGTH, 'sha512');
  cachedKeyV2 = { key, saltId: salt.id, passphrase };
  return key;
}

/** AES-256-GCM seal. Returns base64(iv + authTag + ciphertext). */
function seal(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  // Pack: iv (12) + authTag (16) + ciphertext (variable)
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

/** AES-256-GCM open. Throws when the key is wrong or the value was altered. */
function open(packed: Buffer, key: Buffer): string {
  const iv = packed.subarray(0, IV_LENGTH);
  const authTag = packed.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = packed.subarray(IV_LENGTH + TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(authTag);

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Encrypt plaintext with AES-256-GCM.
 * Returns QE2:<saltId>:<base64> when a passphrase is set, QE1:<base64> on the key-file path.
 */
export function encrypt(plaintext: string): string {
  if (!plaintext || !isEncryptionEnabled()) return plaintext;

  const passphrase = process.env.COGMEMAI_ENCRYPTION_KEY;
  if (passphrase) {
    const salt = loadOrCreateSalt();
    return PREFIX_V2 + salt.id + ':' + seal(plaintext, getKeyV2(passphrase, salt));
  }

  return PREFIX + seal(plaintext, getKey());
}

/**
 * Decrypt a stored value and say whether it worked.
 *
 * ok:true carries the plaintext (a value without an encryption prefix is
 * plaintext already). ok:false means the value is encrypted and could not be
 * opened with what this install has; reason says what is missing. Never throws.
 */
export function tryDecrypt(data: string): DecryptResult {
  if (!data) return { ok: true, text: data };
  if (data.startsWith(PREFIX_V2)) return decryptV2(data);
  if (data.startsWith(PREFIX)) return decryptV1(data);
  return { ok: true, text: data }; // Not encrypted
}

function decryptV1(data: string): DecryptResult {
  const packed = Buffer.from(data.slice(PREFIX.length), 'base64');
  if (packed.length < IV_LENGTH + TAG_LENGTH + 1) {
    return { ok: true, text: data }; // Too short to be a sealed value: plain text that starts with QE1:
  }

  try {
    return { ok: true, text: open(packed, getKey()) };
  } catch {
    // Fall through to the other QE1 key, if this install has one.
  }

  // A passphrase added later must not hide what the key file wrote before it.
  if (process.env.COGMEMAI_ENCRYPTION_KEY && existsSync(KEY_FILE)) {
    try {
      return { ok: true, text: open(packed, readKeyFile()) };
    } catch {
      // Neither key opens it.
    }
  }

  return {
    ok: false,
    reason: process.env.COGMEMAI_ENCRYPTION_KEY
      ? 'Neither the passphrase in COGMEMAI_ENCRYPTION_KEY nor the key file opens it: it was saved under a different passphrase or key file, or the stored value is damaged.'
      : `The key file ${KEY_FILE} does not open it: it was saved under a passphrase (COGMEMAI_ENCRYPTION_KEY is not set) or under a different key file, or the stored value is damaged.`,
  };
}

function decryptV2(data: string): DecryptResult {
  const match = /^QE2:([0-9a-f]{8}):([A-Za-z0-9+/=]+)$/.exec(data);
  if (!match) return { ok: true, text: data }; // Plain text that starts with QE2:
  const [, id, body] = match;
  const packed = Buffer.from(body, 'base64');
  if (packed.length < IV_LENGTH + TAG_LENGTH + 1) return { ok: true, text: data };

  const passphrase = process.env.COGMEMAI_ENCRYPTION_KEY;
  if (!passphrase) {
    return {
      ok: false,
      reason: 'It was encrypted with a passphrase, and COGMEMAI_ENCRYPTION_KEY is not set. Set it to the passphrase that was in use when this memory was saved.',
    };
  }

  const salt = readSalt();
  if (salt.state === 'missing') {
    return {
      ok: false,
      reason: `It was encrypted with the passphrase plus a per-install salt file, and the salt file is missing: ${SALT_FILE}. ` +
        `The passphrase alone is not enough. Copy encryption.salt (salt id ${id}) from the folder that held the database when this memory was saved into that location.`,
    };
  }
  if (salt.state === 'unusable') {
    return {
      ok: false,
      reason: `The salt file ${SALT_FILE} is unusable: ${salt.why}. Restore the original encryption.salt (salt id ${id}).`,
    };
  }
  if (salt.id !== id) {
    return {
      ok: false,
      reason: `It needs the salt file with salt id ${id}, and the salt file at ${SALT_FILE} has salt id ${salt.id}: the database was moved here without its encryption.salt, or the salt file was replaced. ` +
        `Put the original encryption.salt (salt id ${id}) there, and keep a copy of the current one if memories have been saved with it.`,
    };
  }

  try {
    return { ok: true, text: open(packed, getKeyV2(passphrase, salt)) };
  } catch {
    return {
      ok: false,
      reason: `The salt file is the right one (salt id ${id}), so the passphrase in COGMEMAI_ENCRYPTION_KEY is not the one this memory was saved with, or the stored value is damaged.`,
    };
  }
}

/**
 * Decrypt a QE1 or QE2 value.
 * Returns plaintext, or the original string if not encrypted. A QE1 value that
 * cannot be opened comes back unchanged, as it always has. A QE2 value that
 * cannot be opened comes back as a bracketed line that says what is missing,
 * so the reason reaches whoever is reading the memory. Never throws.
 */
export function decrypt(data: string): string {
  const result = tryDecrypt(data);
  if (result.ok) return result.text;
  if (!data.startsWith(PREFIX_V2)) return data;

  if (!warned.has(result.reason)) {
    warned.add(result.reason);
    console.error(`CogmemAi: a memory could not be decrypted. ${result.reason}`);
  }
  return `[CogmemAi could not decrypt this memory. ${result.reason}]`;
}

/**
 * Check if a string is encrypted (has the QE1: or QE2: prefix).
 */
export function isEncrypted(data: string): boolean {
  return typeof data === 'string' && (data.startsWith(PREFIX) || data.startsWith(PREFIX_V2));
}

/**
 * Get encryption status info (for diagnostics, never expose the key).
 */
export function getEncryptionInfo(): { enabled: boolean; algorithm: string; keySource: string; quantumSafe: boolean; saltFile?: string } {
  const passphrase = !!process.env.COGMEMAI_ENCRYPTION_KEY;
  return {
    enabled: isEncryptionEnabled(),
    algorithm: 'AES-256-GCM',
    keySource: passphrase ? 'passphrase (PBKDF2-SHA512)' : 'auto-generated key file',
    quantumSafe: true,
    ...(passphrase ? { saltFile: SALT_FILE } : {}),
  };
}
