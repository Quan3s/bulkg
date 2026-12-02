export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function splitList(input) {
  if (input == null) return [];
  if (Array.isArray(input)) return input.flatMap((value) => splitList(value));
  if (typeof input !== 'string') return [];
  return input
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Proxy lists are line/comma separated; spaces may appear around entries but not inside them. */
export function splitProxyLines(input) {
  if (input == null) return [];
  if (Array.isArray(input)) return input.flatMap((value) => splitProxyLines(value));
  if (typeof input !== 'string') return [];
  return input
    .split(/[\r\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function normalizeEmails(input) {
  const seen = new Set();
  const out = [];
  for (const raw of splitList(input)) {
    const email = raw.replace(/^<|>$/g, '').trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push({ email, valid: email.length <= 254 && EMAIL_RE.test(email) });
  }
  return out;
}

export function parseIntInRange(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Hostnames passed to EHLO/MAIL FROM must not be able to carry SMTP commands. */
export function safeHostname(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(text) ? text : fallback;
}

export function escapeCsv(value) {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
