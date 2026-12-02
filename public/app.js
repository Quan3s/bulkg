const $ = (id) => document.getElementById(id);

const els = {
  emails: $('emails'),
  proxies: $('proxies'),
  concurrency: $('concurrency'),
  retries: $('retries'),
  timeout: $('timeout'),
  emailCount: $('emailCount'),
  proxyCount: $('proxyCount'),
  startBtn: $('startBtn'),
  cancelBtn: $('cancelBtn'),
  clearBtn: $('clearBtn'),
  exportCsv: $('exportCsv'),
  exportJson: $('exportJson'),
  stats: $('stats'),
  progressBar: $('progressBar'),
  jobStatus: $('jobStatus'),
  jobMeta: $('jobMeta'),
  resultsBody: $('resultsBody'),
  emptyState: $('emptyState'),
  healthDot: $('healthDot'),
  healthText: $('healthText'),
};

const STATUS_ORDER = ['ALL', 'LIVE', 'VERIFY', 'DISABLED', 'UNREGISTERED', 'DIE'];
const EMPTY_COUNTS = {
  LIVE: 0,
  DIE: 0,
  VERIFY: 0,
  DISABLED: 0,
  UNREGISTERED: 0,
};

const state = {
  jobId: null,
  source: null,
  results: [],
  seen: new Set(),
  seq: new Map(),
  total: 0,
  completed: 0,
  status: 'idle',
  filter: 'ALL',
  counts: { ...EMPTY_COUNTS },
};

let rowQueue = [];
let flushTimer = null;
let statsFrame = null;
let toastTimer = null;

