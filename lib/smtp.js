import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { openTunnel, formatProxy } from './proxy.js';
import { SocketReader } from './socket.js';
import { classify } from './classify.js';
import { safeHostname } from './util.js';

const GMAIL_MX = [
  'gmail-smtp-in.l.google.com',
  'alt1.gmail-smtp-in.l.google.com',
  'alt2.gmail-smtp-in.l.google.com',
  'alt3.gmail-smtp-in.l.google.com',
  'alt4.gmail-smtp-in.l.google.com',
];

const mxCache = new Map();

async function resolveHosts(domain) {
  if (domain === 'gmail.com' || domain === 'googlemail.com') return GMAIL_MX;
  if (mxCache.has(domain)) return mxCache.get(domain);

  let hosts = [];
  try {
    const records = await dns.resolveMx(domain);
    hosts = records
      .sort((a, b) => a.priority - b.priority)
      .map((record) => record.exchange.replace(/\.$/, ''))
      .filter(Boolean);
  } catch {
    hosts = [];
  }

  if (!hosts.length) {
    const error = new Error(`no MX records for ${domain}`);
    error.permanent = true;
    throw error;
  }

  mxCache.set(domain, hosts);
  return hosts;
}

function firstLine(response) {
  return response.lines[0] || `SMTP ${response.code}`;
}

/**
 * Many proxies have broken or filtered DNS: CONNECT to a hostname hangs while
 * CONNECT to the same address by IP succeeds. Resolve the MX locally whenever a
 * proxy is involved so the tunnel only has to carry the connection.
 */
async function tunnelTarget(host, proxy, resolveLocally) {
  if (!proxy || !resolveLocally) return host;
  try {
    const { address } = await dns.lookup(host, { family: 4 });
    return address || host;
  } catch {
    return host;
  }
}

function writeLine(socket, line) {
  return new Promise((resolve, reject) => {
    try {
      socket.write(line, () => resolve());
    } catch (error) {
      reject(error);
    }
  });
}

async function readResponse(reader, timeoutMs) {
  const lines = [];
  for (let index = 0; index < 200; index += 1) {
    const raw = await reader.readUntil('\n', timeoutMs);
    const line = raw.toString('utf8').replace(/\r?\n$/, '');
    if (!line) continue;
    lines.push(line);
    if (line.length < 4 || line[3] !== '-') {
      return { code: Number.parseInt(line.slice(0, 3), 10) || 0, lines, text: lines.join('\n') };
    }
  }
  throw new Error('SMTP response too long');
}

function randomMailFrom(domain) {
  return `verify.${crypto.randomBytes(6).toString('hex')}@${domain}`;
}

/**
 * Verifies one address against its domain's inbound MX (Gmail MX for Gmail).
 * Opens a session, sends EHLO, MAIL FROM and RCPT TO, then QUITs before DATA.
 * No message is ever sent.
 */
export async function probeEmail(email, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 15000;
  const proxy = options.proxy ?? null;
  const target = String(email || '').trim();
  const at = target.lastIndexOf('@');
  const valid =
    target.length <= 254 &&
    at > 0 &&
    at === target.indexOf('@') &&
    target.slice(at + 1).includes('.') &&
    !/[\s<>]/.test(target);

  if (!valid) {
    const error = new Error('invalid email address');
    error.permanent = true;
    throw error;
  }

  const helo = safeHostname(options.helo, 'mail.example.com');
  const mailFromDomain = safeHostname(options.mailFromDomain, 'example.com');
  const domain = target.slice(target.lastIndexOf('@') + 1).toLowerCase();
  const hosts = await resolveHosts(domain);
  const host = hosts[Math.abs(options.hostOffset ?? 0) % hosts.length];
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(500, deadline - Date.now());

  let socket;
  try {
    const connectHost = await tunnelTarget(host, proxy, options.resolveLocally !== false);
    socket = await openTunnel(proxy, connectHost, 25, Math.min(timeoutMs, 20000));
    socket.setNoDelay(true);
    const reader = new SocketReader(socket);

    try {
      const greeting = await readResponse(reader, remaining());
      if (greeting.code !== 220) {
        throw new Error(`greeting ${greeting.code}: ${firstLine(greeting)}`);
      }

      await writeLine(socket, `EHLO ${helo}\r\n`);
      let hello = await readResponse(reader, remaining());
      if (hello.code !== 250) {
        await writeLine(socket, `HELO ${helo}\r\n`);
        hello = await readResponse(reader, remaining());
        if (hello.code !== 250) {
          throw new Error(`EHLO/HELO ${hello.code}: ${firstLine(hello)}`);
        }
      }

      const sender = randomMailFrom(mailFromDomain);
      await writeLine(socket, `MAIL FROM:<${sender}>\r\n`);
      const mail = await readResponse(reader, remaining());
      if (mail.code !== 250) {
        throw new Error(`MAIL FROM ${mail.code}: ${firstLine(mail)}`);
      }

      await writeLine(socket, `RCPT TO:<${target}>\r\n`);
      const rcpt = await readResponse(reader, remaining());
      const classification = classify(rcpt);

      return {
        email: target,
        status: classification.status,
        code: rcpt.code,
        enhanced: classification.enhanced,
        response: rcpt.lines.join(' | '),
        transient: classification.transient,
        ms: Date.now() - startedAt,
        proxy: formatProxy(proxy),
      };
    } finally {
      try {
        socket.write('QUIT\r\n');
      } catch {
        // socket already gone
      }
      reader.dispose();
    }
  } catch (error) {
    if (socket) socket.destroy();
    throw error;
  }
}
