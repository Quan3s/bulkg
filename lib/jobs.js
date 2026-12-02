import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CONFIG } from './config.js';
import { probeEmail } from './smtp.js';
import { formatProxy } from './proxy.js';
import { normalizeEmails, parseIntInRange, sleep, httpError, safeHostname } from './util.js';

export const STATUSES = Object.freeze(['LIVE', 'DIE', 'VERIFY', 'DISABLED', 'UNREGISTERED']);

const jobs = new Map();
const order = [];

function blankCounts() {
  return Object.fromEntries(STATUSES.map((status) => [status, 0]));
}

function progress(job) {
  return {
    id: job.id,
    status: job.status,
    total: job.entries.length,
    completed: job.completed,
    counts: { ...job.counts },
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function emitProgress(job) {
  job.emitter.emit('progress', progress(job));
}

function record(job, result) {
  job.completed += 1;
  job.results.push(result);
  if (job.counts[result.status] != null) job.counts[result.status] += 1;
  job.emitter.emit('result', result);
  emitProgress(job);
}

function finish(job, error) {
  if (job.status === 'done' || job.status === 'cancelled') return;
  job.status = job.cancelling ? 'cancelled' : 'done';
  job.finishedAt = Date.now();
  if (error) job.error = error.message || String(error);
  emitProgress(job);
  job.emitter.emit('done', { ...progress(job), error: job.error || null });
}

async function attempt(job, email, pickProxy) {
  const { retries, timeoutMs, helo, mailFromDomain } = job.options;
  let last = null;

  for (let trial = 0; trial <= retries; trial += 1) {
    if (job.cancelling) return last;
    const proxy = pickProxy();

    try {
      const result = await probeEmail(email, {
        proxy,
        timeoutMs,
        helo,
        mailFromDomain,
        hostOffset: trial,
      });
      last = result;
      if (!result.transient) return result;
    } catch (error) {
      if (error && error.permanent) {
        return {
          email,
          status: 'DIE',
          code: 0,
          enhanced: null,
          response: error.message,
          transient: false,
          ms: 0,
          proxy: formatProxy(proxy),
        };
      }
      last = {
        email,
        status: 'VERIFY',
        code: 0,
        enhanced: null,
        response: `connection error: ${error.message || error}`,
        transient: true,
        ms: 0,
        proxy: formatProxy(proxy),
      };
    }

    if (trial < retries && !job.cancelling) {
      await sleep(300 + trial * 300 + Math.floor(Math.random() * 250));
    }
  }

  return last;
}

async function runJob(job) {
  if (job.cancelling) {
    finish(job);
    return;
  }
  job.status = 'running';
  job.startedAt = Date.now();
  emitProgress(job);

  const tasks = [];
  for (const entry of job.entries) {
    if (entry.valid) {
      tasks.push(entry.email);
    } else {
      record(job, {
        email: entry.email,
        status: 'DIE',
        code: 0,
        enhanced: null,
        response: 'invalid email syntax',
        transient: false,
        ms: 0,
        proxy: 'none',
      });
    }
  }

  let cursor = 0;
  let proxyCursor = 0;
  const pickProxy = () => (job.proxies.length ? job.proxies[proxyCursor++ % job.proxies.length] : null);
  const workerCount = Math.max(1, Math.min(job.options.concurrency, tasks.length || 1));

  const workers = [];
  for (let worker = 0; worker < workerCount; worker += 1) {
    workers.push(
      (async () => {
        for (;;) {
          if (job.cancelling) return;
          const index = cursor;
          cursor += 1;
          if (index >= tasks.length) return;
          const result = await attempt(job, tasks[index], pickProxy);
          if (result) record(job, result);
        }
      })()
    );
  }

  await Promise.all(workers);
  finish(job);
}

export function createJob(input) {
  const entries = normalizeEmails(input.emails);
  if (!entries.length) throw httpError(400, 'No email addresses provided.');
  if (entries.length > CONFIG.maxEmailsPerJob) {
    throw httpError(413, `Too many emails (max ${CONFIG.maxEmailsPerJob} per job).`);
  }

  const proxies = (input.proxies || []).slice(0, CONFIG.maxProxies);
  const defaultConcurrency = proxies.length ? Math.min(proxies.length, 16) : 4;
  const concurrency = parseIntInRange(input.concurrency, 1, 64, defaultConcurrency);

  const job = {
    id: crypto.randomBytes(8).toString('hex'),
    status: 'queued',
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    cancelling: false,
    error: null,
    entries,
    proxies,
    options: {
      concurrency: Math.max(1, Math.min(concurrency, entries.length)),
      retries: parseIntInRange(input.retries, 0, 5, 2),
      timeoutMs: parseIntInRange(input.timeoutMs, 3000, 60000, CONFIG.defaultTimeoutMs),
      helo: safeHostname(input.helo, CONFIG.heloDomain),
      mailFromDomain: safeHostname(input.mailFromDomain, CONFIG.mailFromDomain),
    },
    results: [],
    counts: blankCounts(),
    completed: 0,
    emitter: new EventEmitter(),
  };
  job.emitter.setMaxListeners(0);

  jobs.set(job.id, job);
  order.push(job.id);

  while (order.length > CONFIG.maxJobs) {
    const oldest = order[0];
    const oldJob = jobs.get(oldest);
    if (oldJob && (oldJob.status === 'done' || oldJob.status === 'cancelled')) {
      jobs.delete(oldest);
      order.shift();
    } else {
      break;
    }
  }

  queueMicrotask(() => {
    runJob(job).catch((error) => finish(job, error));
  });

  return job;
}

export function getJobRecord(id) {
  return jobs.get(id) || null;
}

export function getJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  return {
    ...progress(job),
    options: job.options,
    proxies: job.proxies.map(formatProxy),
    results: job.results,
    error: job.error,
  };
}

export function listJobs() {
  return order
    .slice()
    .reverse()
    .map((id) => {
      const job = jobs.get(id);
      return job ? progress(job) : null;
    })
    .filter(Boolean);
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === 'done' || job.status === 'cancelled') return job;
  job.cancelling = true;
  if (job.status === 'queued') {
    finish(job);
  } else {
    job.status = 'cancelling';
    emitProgress(job);
  }
  return job;
}
