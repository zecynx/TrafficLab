/**
 * Whitelist a post-login redirect target.
 *
 * Only a same-origin absolute path is safe. We reject:
 *   - protocol-relative `//host` (off-origin authority),
 *   - backslash-smuggled values like `/\host` — the WHATWG URL parser
 *     normalizes `\` to `/` for special schemes, turning `/\host` into
 *     `//host` (protocol-relative off-origin),
 *   - whitespace, which the parser also normalizes or rejects.
 *
 * Anything else falls back to `/`.
 */
export function sanitizeRedirect(value: unknown): string {
  if (typeof value !== "string") return "/";
  if (!/^\/(?!\/|\\)[^\\\s]*$/.test(value)) return "/";
  return value;
}