function escapeCsv(value) {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function tokenize(value) {
  return String(value || '')
    .split(/[\s,;]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function refreshCounts() {
  const emails = tokenize(els.emails.value);
  const uniqueEmails = new Set(emails.map((email) => email.toLowerCase()));
  els.emailCount.textContent = plural(uniqueEmails.size, 'address', 'addresses');

  const proxyLines = els.proxies.value
    .split(/\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  els.proxyCount.textContent = proxyLines.length ? plural(proxyLines.length, 'proxy', 'proxies') : 'direct';
}

function saveSettings() {
  try {
    localStorage.setItem(
      'gmail-checker:settings',
      JSON.stringify({
        emails: els.emails.value,
        proxies: els.proxies.value,
        concurrency: els.concurrency.value,
        retries: els.retries.value,
        timeout: els.timeout.value,
      })
    );
  } catch {
    // storage unavailable
  }
}

function restoreSettings() {
  try {
    const raw = localStorage.getItem('gmail-checker:settings');
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (typeof saved.emails === 'string') els.emails.value = saved.emails;
    if (typeof saved.proxies === 'string') els.proxies.value = saved.proxies;
    if (saved.concurrency) els.concurrency.value = saved.concurrency;
    if (saved.retries) els.retries.value = saved.retries;
    if (saved.timeout) els.timeout.value = saved.timeout;
  } catch {
    // ignore malformed storage
  }
}

function setRunning(running) {
  els.startBtn.disabled = running;
  els.cancelBtn.disabled = !running;
  els.exportCsv.disabled = !state.results.length;
  els.exportJson.disabled = !state.results.length;
}

function setJobStatus(status) {
  state.status = status;
  els.jobStatus.textContent = status;
  els.jobStatus.className = 'job-status';
  if (['running', 'queued', 'cancelling', 'done', 'cancelled'].includes(status)) {
    els.jobStatus.classList.add(status === 'queued' || status === 'cancelling' ? 'running' : status);
  }
}

function updateJobMeta() {
  const parts = [];
  if (state.total) parts.push(`${state.completed} / ${state.total}`);
  if (state.jobId) parts.push(state.jobId);
  els.jobMeta.textContent = parts.join(' · ');
}

function scheduleStats() {
  if (statsFrame) return;
  statsFrame = requestAnimationFrame(() => {
    statsFrame = null;
    renderStats();
  });
}

function renderStats() {
  els.stats.textContent = '';
  for (const status of STATUS_ORDER) {
    const count = status === 'ALL' ? state.results.length : state.counts[status] || 0;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chip' + (state.filter === status ? ' active' : '');
    button.dataset.status = status;

    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    const label = document.createElement('span');
    label.textContent = status;
    const value = document.createElement('span');
    value.className = 'n';
    value.textContent = String(count);

    button.append(swatch, label, value);
    button.addEventListener('click', () => {
      state.filter = state.filter === status ? 'ALL' : status;
      renderStats();
      renderTable();
    });
    els.stats.appendChild(button);
  }
}

function updateProgress(progress) {
  if (progress.total != null) state.total = progress.total;
  if (progress.completed != null) state.completed = progress.completed;
  if (progress.counts) state.counts = { ...state.counts, ...progress.counts };
  if (progress.id) state.jobId = progress.id;
  if (progress.status) setJobStatus(progress.status);

  const percent = state.total ? Math.min(100, Math.round((state.completed / state.total) * 100)) : 0;
  els.progressBar.style.width = `${percent}%`;
  updateJobMeta();
  scheduleStats();
}

function matchesFilter(result) {
  return state.filter === 'ALL' || result.status === state.filter;
}

function filteredResults() {
  return state.filter === 'ALL' ? state.results : state.results.filter(matchesFilter);
}

function buildRow(result, index) {
  const tr = document.createElement('tr');
  tr.dataset.status = result.status;

  const idx = document.createElement('td');
  idx.className = 'idx';
  idx.textContent = String(index);

  const email = document.createElement('td');
  email.className = 'email';
  email.textContent = result.email;
  email.title = result.email;

  const status = document.createElement('td');
  const pill = document.createElement('span');
  pill.className = `pill ${result.status}`;
  pill.textContent = result.status;
  status.appendChild(pill);

  const code = document.createElement('td');
  code.className = 'code';
  code.textContent = result.code ? String(result.code) : '—';

  const response = document.createElement('td');
  response.className = 'resp';
  response.textContent = result.response || '';
  response.title = result.response || '';

  const route = document.createElement('td');
  route.className = 'proxy';
  route.textContent = result.proxy || 'direct';
  route.title = result.proxy || 'direct';

  const ms = document.createElement('td');
  ms.className = 'ms';
  ms.textContent = result.ms ? String(result.ms) : '—';

  tr.append(idx, email, status, code, response, route, ms);
  return tr;
}

function updateEmptyState(visibleCount) {
  if (visibleCount > 0) {
    els.emptyState.hidden = true;
    return;
  }
  els.emptyState.hidden = false;
  els.emptyState.textContent = state.results.length
    ? 'No results match this filter.'
    : 'No results yet. Paste addresses and start a check.';
}

function renderTable() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  rowQueue = [];
  els.resultsBody.textContent = '';
  const list = filteredResults();
  const fragment = document.createDocumentFragment();
  for (const result of list) {
    fragment.appendChild(buildRow(result, (state.seq.get(result.email) ?? 0) + 1));
  }
  els.resultsBody.appendChild(fragment);
  updateEmptyState(list.length);
}

function flushRows() {
  flushTimer = null;
  if (!rowQueue.length) return;
  const fragment = document.createDocumentFragment();
  for (const result of rowQueue) {
    fragment.appendChild(buildRow(result, (state.seq.get(result.email) ?? 0) + 1));
  }
  rowQueue = [];
  els.resultsBody.appendChild(fragment);
  updateEmptyState(els.resultsBody.childElementCount);
}

function queueRow(result) {
  if (!matchesFilter(result)) return;
  rowQueue.push(result);
  if (!flushTimer) flushTimer = setTimeout(flushRows, 70);
}

function resetResults() {
  if (state.source) {
    state.source.close();
    state.source = null;
  }
  state.jobId = null;
  state.results = [];
  state.seen.clear();
  state.seq.clear();
  state.total = 0;
  state.completed = 0;
  state.filter = 'ALL';
  state.counts = { ...EMPTY_COUNTS };
  rowQueue = [];
  els.resultsBody.textContent = '';
  els.progressBar.style.width = '0%';
  els.emptyState.hidden = false;
  els.emptyState.textContent = 'No results yet. Paste addresses and start a check.';
  setJobStatus('idle');
  updateJobMeta();
  setRunning(false);
  renderStats();
}

function hydrate(job) {
  if (job.id && state.jobId && job.id !== state.jobId) return;
  if (job.id) state.jobId = job.id;
  state.total = job.total || 0;
  state.completed = job.completed || 0;
  state.counts = { ...EMPTY_COUNTS, ...(job.counts || {}) };

  state.results = [];
  state.seen.clear();
  state.seq.clear();
  for (const result of job.results || []) {
    if (state.seen.has(result.email)) continue;
    state.seen.add(result.email);
    state.seq.set(result.email, state.results.length);
    state.results.push(result);
  }

  if (job.status) setJobStatus(job.status);
  renderTable();
  updateProgress(job);
  setRunning(job.status === 'queued' || job.status === 'running' || job.status === 'cancelling');
  if (job.status === 'done' || job.status === 'cancelled') finishRun(job.status);
}

function appendResult(result) {
  if (state.seen.has(result.email)) return;
  state.seen.add(result.email);
  state.seq.set(result.email, state.results.length);
  state.results.push(result);
  queueRow(result);
  els.exportCsv.disabled = false;
  els.exportJson.disabled = false;
}

function finishRun(status) {
  setJobStatus(status || 'done');
  if (state.source) {
    state.source.close();
    state.source = null;
  }
  setRunning(false);
  els.cancelBtn.disabled = true;
  els.exportCsv.disabled = !state.results.length;
  els.exportJson.disabled = !state.results.length;
  updateJobMeta();
  if (state.status === 'done') {
    const summary = STATUS_ORDER.filter((key) => key !== 'ALL' && state.counts[key])
      .map((key) => `${key} ${state.counts[key]}`)
      .join(' · ');
    toast(summary || 'check finished');
  }
}

function connectStream(jobId) {
  if (state.source) state.source.close();
  const source = new EventSource(`/api/job/${encodeURIComponent(jobId)}/stream`);
  state.source = source;

  source.addEventListener('snapshot', (event) => {
    try {
      hydrate(JSON.parse(event.data));
    } catch {
      // malformed frame
    }
  });

  source.addEventListener('result', (event) => {
    try {
      appendResult(JSON.parse(event.data));
    } catch {
      // malformed frame
    }
  });

  source.addEventListener('progress', (event) => {
    try {
      updateProgress(JSON.parse(event.data));
    } catch {
      // malformed frame
    }
  });

  source.addEventListener('done', (event) => {
    try {
      const progress = JSON.parse(event.data);
      updateProgress(progress);
      finishRun(progress.status || 'done');
    } catch {
      finishRun('done');
    }
  });

  source.onerror = async () => {
    if (!state.jobId || state.status === 'done' || state.status === 'cancelled') {
      source.close();
      return;
    }
    try {
      const response = await fetch(`/api/job/${encodeURIComponent(state.jobId)}`);
      if (response.status === 404) {
        source.close();
        finishRun('cancelled');
        toast('job expired on the server', 'error');
      }
    } catch {
      // server unreachable; EventSource will retry
    }
  };
}

async function startCheck() {
  const emails = els.emails.value.trim();
  if (!emails) {
    toast('paste at least one address', 'error');
    els.emails.focus();
    return;
  }

  resetResults();
  setRunning(true);
  setJobStatus('queued');
  els.jobMeta.textContent = 'submitting…';

  const body = { emails, proxies: els.proxies.value };
  if (els.concurrency.value.trim()) body.concurrency = Number(els.concurrency.value);
  if (els.retries.value.trim()) body.retries = Number(els.retries.value);
  if (els.timeout.value.trim()) body.timeout = Number(els.timeout.value);

  try {
    const response = await fetch('/api/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);

    state.jobId = data.jobId;
    state.total = data.total;
    updateJobMeta();
    if (data.invalidProxies && data.invalidProxies.length) {
      toast(`${data.invalidProxies.length} proxy line(s) ignored`, 'error');
    }
    connectStream(data.jobId);
  } catch (error) {
    setRunning(false);
    setJobStatus('idle');
    updateJobMeta();
    toast(error.message || 'could not start the job', 'error');
  }
}

async function cancelCheck() {
  if (!state.jobId) return;
  els.cancelBtn.disabled = true;
  setJobStatus('cancelling');
  try {
    await fetch(`/api/job/${encodeURIComponent(state.jobId)}/cancel`, { method: 'POST' });
  } catch {
    toast('cancel request failed', 'error');
  }
}

async function clearResults() {
  const active = ['queued', 'running', 'cancelling'].includes(state.status);
  if (active && state.jobId) {
    try {
      await fetch(`/api/job/${encodeURIComponent(state.jobId)}/cancel`, { method: 'POST' });
    } catch {
      // server already gone
    }
  }
  resetResults();
}

function download(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function exportCsv() {
  if (!state.results.length) return;
  const header = ['email', 'status', 'code', 'enhanced', 'response', 'proxy', 'ms'];
  const lines = state.results.map((result) =>
    [result.email, result.status, result.code, result.enhanced, result.response, result.proxy, result.ms]
      .map(escapeCsv)
      .join(',')
  );
  download(`results-${timestamp()}.csv`, `${header.join(',')}\n${lines.join('\n')}\n`, 'text/csv');
}

function exportJson() {
  if (!state.results.length) return;
  download(`results-${timestamp()}.json`, JSON.stringify(state.results, null, 2), 'application/json');
}

function toast(message, kind = '') {
  document.querySelectorAll('.toast').forEach((node) => node.remove());
  if (toastTimer) clearTimeout(toastTimer);
  const node = document.createElement('div');
  node.className = `toast ${kind}`.trim();
  node.textContent = message;
  document.body.appendChild(node);
  requestAnimationFrame(() => node.classList.add('show'));
  toastTimer = setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => node.remove(), 250);
  }, 3200);
}

async function checkHealth() {
  try {
    const response = await fetch('/api/health');
    const data = await response.json();
    els.healthDot.className = 'dot ok';
    els.healthText.textContent = `api online · v${data.version}`;
  } catch {
    els.healthDot.className = 'dot bad';
    els.healthText.textContent = 'api offline';
  }
}

function bindEvents() {
  els.startBtn.addEventListener('click', startCheck);
  els.cancelBtn.addEventListener('click', cancelCheck);
  els.clearBtn.addEventListener('click', clearResults);
  els.exportCsv.addEventListener('click', exportCsv);
  els.exportJson.addEventListener('click', exportJson);

  for (const input of [els.emails, els.proxies, els.concurrency, els.retries, els.timeout]) {
    input.addEventListener('input', () => {
      refreshCounts();
      saveSettings();
    });
  }

  for (const textarea of [els.emails, els.proxies]) {
    textarea.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (!els.startBtn.disabled) startCheck();
      }
    });
  }
}

function init() {
  restoreSettings();
  refreshCounts();
  renderStats();
  updateJobMeta();
  bindEvents();
  checkHealth();
  setInterval(checkHealth, 30000);
}

init();
