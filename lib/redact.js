/**
 * Mask credentials in the command text an audit record keeps.
 *
 * The record is a copy for reading back "what was blocked", so masking it cannot
 * change what actually runs. It matters because the log quotes the command
 * verbatim: `curl -H "Authorization: Bearer …"`, `psql postgres://user:pass@…`
 * and `export OPENAI_API_KEY=…` would otherwise sit in plain text on disk and be
 * rendered in the settings page.
 *
 * The rules are deliberately narrow: a miss leaves a secret visible, a false
 * positive only costs readability, so anything obviously shaped like a secret is
 * masked even when the command would still have been fine.
 *
 * @module dsh-shell-dcg/lib/redact
 */

/** Placeholder written in place of a secret. */
const MASK = '***'

const RULES = [
  // `Authorization: Bearer <token>` and the bare `Bearer <token>` form.
  [/\b(authorization\s*:\s*(?:bearer|basic|token)\s+)([^\s"']+)/gi, `$1${MASK}`],
  [/\b(bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi, `$1${MASK}`],
  // `NAME=value` / `NAME: value` where the name says it holds a secret.
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|passphrase)[A-Za-z0-9_-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    `$1$2${MASK}`,
  ],
  // Credentials embedded in a URL: `scheme://user:secret@host`.
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1$2:${MASK}@`],
  // GitHub, OpenAI, AWS and Slack token shapes, which need no name to recognise.
  [/\bsk-[A-Za-z0-9_-]{10,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  // Flags that carry a secret as the next argument.
  [/(--?(?:password|passwd|token|api[_-]?key|apikey|secret)\s+)(\S+)/gi, `$1${MASK}`],
]

/**
 * Mask the credentials in one command string.
 * @param text - the command, as the audit log would keep it.
 * @returns the same text with secret-looking spans replaced by `***`.
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  let masked = text
  for (const [pattern, replacement] of RULES) masked = masked.replace(pattern, replacement)
  return masked
}
