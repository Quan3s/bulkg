/**
 * Maps an SMTP RCPT TO reply to one of the five checker statuses.
 *
 * Gmail's inbound MX gives us a clean signal:
 *   250 / 251 / 252          -> mailbox exists
 *   550 5.1.0 / 5.1.1        -> no such recipient
 *   552 5.2.2 ("inactive")   -> mailbox exists but is disabled/inactive
 *   4xx                      -> transient; retry through another route
 *   550 5.2.1 (rate wording) -> mailbox exists but the sender is throttled
 */
export function classify(response) {
  const text = response.text || '';
  const code = response.code || 0;
  const match = text.match(/\b([245])\.(\d{1,3})\.(\d{1,3})\b/);
  const enhanced = match ? match[0] : null;
  const result = (status, transient = false) => ({ status, enhanced, transient });

  if (code === 250 || code === 251 || code === 252) return result('LIVE');

  // 452 4.2.2 is "mailbox full" — the mailbox still exists and is active.
  if (code === 452 && enhanced === '4.2.2') return result('LIVE');

  if (enhanced === '5.2.2') return result('DISABLED');
  if (enhanced === '5.2.1') {
    if (/disabled|suspended|inactive|deactivated/i.test(text)) return result('DISABLED');
    return result('VERIFY', true);
  }
  if (enhanced === '5.1.1' || enhanced === '5.1.0') return result('UNREGISTERED');

  if (enhanced && (enhanced.startsWith('5.7.') || enhanced.startsWith('5.4.'))) {
    return result('VERIFY', true);
  }

  if (code >= 400 && code < 500) return result('VERIFY', true);

  if (code >= 500) {
    if (/does not exist|no such (user|recipient|mailbox)|user unknown|unknown recipient/i.test(text)) {
      return result('UNREGISTERED');
    }
    if (/inactive|disabled|suspended|deactivated|out of storage|storage space/i.test(text)) {
      return result('DISABLED');
    }
    return result('DIE');
  }

  return result('VERIFY', true);
}
