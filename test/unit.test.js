import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../lib/classify.js';
import { parseProxy } from '../lib/proxy.js';
import { probeEmail } from '../lib/smtp.js';
import { normalizeEmails, safeHostname, splitProxyLines } from '../lib/util.js';

const reply = (code, text) => ({ code, text, lines: [text] });

test('classify maps SMTP replies to checker statuses', () => {
  assert.equal(classify(reply(250, '250 2.1.5 OK')).status, 'LIVE');
  assert.equal(classify(reply(251, '251 2.1.5 User not local')).status, 'LIVE');
  assert.equal(classify(reply(452, '452 4.2.2 Mailbox full')).status, 'LIVE');

  assert.equal(classify(reply(550, '550 5.1.1 The email account that you tried to reach does not exist')).status, 'UNREGISTERED');
  assert.equal(classify(reply(550, '550 5.1.0 Address does not exist')).status, 'UNREGISTERED');
  assert.equal(classify(reply(550, '550 address does not exist')).status, 'UNREGISTERED');

  assert.equal(classify(reply(552, '552 5.2.2 The recipient inbox is out of storage space and inactive')).status, 'DISABLED');
  assert.equal(classify(reply(550, '550 5.2.1 The email account is disabled')).status, 'DISABLED');
  assert.equal(classify(reply(552, '552 out of storage space')).status, 'DISABLED');

  const throttle = classify(reply(550, '550 5.2.1 The user is receiving mail at a rate that prevents additional messages'));
  assert.equal(throttle.status, 'VERIFY');
  assert.equal(throttle.transient, true);

  const greylist = classify(reply(421, '421 4.7.0 Try again later'));
  assert.equal(greylist.status, 'VERIFY');
  assert.equal(greylist.transient, true);

  const blocked = classify(reply(550, '550 5.7.1 Message rejected for policy reasons'));
  assert.equal(blocked.status, 'VERIFY');
  assert.equal(blocked.transient, true);

  assert.equal(classify(reply(550, '550 5.3.0 Other permanent failure')).status, 'DIE');
  assert.equal(classify(reply(553, '553 5.1.3 Bad address syntax')).status, 'DIE');
});

test('classify records the enhanced status code', () => {
  assert.equal(classify(reply(550, '550-5.1.1 nope | 550 5.1.1 nope')).enhanced, '5.1.1');
  assert.equal(classify(reply(250, '250 2.1.5 OK')).enhanced, '2.1.5');
});

test('parseProxy accepts common list formats', () => {
  assert.deepEqual(parseProxy('1.2.3.4:8080'), {
    scheme: 'http', host: '1.2.3.4', port: 8080, username: null, password: null, raw: '1.2.3.4:8080',
  });
  assert.deepEqual(parseProxy('1.2.3.4:8080:user:pass'), {
    scheme: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pass', raw: '1.2.3.4:8080:user:pass',
  });
  assert.deepEqual(parseProxy('user:pass@1.2.3.4:8080'), {
    scheme: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pass', raw: 'user:pass@1.2.3.4:8080',
  });
  assert.deepEqual(parseProxy('socks5://user:pass@proxy.local:1080'), {
    scheme: 'socks5', host: 'proxy.local', port: 1080, username: 'user', password: 'pass', raw: 'socks5://user:pass@proxy.local:1080',
  });
  assert.deepEqual(parseProxy('[2001:db8::1]:1080'), {
    scheme: 'http', host: '2001:db8::1', port: 1080, username: null, password: null, raw: '[2001:db8::1]:1080',
  });
});

test('parseProxy rejects malformed entries', () => {
  assert.equal(parseProxy('nope'), null);
  assert.equal(parseProxy('host:99999'), null);
  assert.equal(parseProxy('ftp://host:21'), null);
  assert.equal(parseProxy('# comment'), null);
  assert.equal(parseProxy(''), null);
});

test('normalizeEmails lowercases, dedupes and flags syntax', () => {
  const entries = normalizeEmails('A@Gmail.com\na@gmail.com\n<bad>\nuser@example.com');
  assert.deepEqual(entries, [
    { email: 'a@gmail.com', valid: true },
    { email: 'bad', valid: false },
    { email: 'user@example.com', valid: true },
  ]);
});

test('splitProxyLines keeps a bad line intact', () => {
  assert.deepEqual(splitProxyLines('1.2.3.4:80\nnot a proxy,\n\nsocks5://h:1080'), [
    '1.2.3.4:80', 'not a proxy', 'socks5://h:1080',
  ]);
});

test('safeHostname blocks SMTP command injection', () => {
  assert.equal(safeHostname('mail.example.com', 'fallback'), 'mail.example.com');
  assert.equal(safeHostname('127.0.0.1', 'fallback'), '127.0.0.1');
  assert.equal(safeHostname('evil\r\nRCPT TO:<victim@example.com>', 'fallback'), 'fallback');
  assert.equal(safeHostname('bad host', 'fallback'), 'fallback');
  assert.equal(safeHostname('', 'fallback'), 'fallback');
});

test('probeEmail rejects injected addresses before connecting', async () => {
  await assert.rejects(probeEmail('a@gmail.com\r\nRCPT TO:<b@gmail.com>'), /invalid email address/);
  await assert.rejects(probeEmail('a b@gmail.com'), /invalid email address/);
});
