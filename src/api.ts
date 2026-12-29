/**
 * CogmemAi API client — thin HTTP wrapper with retry logic and timeouts.
 */

import { API_BASE, API_KEY, VERSION, RETRY_CONFIG, FETCH_TIMEOUT_MS, STORAGE_MODE } from './config.js';

if (!API_KEY && STORAGE_MODE !== 'local') {
  console.error(
    'Warning: COGMEMAI_API_KEY not set. Get your key at https://hifriendbot.com/developer/'
  );
}

/**
 * Calculate exponential backoff delay with jitter.
 */
function retryDelay(attempt: number): number {
  return Math.min(
    RETRY_CONFIG.baseDelayMs * Math.pow(2, attempt) + Math.random() * 200,
    RETRY_CONFIG.maxDelayMs
  );
}

/**
 * How far a request may be repeated.
 *
 * 'any':    a read, or a write the server treats as the same write when it
 *           arrives twice. Sent again after a network error, a timeout and
 *           every retryable status.
 * 'unsent': a request that changes something or costs something. Sent again
 *           only when the server cannot have acted on the first one: the
 *           connection was never made, the connection was reset at once (a
 *           kept-alive connection the server had already closed), or the
 *           server answered 429 or 503. After a timeout, a connection lost
 *           later on, or a 500, 502 or 504 the outcome is unknown, so the
 *           caller gets the error instead of a second execution.
 */
export type RetryMode = 'any' | 'unsent';

// Failures raised before any byte of the request left this machine.
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
// The connection was dropped under the request.
const RESET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
const RESET_TEXT = /socket hang up|other side closed/i;
// A reset this soon after an attempt began means the request landed on a
// kept-alive connection the server had already closed, so nothing ran.
const STALE_SOCKET_MS = 1000;
// Answers that mean the server turned the request away without doing the work.
const REFUSED_STATUS: readonly number[] = [429, 503];

function causeOf(err: unknown): { code?: unknown; message?: unknown } {
  const cause = (err as { cause?: unknown } | null)?.cause;
  return cause && typeof cause === 'object' ? (cause as { code?: unknown; message?: unknown }) : {};
}

function neverSent(err: unknown): boolean {
  const code = causeOf(err).code;
  return typeof code === 'string' && NOT_SENT_CODES.has(code);
}

function connectionReset(err: unknown): boolean {
  const { code, message } = causeOf(err);
  if (typeof code === 'string' && RESET_CODES.has(code)) return true;
  const own = err instanceof Error ? err.message : '';
  return RESET_TEXT.test(`${typeof message === 'string' ? message : ''} ${own}`);
}

/** Retry-After in milliseconds, or null when the header is absent or is not a whole number of seconds. */
function retryAfterMs(res: Response): number | null {
  const raw = (res.headers.get('retry-after') || '').trim();
  if (!/^\d{1,6}$/.test(raw)) return null;
  return Number(raw) * 1000;
}

/**
 * Fetch with exponential backoff retry and request timeout. See RetryMode for
 * which failures lead to a second attempt.
 */
