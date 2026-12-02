#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createJob, getJobRecord, cancelJob } from './lib/jobs.js';
import { parseProxy } from './lib/proxy.js';
import { CONFIG } from './lib/config.js';
import { splitList, splitProxyLines, escapeCsv, parseIntInRange } from './lib/util.js';

function usage(exitCode = 0) {
  const text = `
gmail-checker — browserless SMTP account checker

Usage:
  node cli.js [emails.txt] [options]
  cat emails.txt | node cli.js [options]
  node cli.js -e a@gmail.com -e b@gmail.com [options]

Options:
  -e, --email <address>      Add a target address (repeatable)
  -p, --proxies <file>       Proxy list file (one per line)
  -o, --out <file>           Write results (.json or .csv)
  -c, --concurrency <n>      Workers (default: auto)
  -r, --retries <n>          Retries per address (default: 2)
  -t, --timeout <ms>         Per-address timeout (default: ${CONFIG.defaultTimeoutMs})
      --helo <host>          EHLO hostname (default: ${CONFIG.heloDomain})
      --mail-from <domain>   MAIL FROM domain (default: ${CONFIG.mailFromDomain})
      --json                 Print a JSON array to stdout
  -h, --help                 Show this help

Statuses: LIVE, DIE, VERIFY, DISABLED, UNREGISTERED
`;
  console.log(text.trim());
  process.exit(exitCode);
}

function readFileIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const args = { emails: [], proxiesFile: null, out: null, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value == null) throw new Error(`missing value for ${arg}`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '-h':
      case '--help':
        usage(0);
        break;
      case '-e':
      case '--email':
        args.emails.push(next());
        break;
      case '-p':
      case '--proxies':
        args.proxiesFile = next();
        break;
      case '-o':
      case '--out':
        args.out = next();
        break;
      case '-c':
      case '--concurrency':
        args.concurrency = Number.parseInt(next(), 10);
        break;
      case '-r':
      case '--retries':
        args.retries = Number.parseInt(next(), 10);
        break;
      case '-t':
      case '--timeout':
        args.timeoutMs = Number.parseInt(next(), 10);
        break;
      case '--helo':
        args.helo = next();
        break;
      case '--mail-from':
        args.mailFromDomain = next();
        break;
      case '--json':
        args.json = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
        positional.push(arg);
    }
  }
  args.positional = positional;
  return args;
}

function collectEmails(args) {
  const chunks = [...args.emails];
  if (args.positional[0]) {
    const fromFile = readFileIfExists(args.positional[0]);
    if (!fromFile) {
      console.error(`cannot read email file: ${args.positional[0]}`);
      process.exit(1);
    }
    chunks.push(fromFile);
  }
  if (!process.stdin.isTTY && !args.positional[0]) {
    try {
      chunks.push(fs.readFileSync(0, 'utf8'));
    } catch {
      // stdin unavailable
    }
  }
  return splitList(chunks);
}

function collectProxies(file) {
  if (!file) return { proxies: [], invalid: [] };
  const raw = readFileIfExists(file);
  if (!raw) {
    console.error(`cannot read proxy file: ${file}`);
    process.exit(1);
  }
  const proxies = [];
  const invalid = [];
  const seen = new Set();
  for (const line of splitProxyLines(raw)) {
    const proxy = parseProxy(line);
    if (!proxy) {
      invalid.push(line);
      continue;
    }
    const key = `${proxy.scheme}|${proxy.host}|${proxy.port}|${proxy.username || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    proxies.push(proxy);
  }
  return { proxies, invalid };
}

function writeResults(file, results) {
  const extension = path.extname(file).toLowerCase();
  if (extension === '.json') {
    fs.writeFileSync(file, JSON.stringify(results, null, 2));
    return;
  }
  const header = ['email', 'status', 'code', 'enhanced', 'response', 'proxy', 'ms'];
  const rows = results.map((result) =>
    [result.email, result.status, result.code, result.enhanced, result.response, result.proxy, result.ms]
      .map(escapeCsv)
      .join(',')
  );
  fs.writeFileSync(file, `${header.join(',')}\n${rows.join('\n')}\n`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    usage(1);
    return;
  }

  const emails = collectEmails(args);
  if (!emails.length) {
    console.error('no target emails supplied');
    usage(1);
    return;
  }

  const { proxies, invalid } = collectProxies(args.proxiesFile);
  if (invalid.length) console.error(`ignored ${invalid.length} invalid proxy line(s)`);

  const job = createJob({
    emails,
    proxies,
    concurrency: args.concurrency,
    retries: parseIntInRange(args.retries, 0, 5, 2),
    timeoutMs: parseIntInRange(args.timeoutMs, 3000, 60000, CONFIG.defaultTimeoutMs),
    helo: args.helo,
    mailFromDomain: args.mailFromDomain,
  });

  const quiet = args.json || args.out;
  const record = getJobRecord(job.id);

  record.emitter.on('result', (result) => {
    if (quiet) return;
    const code = result.code ? String(result.code) : '—';
    console.log(`${result.status.padEnd(12)} ${result.email}  ${code}  ${result.proxy}`);
  });

  let lastLine = 0;
  record.emitter.on('progress', (state) => {
    if (!quiet || !process.stderr.isTTY) return;
    const now = Date.now();
    if (now - lastLine < 120 && state.completed < state.total) return;
    lastLine = now;
    const counts = Object.entries(state.counts)
      .filter(([, count]) => count > 0)
      .map(([status, count]) => `${status}:${count}`)
      .join(' ');
    process.stderr.write(`\r${state.completed}/${state.total}  ${counts || 'working'}   `);
  });

  const done = await new Promise((resolve) => {
    record.emitter.once('done', resolve);
    process.once('SIGINT', () => {
      cancelJob(job.id);
      record.emitter.once('done', resolve);
    });
  });

  if (process.stderr.isTTY) process.stderr.write('\n');

  const results = record.results;
  const summary = Object.entries(done.counts)
    .map(([status, count]) => `${status}=${count}`)
    .join('  ');

  if (args.out) {
    writeResults(args.out, results);
    console.error(`wrote ${results.length} result(s) to ${args.out}`);
    console.error(summary);
  } else if (args.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(`\n${summary}`);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
