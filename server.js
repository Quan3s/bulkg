import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from './lib/config.js';
import { splitProxyLines, parseIntInRange, httpError, normalizeEmails } from './lib/util.js';
import { parseProxy, formatProxy } from './lib/proxy.js';
import { probeEmail } from './lib/smtp.js';
import { createJob, getJob, getJobRecord, listJobs, cancelJob } from './lib/jobs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const STARTED_AT = Date.now();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(data);
}

function fail(res, status, message) {
  json(res, status, { ok: false, error: message });
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'Request body too large.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'Invalid JSON body.');
  }
}

function parseProxyList(input) {
  const lines = splitProxyLines(input);
  const proxies = [];
  const invalid = [];
  const seen = new Set();

  for (const line of lines) {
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

async function serveStatic(res, pathname) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(relative));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    fail(res, 403, 'Forbidden.');
    return;
  }
  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': pathname === '/' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(body);
  } catch {
    fail(res, 404, 'Not found.');
  }
}

function streamJob(req, res, job) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'access-control-allow-origin': '*',
  });

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('snapshot', getJob(job.id));

  if (job.status === 'done' || job.status === 'cancelled') {
    send('done', { ...getJob(job.id), results: undefined });
    res.end();
    return;
  }

  const onResult = (result) => send('result', result);
  const onProgress = (state) => send('progress', state);
  const onDone = (state) => {
    send('done', state);
    cleanup();
    res.end();
  };
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);

  function cleanup() {
    clearInterval(ping);
    job.emitter.off('result', onResult);
    job.emitter.off('progress', onProgress);
    job.emitter.off('done', onDone);
  }

  job.emitter.on('result', onResult);
  job.emitter.on('progress', onProgress);
  job.emitter.once('done', onDone);
  req.on('close', cleanup);
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    });
    res.end();
    return;
  }

  if (pathname === '/api/health' && req.method === 'GET') {
    json(res, 200, {
      ok: true,
      service: 'gmail-checker',
      version: CONFIG.version,
      uptimeMs: Date.now() - STARTED_AT,
      jobs: listJobs().length,
    });
    return;
  }

  if (pathname === '/api/jobs' && req.method === 'GET') {
    json(res, 200, { ok: true, jobs: listJobs() });
    return;
  }

  if (pathname === '/api/check' && req.method === 'POST') {
    const body = await readBody(req);
    const rawEmails = body.emails ?? body.email ?? body.list;
    if (!rawEmails) {
      fail(res, 400, 'Field "emails" is required.');
      return;
    }

    const { proxies, invalid } = parseProxyList(body.proxies);
    const job = createJob({
      emails: rawEmails,
      proxies,
      concurrency: body.concurrency ?? body.workers,
      retries: body.retries,
      timeoutMs: body.timeoutMs ?? body.timeout,
      helo: body.helo,
      mailFromDomain: body.mailFromDomain,
    });

    json(res, 202, {
      ok: true,
      jobId: job.id,
      total: job.entries.length,
      proxies: proxies.length,
      invalidProxies: invalid,
    });
    return;
  }

  if (pathname === '/api/check' && req.method === 'GET') {
    const rawEmail = (url.searchParams.get('email') || '').trim();
    if (!rawEmail) {
      fail(res, 400, 'Query parameter "email" is required.');
      return;
    }
    const parsed = normalizeEmails(rawEmail);
    if (parsed.length !== 1 || !parsed[0].valid) {
      fail(res, 400, 'Invalid email address.');
      return;
    }
    const email = parsed[0].email;
    const proxyParam = url.searchParams.get('proxy');
    const proxy = proxyParam ? parseProxy(proxyParam) : null;
    if (proxyParam && !proxy) {
      fail(res, 400, 'Invalid proxy format.');
      return;
    }
    const timeoutMs = parseIntInRange(url.searchParams.get('timeout'), 3000, 60000, CONFIG.defaultTimeoutMs);
    const startedAt = Date.now();
    try {
      const result = await probeEmail(email, {
        proxy,
        timeoutMs,
        helo: CONFIG.heloDomain,
        mailFromDomain: CONFIG.mailFromDomain,
      });
      json(res, 200, { ok: true, result });
    } catch (error) {
      json(res, 200, {
        ok: true,
        result: {
          email,
          status: error.permanent ? 'DIE' : 'VERIFY',
          code: 0,
          enhanced: null,
          response: error.message || String(error),
          ms: Date.now() - startedAt,
          proxy: formatProxy(proxy),
        },
      });
    }
    return;
  }

  const jobMatch = pathname.match(/^\/api\/job\/([a-f0-9]+)(\/stream|\/cancel)?$/);
  if (jobMatch) {
    const job = getJobRecord(jobMatch[1]);
    if (!job) {
      fail(res, 404, 'Job not found.');
      return;
    }
    const action = jobMatch[2];

    if (!action && req.method === 'GET') {
      json(res, 200, { ok: true, job: getJob(job.id) });
      return;
    }

    if (action === '/stream' && req.method === 'GET') {
      streamJob(req, res, job);
      return;
    }

    if (action === '/cancel' && req.method === 'POST') {
      cancelJob(job.id);
      json(res, 200, { ok: true, job: getJob(job.id) });
      return;
    }
  }

  if (pathname.startsWith('/api/')) {
    fail(res, 404, 'Unknown API route.');
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    await serveStatic(res, pathname);
    return;
  }

  fail(res, 405, 'Method not allowed.');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status = error.status || 500;
    if (status >= 500) console.error('[error]', error);
    fail(res, status, error.message || 'Internal server error.');
  });
});

server.on('error', (error) => {
  console.error(`[server] ${error.message}`);
  process.exitCode = 1;
});

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`gmail-checker v${CONFIG.version} listening on http://localhost:${CONFIG.port} (bound ${CONFIG.host})`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