async function fetchWithRetry(url: string, options: RequestInit, timeoutMs?: number, mode: RetryMode = 'any'): Promise<Response> {
  const retryable = mode === 'any' ? (RETRY_CONFIG.retryableStatusCodes as readonly number[]) : REFUSED_STATUS;
  const timeout = timeoutMs || FETCH_TIMEOUT_MS;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= RETRY_CONFIG.maxRetries; attempt++) {
    // AbortController for per-request timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    const startedAt = Date.now();

    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timeoutId);

      // Don't retry client errors (except retryable ones like 429)
      if (res.ok || !retryable.includes(res.status)) {
        return res;
      }

      // Retryable status, but if the body looks like an HTML error page
      // (firewall/CDN/web-server intercept), the block is deterministic, not
      // transient. Retrying won't help — surface the response immediately.
      if (await responseLooksLikeHtml(res)) {
        return res;
      }

      // Retryable status: retry if attempts remain
      if (attempt < RETRY_CONFIG.maxRetries) {
        const asked = retryAfterMs(res);
        // A server that asks for a longer wait than a tool call should be
        // held for gets no second attempt: the caller sees its answer now.
        if (asked !== null && asked > RETRY_CONFIG.maxDelayMs) {
          return res;
        }
        await new Promise((r) => setTimeout(r, Math.max(asked ?? 0, retryDelay(attempt))));
        continue;
      }

      return res; // Final attempt: return whatever we got
    } catch (err) {
      clearTimeout(timeoutId);
      lastError = err instanceof Error ? err : new Error(String(err));

      // Judged on the error as fetch raised it, before the timeout message replaces it.
      const repeatable =
        mode === 'any' ||
        neverSent(lastError) ||
        (connectionReset(lastError) && Date.now() - startedAt < STALE_SOCKET_MS);

      // Make timeout errors more descriptive
      if (lastError.name === 'AbortError') {
        lastError = new Error(`Request timed out after ${timeout}ms`);
      }

      if (!repeatable) {
        // The server may have done the work. Sending it again could do it twice.
        throw lastError;
      }

      if (attempt < RETRY_CONFIG.maxRetries) {
        await new Promise((r) => setTimeout(r, retryDelay(attempt)));
        continue;
      }
    }
  }

  throw lastError || new Error('Request failed after retries');
}

/**
 * Peek at a response body without consuming it. Used to spot HTML
 * error pages (firewall/CDN/server intercepts) before retrying or
 * attempting JSON.parse.
 */
async function responseLooksLikeHtml(res: Response): Promise<boolean> {
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('text/html')) return true;
  try {
    const peek = (await res.clone().text()).trimStart().slice(0, 32).toLowerCase();
    return peek.startsWith('<!doctype') || peek.startsWith('<html');
  } catch {
    return false;
  }
}

/**
 * Read a response body as JSON, but if it's HTML (a firewall block, CDN
 * error page, or upstream-proxy intercept), throw a structured error that
 * names the blocking layer when possible. Replaces a bare `await res.json()`
 * which would otherwise throw an opaque "Unexpected token '<'..." parse error.
 *
 * Background: we lost ~5 weeks of CogmemAi memory in early 2026 because
 * NinjaFirewall returned HTML 403s that the client tried to JSON.parse,
 * threw a confusing parse error, and silently retried forever. This helper
 * is the cure — see SCOPE-v3.20.0.md for the full incident write-up.
 */
async function safeParseJson(res: Response, url: string): Promise<unknown> {
  const text = await res.text();
  const looksHtml =
    (res.headers.get('content-type') || '').includes('text/html') ||
    text.trimStart().slice(0, 32).toLowerCase().startsWith('<!doctype') ||
    text.trimStart().slice(0, 32).toLowerCase().startsWith('<html');

  if (looksHtml) {
    let blocker = 'an upstream proxy, CDN, or firewall';
    if (text.includes('NinjaFirewall')) blocker = 'NinjaFirewall (WAF)';
    else if (text.includes('Cloudflare')) blocker = 'Cloudflare';
    else if (text.includes('ModSecurity') || text.includes('Mod_Security')) blocker = 'ModSecurity';
    else if (text.includes('cPanel') || text.includes('LiteSpeed')) blocker = 'the web server';

    throw new Error(
      `CogmemAi backend returned HTML (HTTP ${res.status}) instead of JSON. ` +
      `Blocked by ${blocker}. URL: ${url}. ` +
      `If this persists, the request payload may contain content the WAF flags as XSS or code injection. ` +
      `For hifriendbot.com: verify /home/ganjacom/hifriendbot.com/.htninja exists and is not renamed to .bak. ` +
      `Otherwise report the URL + this message to support@hifriendbot.com or open an issue at github.com/hifriendbot/cogmemai-mcp.`
    );
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `CogmemAi backend returned non-JSON response (HTTP ${res.status}) from ${url}. ` +
      `First 200 chars: ${text.slice(0, 200)}`
    );
  }
}

