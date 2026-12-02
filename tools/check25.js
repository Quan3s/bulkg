#!/usr/bin/env node
/**
 * Proxy preflight for port 25.
 *
 * A proxy can be healthy on 80/443 and still refuse to CONNECT port 25. This
 * tool answers two questions per proxy:
 *   1. does the tunnel reach a Gmail MX on port 25 at all?
 *   2. if it does, what does Gmail say for a probe address?
 *
 * Stage 1 talks SMTP only as far as the banner, then QUIT.
 * Stage 2 runs a full RCPT probe through lib/smtp.js so the reply goes through
 * the same classifier the checker uses.
 *
 * Usage:
 *   node tools/check25.js --file proxies.txt
 *   node tools/check25.js "socks5://user:pass@1.2.3.4:1080"
 *   node tools/check25.js --direct
 *   node tools/check25.js --file proxies.txt --email sundar@gmail.com --json
 */

import fs from 'node:fs';
import dns from 'node:dns/promises';
import { parseProxy, openTunnel, formatProxy } from '../lib/proxy.js';
import { probeEmail } from '../lib/smtp.js';

const MX = 'gmail-smtp-in.l.google.com';
const ALT_MX = 'alt1.gmail-smtp-in.l.google.com';

function parseArgs(argv) {
  const options = {
    proxies: [],
    file: null,
    email: 'sundar@gmail.com',
    timeoutMs: 15000,
    concurrency: 4,
    direct: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file' || arg === '-f') {
      options.file = argv[++i];
    } else if (arg === '--email' || arg === '-e') {
      options.email = argv[++i];
    } else if (arg === '--timeout' || arg === '-t') {
      options.timeoutMs = Math.max(1000, Number(argv[++i]) || 15000);
    } else if (arg === '--concurrency' || arg === '-c') {
      options.concurrency = Math.max(1, Math.min(32, Number(argv[++i]) || 4));
    } else if (arg === '--direct') {
      options.direct = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (!arg.startsWith('-')) {
      options.proxies.push(arg);
    }
  }

  return options;
}

function usage() {
  console.log(`check25 - verify proxies can reach Gmail MX on TCP 25

Usage:
  node tools/check25.js --file proxies.txt [options]
  node tools/check25.js "socks5://user:pass@host:port" [options]
  node tools/check25.js --direct [options]

Options:
  -f, --file <path>       proxy list, one per line (# comments allowed)
  -e, --email <address>   probe address (default sundar@gmail.com)
  -t, --timeout <ms>      per-stage timeout (default 15000)
  -c, --concurrency <n>   parallel proxies (default 4, max 32)
      --direct            test the local connection, no proxy
      --json              machine-readable output
  -h, --help              this message
`);
}

