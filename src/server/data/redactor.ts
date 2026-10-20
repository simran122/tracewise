/** Replaced text shows what was removed, never the value. */
const MASK = "[redacted]";

/** Shapes that carry credentials even when we don't know the exact value. */
const PATTERNS: readonly (readonly [RegExp, string])[] = [
  // scheme://user:password@host → scheme://[redacted]@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${MASK}@`],
  // user:password@host without a scheme (ssh-style, log lines) → [redacted]@host
  [/(^|[\s"'(=])[\w.-]+:[^\s/@:]+@(?=[\w.-]+)/g, `$1${MASK}@`],
  // password=…, pwd: …, secret=…, token=…, apikey=…
  [
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
    `$1$2${MASK}`,
  ],
  // Bearer / Basic authorization values
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${MASK}`],
  // Private key blocks
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, MASK],
];

/**
 * Scrubs every result before it reaches an agent: the exact secret values of the run's data sources, plus common
 * credential shapes (PLAN §9.5 step 5). Defence in depth: connectors also never echo connection details.
 */
export class Redactor {
  private readonly values: readonly string[];

  constructor(secretValues: readonly string[]) {
    // Longest first, so a password inside a connection string is not left half-replaced. Tiny values are skipped
    // (they would mask ordinary words); the patterns still catch their usual contexts.
    this.values = [...new Set(secretValues.filter((v) => v.length >= 6))].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    let out = text;
    for (const value of this.values) out = out.split(value).join(MASK);
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  }
}

const REDACTED = "[REDACTED]";

/**
 * Scrubs secrets (a token, a password) wherever they come back: raw, URL-encoded, form-encoded or JSON-escaped (an
 * API echoing a request, an answer serialised for the agent).
 */
export const tokenScrubber = (...tokens: readonly string[]): ((text: string) => string) => (text) =>
  tokens
    .filter((token) => token !== "")
    .flatMap((token) => [
      token,
      encodeURIComponent(token),
      new URLSearchParams({ t: token }).toString().slice(2),
      JSON.stringify(token).slice(1, -1),
    ])
    // Longest first, so an encoded form isn't left half-replaced by a shorter one.
    .sort((a, b) => b.length - a.length)
    .reduce((out, form) => out.replaceAll(form, REDACTED), text);