/**
 * An answer that was not ok. `message` is what callers have always been given. `detail` is the
 * server's own words, also when they came in `message` instead of `error` (3.35.0).
 */
export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, data: unknown) {
    const { error, message } = data as { error?: string; message?: unknown };
    super(error || `HTTP ${status}`);
    this.status = status;
    this.detail = error || (typeof message === 'string' && message) || this.message;
  }
}

/**
 * Make an authenticated API request to the CogmemAi backend.
 *
 * `retry` says how far the request may be repeated (see RetryMode). Left out,
 * a GET is 'any' and every other method is 'unsent'.
 */
export async function api(
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
  body?: Record<string, unknown>,
  timeoutMs?: number,
  apiKeyOverride?: string,
  retry?: RetryMode
): Promise<unknown> {
  const url = `${API_BASE}${path}`;
  const key = apiKeyOverride || API_KEY;
  const mode: RetryMode = retry || (method === 'GET' ? 'any' : 'unsent');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': `CogmemAi-MCP/${VERSION}`,
  };

  if (key) {
    headers['Authorization'] = `Bearer ${key}`;
  }

  const options: RequestInit = { method, headers };

  if (body && method !== 'GET') {
    options.body = JSON.stringify(body);
  }

  // For GET with query params, append to URL
  if (body && method === 'GET') {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) {
      if (value !== undefined && value !== null && value !== '') {
        params.set(key, String(value));
      }
    }
    const qs = params.toString();
    if (qs) {
      const separator = url.includes('?') ? '&' : '?';
      const fullUrl = `${url}${separator}${qs}`;
      const res = await fetchWithRetry(fullUrl, { method, headers }, timeoutMs, mode);
      const data = await safeParseJson(res, fullUrl);
      if (!res.ok) {
        if (res.status === 402) {
          throw new Error(format402Error(data));
        }
        throw new ApiError(res.status, data);
      }
      return data;
    }
  }

  const res = await fetchWithRetry(url, options, timeoutMs, mode);
  const data = await safeParseJson(res, url);

  if (!res.ok) {
    // Surface x402 payment instructions clearly for 402 responses
    if (res.status === 402) {
      throw new Error(format402Error(data));
    }
    throw new ApiError(res.status, data);
  }

  return data;
}

/**
 * Format a 402 Payment Required response into a clear, actionable message.
 */
function format402Error(data: unknown): string {
  const d = data as {
    error?: string;
    verification_error?: string;
    accepts?: Array<{
      payTo?: string;
      maxAmountRequired?: string;
      network?: string;
      description?: string;
      extra?: { name?: string; token?: string };
    }>;
  };

  const parts: string[] = ['Payment Required — free tier limit reached.'];

  if (d.verification_error) {
    parts.push(`Verification error: ${d.verification_error}`);
  }

  if (d.accepts && d.accepts.length > 0) {
    parts.push('Pay with USDC on-chain to continue:');
    // Show unique payment options (deduplicate v1/v2 formats by payTo+network)
    const seen = new Set<string>();
    for (const opt of d.accepts) {
      const key = `${opt.payTo}-${opt.network}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const amount = opt.maxAmountRequired && opt.extra?.name
        ? `${Number(opt.maxAmountRequired) / 1e6} ${opt.extra.name}`
        : opt.description || 'see details';
      parts.push(`  • ${amount} on ${opt.network} → ${opt.payTo}`);
    }
    parts.push('Use AgentWallet pay_x402 tool or send USDC directly, then retry with X-PAYMENT header.');
  }

  parts.push('Or subscribe at https://hifriendbot.com/developer/ for unlimited access.');

  return parts.join('\n');
}