function loadProxies(options) {
  const lines = [...options.proxies];
  if (options.file) {
    let content;
    try {
      content = fs.readFileSync(options.file, 'utf8');
    } catch (error) {
      console.error(`cannot read proxy file: ${error.message}`);
      process.exit(1);
    }
    lines.push(...content.split(/\r?\n/));
  }

  const parsed = [];
  const seen = new Set();
  let invalid = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const proxy = parseProxy(trimmed);
    if (!proxy) {
      invalid += 1;
      continue;
    }
    const key = `${proxy.scheme}|${proxy.host}|${proxy.port}|${proxy.username || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push(proxy);
  }

  if (invalid) console.error(`ignored ${invalid} invalid proxy line(s)`);
  return parsed;
}

/** Read one SMTP reply line from a raw socket. */
function readBanner(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('banner timeout'));
    }, timeoutMs);

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const match = buffer.match(/^([^\r\n]*)(?:\r\n|\n)/);
      if (match) {
        cleanup();
        resolve(match[1]);
      }
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('closed before banner'));
    };
    function cleanup() {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('end', onEnd);
    }

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
  });
}

async function stageBanner(proxy, timeoutMs) {
  const startedAt = Date.now();
  let socket;
  let tunneled = false;
  try {
    let target = MX;
    if (proxy) {
      try {
        const { address } = await dns.lookup(MX, { family: 4 });
        if (address) target = address;
      } catch {
        // fall back to the hostname
      }
    }
    socket = await openTunnel(proxy, target, 25, timeoutMs);
    tunneled = true;
    socket.setNoDelay(true);
    const banner = await readBanner(socket, timeoutMs);
    return { ok: banner.startsWith('220'), tunneled, banner, ms: Date.now() - startedAt };
  } catch (error) {
    const detail = describeError(error);
    return {
      ok: false,
      tunneled,
      banner: null,
      error: tunneled ? `tunnel opened but no SMTP banner (${detail})` : detail,
      ms: Date.now() - startedAt,
    };
  } finally {
    if (socket) {
      try {
        socket.write('QUIT\r\n');
      } catch {
        // already gone
      }
      socket.destroy();
    }
  }
}

async function stageRcpt(proxy, email, timeoutMs) {
  const startedAt = Date.now();
  try {
    const result = await probeEmail(email, { proxy, timeoutMs, hostOffset: 1 });
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error: describeError(error), ms: Date.now() - startedAt };
  }
}

function describeError(error) {
  if (!error) return 'unknown error';
  const code = error.code ? `${error.code}` : null;
  const message = error.message || String(error);
  return code && !message.includes(code) ? `${code}: ${message}` : message;
}

async function testProxy(proxy, options) {
  const label = proxy ? formatProxy(proxy) : 'direct';
  const banner = await stageBanner(proxy, options.timeoutMs);
  if (!banner.ok) {
    return {
      proxy: label,
      allows25: false,
      tunneled: banner.tunneled,
      banner: banner.banner,
      error: banner.error,
      ms: banner.ms,
    };
  }

  const rcpt = await stageRcpt(proxy, options.email, options.timeoutMs);
  return {
    proxy: label,
    allows25: true,
    banner: banner.banner,
    bannerMs: banner.ms,
    status: rcpt.ok ? rcpt.status : null,
    code: rcpt.ok ? rcpt.code : null,
    enhanced: rcpt.ok ? rcpt.enhanced : null,
    response: rcpt.ok ? rcpt.response : null,
    error: rcpt.ok ? null : rcpt.error,
    ms: rcpt.ms,
  };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function drain() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, drain));
  return results;
}

function pad(value, width) {
  const text = String(value ?? '');
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function printTable(results) {
  const rows = results.map((result) => ({
    proxy: pad(result.proxy, 30),
    port25: pad(result.allows25 ? 'OPEN' : 'BLOCK', 6),
    rcpt: pad(
      result.allows25 ? (result.status || `ERR ${result.error}`) : '-',
      12,
    ),
    code: pad(result.code ?? '-', 4),
    ms: `${result.ms ?? 0}ms`,
  }));

  console.log(`${pad('PROXY', 30)} ${pad('PORT25', 6)} ${pad('RCPT', 12)} ${pad('CODE', 4)} TIME`);
  console.log('-'.repeat(72));
  for (let i = 0; i < rows.length; i += 1) {
    console.log(`${rows[i].proxy} ${rows[i].port25} ${rows[i].rcpt} ${rows[i].code} ${rows[i].ms}`);
    const error = results[i].error;
    if (error) console.log(`    ${error}`);
  }
}

function printSummary(results, email) {
  const total = results.length;
  const open = results.filter((result) => result.allows25).length;
  const counts = new Map();
  for (const result of results) {
    const key = result.allows25 ? result.status || 'ERROR' : 'NO-PORT-25';
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  console.log('');
  console.log(`probed ${total} route(s) for ${email}`);
  console.log(`port 25 open: ${open}/${total}`);
  for (const [key, value] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${pad(key, 14)} ${value}`);
  }

  const tunneled = results.filter((result) => result.tunneled).length;

  if (total && open === 0 && tunneled > 0) {
    console.log('');
    console.log(`${tunneled}/${total} route(s) opened a tunnel but never delivered an SMTP`);
    console.log('banner. The proxy accepted CONNECT without relaying, or filters port 25');
    console.log('after the handshake. Not usable for SMTP.');
  } else if (total && open === 0) {
    console.log('');
    console.log('every route failed before the banner. That is the proxy/provider');
    console.log('blocking outbound TCP 25, not Gmail rejecting the address.');
  } else if (open && results.every((result) => !result.status)) {
    console.log('');
    console.log('port 25 opens but RCPT never completed. Check the error column;');
    console.log('a tunnel that dies mid-session usually means the proxy filters SMTP.');
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  let targets = null;
  if (options.direct) {
    targets = [null];
  } else {
    const proxies = loadProxies(options);
    if (!proxies.length) {
      usage();
      process.exitCode = 1;
      return;
    }
    targets = proxies;
  }

  if (!options.json) {
    console.log(`probing ${targets.length} route(s), concurrency ${options.concurrency}`);
    console.log('');
  }

  const results = await runPool(targets, options.concurrency, (proxy) => testProxy(proxy, options));

  if (options.json) {
    console.log(JSON.stringify({ email: options.email, results }, null, 2));
    return;
  }

  printTable(results);
  printSummary(results, options.email);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
