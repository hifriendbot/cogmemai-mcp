/**
 * What a hook may do with session text.
 *
 * Hooks run as shell commands outside the MCP server process, so they do
 * not inherit the env block Claude Code gives the server. Every setting is
 * therefore read from two places: the hook's own environment, and the
 * cogmemai server entry in ~/.claude.json (the same place the API key is
 * read from when the environment has none).
 *
 *   COGMEMAI_CAPTURE=off         no events log, no events upload, no
 *                                auto-extract, no session summary upload
 *   COGMEMAI_INTENT_REVIEW=off   no diff sent for the intent review; the
 *                                local end-of-turn checks still run
 *   COGMEMAI_MODE=local          no hook posts session text to the cloud
 *
 * A switch is off when either place says off, and the mode is local when
 * either place says local: for a privacy setting the cautious reading wins.
 * (Reported privately 2026-12-02: none of this was read by the hooks.)
 */

import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { StorageMode } from './config.js';

let cachedServerEnv: Record<string, unknown> | undefined;

/** The env block of the cogmemai server in ~/.claude.json, or {} when there is none. Read once per process. */
export function serverEnv(): Record<string, unknown> {
  if (cachedServerEnv !== undefined) return cachedServerEnv;
  let env: Record<string, unknown> = {};
  try {
    const config = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf-8'));
    const block = config?.mcpServers?.cogmemai?.env;
    if (block && typeof block === 'object') env = block as Record<string, unknown>;
  } catch {
    // No config, or not readable: the environment alone decides.
  }
  cachedServerEnv = env;
  return env;
}

/** A setting as the hook's environment and the server entry give it: [environment, server entry]. */
function both(name: string): [string, string] {
  const fromEnv = (process.env[name] || '').trim();
  const raw = serverEnv()[name];
  const fromServer = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '';
  return [fromEnv, fromServer];
}

/** off, 0, false and no (any case) turn a switch off. Anything else, or nothing, leaves it on. */
export function isOff(value: string | undefined): boolean {
  return /^(?:off|0|false|no)$/i.test((value || '').trim());
}

function switchedOn(name: string): boolean {
  const [a, b] = both(name);
  return !isOff(a) && !isOff(b);
}

/** False when COGMEMAI_CAPTURE is off. */
export function captureEnabled(): boolean {
  return switchedOn('COGMEMAI_CAPTURE');
}

/** False when COGMEMAI_INTENT_REVIEW is off. */
export function intentReviewEnabled(): boolean {
  return switchedOn('COGMEMAI_INTENT_REVIEW');
}

/**
 * The storage mode as a hook sees it. The same rule as config.ts: an
 * explicit COGMEMAI_MODE wins, otherwise a key means cloud and no key means
 * local. `apiKey` is the key the hook resolved, which may have come from
 * ~/.claude.json.
 */
export function hookStorageMode(apiKey: string): StorageMode {
  const [a, b] = both('COGMEMAI_MODE').map((v) => v.toLowerCase());
  if (a === 'local' || b === 'local') return 'local';
  for (const v of [b, a]) if (v === 'hybrid' || v === 'cloud') return v;
  return apiKey ? 'cloud' : 'local';
}

/** True when this hook may send session text to the server at all: a key, and a mode that is not local. */
export function cloudAllowed(apiKey: string): boolean {
  return !!apiKey && hookStorageMode(apiKey) !== 'local';
}

/** True when this hook may record session text for upload, or upload it. */
export function captureAllowed(apiKey: string): boolean {
  return cloudAllowed(apiKey) && captureEnabled();
}
