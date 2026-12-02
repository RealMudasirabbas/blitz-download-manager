const $ = (s) => document.querySelector(s);

let downloads = [];
let selectedId = null;
let filter = 'all';
const rowEls = new Map();

const STATUS_LABEL = { downloading: 'Downloading', queued: 'Queued', paused: 'Paused', completed: 'Complete', error: 'Error', scheduled: 'Scheduled' };
const FILTERS = {
  all: () => true,
  active: (d) => d.status === 'downloading' || d.status === 'queued',
  unfinished: (d) => d.status !== 'completed',
  completed: (d) => d.status === 'completed',
  scheduled: (d) => d.status === 'scheduled',
};
/** Sidebar filter by key: a status group above, or "cat:Video" etc. for categories. */
const filterFn = (key) => (key.startsWith('cat:') ? (d) => d.category === key.slice(4) : FILTERS[key]);

function fmtBytes(n) {
  if (n == null) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? 2 : 1)} ${u[i]}`;
}
function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}
const pct = (d) => (d.progress != null ? d.progress * 100 : 0);
const sizeText = (d) => (d.size != null ? (d.sizeEstimated ? '~' : '') + fmtBytes(d.size) : d.downloaded ? fmtBytes(d.downloaded) : '');
const eta = (d) => (d.status === 'downloading' && d.size && d.speed > 0 ? (d.size - d.downloaded) / d.speed : null);
const extOf = (name) => {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name || '');
  return m ? m[1].toUpperCase() : 'FILE';
};

async function api(path, method = 'GET', body) {
  const res = await fetch('/api/' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || (data.errors || []).join('\n') || `HTTP ${res.status}`);
  return data;
}

// ---------- rendering ----------
function makeRow(d) {
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><div class="name"><span class="ext"></span><span class="fname"></span></div></td>
    <td class="num size"></td>
    <td><div class="bar"><div></div></div><div class="pct"></div></td>
    <td class="num speed"></td>
    <td class="num eta"></td>
    <td><span class="status"></span></td>`;
  tr.addEventListener('click', () => select(d.id));
  tr.addEventListener('dblclick', () => {
    const cur = downloads.find((x) => x.id === d.id);
    if (cur?.status === 'completed') api(`downloads/${d.id}/open`, 'POST', {});
    else if (cur && ['paused', 'error', 'scheduled'].includes(cur.status)) api(`downloads/${d.id}/resume`, 'POST', {});
  });
  return tr;
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

/** Copy text and show "Copied" on the button for a moment. */
async function copyWithFeedback(btn, text) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied ✓';
    btn.classList.add('done');
  } catch {
    btn.textContent = 'Copy failed';
  }
  setTimeout(() => {
    btn.textContent = 'Copy link';
    btn.classList.remove('done');
  }, 1500);
}

/** Short status for the list: includes joining tracks and checksum results. */
function statusText(d) {
  if (d.phase === 'joining') return 'Joining video + audio…';
  if (d.waitingForLink) return 'Waiting for new link…';
  if (d.awaitingConfirm && d.status !== 'completed') return 'Waiting for your OK (downloading)';
  if (d.status === 'error' && d.linkExpired) return 'Link expired';
  if (d.status === 'downloading') return d.activeConnections ? `Downloading (${d.activeConnections})` : 'Connecting…';
  if (d.status === 'completed' && d.verify) {
    return { checking: 'Verifying…', ok: 'Complete ✓ verified', mismatch: 'Complete ✗ checksum' }[d.verify.state];
  }
  return STATUS_LABEL[d.status];
}

/** Name to show before the server has told us the real one: the last part of the URL path. */
function displayName(d) {
  if (d.filename) return d.filename;
  try {
    return decodeURIComponent(new URL(d.url).pathname.split('/').filter(Boolean).pop() || d.url);
  } catch {
    return d.url;
  }
}

function updateRow(tr, d) {
  const name = displayName(d);
  tr.querySelector('.ext').textContent = extOf(name);
  tr.querySelector('.fname').textContent = name;
  tr.title = d.url;
  tr.querySelector('.size').textContent = sizeText(d);
  const p = pct(d);
  const bar = tr.querySelector('.bar');
  bar.className = 'bar' + (d.status === 'completed' ? ' done' : d.status === 'error' ? ' error' : '');
  bar.firstElementChild.style.width = p.toFixed(1) + '%';
  tr.querySelector('.pct').textContent = d.progress != null ? `${p.toFixed(1)}%  ·  ${fmtBytes(d.downloaded)}` : d.downloaded ? fmtBytes(d.downloaded) : '';
  tr.querySelector('.speed').textContent = d.status === 'downloading' ? fmtBytes(d.speed) + '/s' : '';
  tr.querySelector('.eta').textContent = fmtTime(eta(d));
  const st = tr.querySelector('.status');
  st.className = 'status ' + d.status;
  st.textContent = statusText(d);
  st.title = d.error || (d.verify?.state === 'mismatch' ? 'The checksum does not match: the file may be corrupted' : '');
  st.classList.toggle('bad-text', d.verify?.state === 'mismatch');
  st.classList.toggle('expired', d.status === 'error' && d.linkExpired);
  tr.classList.toggle('selected', d.id === selectedId);
}

function render() {
  const visible = downloads.filter(filterFn(filter)).sort((a, b) => b.createdAt - a.createdAt);
  const tbody = $('#rows');
  const keep = new Set(visible.map((d) => d.id));
  for (const [id, tr] of rowEls) if (!keep.has(id)) { tr.remove(); rowEls.delete(id); }
  visible.forEach((d, i) => {
    let tr = rowEls.get(d.id);
    if (!tr) { tr = makeRow(d); rowEls.set(d.id, tr); }
    updateRow(tr, d);
    if (tbody.children[i] !== tr) tbody.insertBefore(tr, tbody.children[i] || null);
  });
  $('#empty').classList.toggle('hidden', visible.length > 0);

  for (const btn of document.querySelectorAll('#filters button')) {
    btn.querySelector('span').textContent = downloads.filter(filterFn(btn.dataset.filter)).length || '';
  }

  if (selectedId && !downloads.some((d) => d.id === selectedId)) selectedId = null;
  const sel = downloads.find((d) => d.id === selectedId);
  $('#btn-resume').disabled = !sel || !['paused', 'error', 'scheduled'].includes(sel.status);
  $('#btn-resume').textContent = sel?.status === 'scheduled' ? 'Start now' : 'Resume';
  $('#btn-pause').disabled = !sel || !['downloading', 'queued'].includes(sel.status);
  $('#btn-delete').disabled = !sel;
  renderDetails(sel);

  const active = downloads.filter((d) => d.status === 'downloading');
  const total = active.reduce((a, d) => a + d.speed, 0);
  $('#sb-left').textContent = active.length ? `${active.length} downloading · ${fmtBytes(total)}/s` : 'Idle';
  $('#sb-right').textContent = `${downloads.filter((d) => d.status === 'completed').length} finished · ${downloads.length} total`;
}

function renderDetails(d) {
  const box = $('#details');
  if (!d) return box.classList.add('hidden');
  box.classList.remove('hidden');
  $('#d-name').textContent = displayName(d);
  // Long download links are noise: show where it comes from, copy the full link on request.
  $('#d-host').textContent = hostOf(d.url);
  $('#d-host').title = d.url;
  $('#d-open').disabled = d.status !== 'completed';

  const bar = $('#d-segbar');
  const total = d.size || 0;
  let html = '';
  if (d.status === 'completed') html = '<div class="seg" style="left:0;width:100%"></div>';
  else if (d.kind === 'hls') html = '';
  else if (total) {
    for (const [start, end, pos, active] of d.segments) {
      const left = (start / total) * 100;
      const w = ((pos - start) / total) * 100;
      if (w > 0) html += `<div class="seg${active ? ' active' : ''}" style="left:${left}%;width:${w}%"></div>`;
      if (start > 0) html += `<div class="cut" style="left:${left}%"></div>`;
    }
  }

  if (d.kind === 'hls' && d.status !== 'completed' && d.progress) {
    html = `<div class="seg${d.status === 'downloading' ? ' active' : ''}" style="left:0;width:${d.progress * 100}%"></div>`;
  }
  bar.innerHTML = html;

  const stats = [
    ['Status', statusText(d)],
    ['Downloaded', `${fmtBytes(d.downloaded)}${d.size != null ? ' of ' + sizeText(d) : ''}`],
    ['Speed', d.status === 'downloading' ? fmtBytes(d.speed) + '/s' : '–'],
    ['Time left', fmtTime(eta(d)) || '–'],
    ['Connections', d.status === 'downloading' ? `${d.activeConnections} / ${d.connections}` : String(d.connections)],
    ['Resume support', d.kind === 'hls' || d.resumable ? 'Yes' : d.kind === 'dash' || d.segments.length ? 'No' : '?'],
  ];
  if (d.hlsInfo) {
    const extra = [d.hlsInfo.resolution, d.hlsInfo.separateAudio ? 'video + separate audio' : ''].filter(Boolean).join(' · ');
    stats.push(['Video parts', `${d.hlsInfo.done} / ${d.hlsInfo.total}${extra ? ' · ' + extra : ''}`]);
  }
  if (d.kind === 'dash') stats.push(['Stream', 'DASH via FFmpeg (one connection)']);
  stats.push(['Saved to', d.filePath || d.dir]);
  const v = d.verify;
  const verifyLine = v
    ? `<span class="${v.state === 'ok' ? 'ok-text' : v.state === 'mismatch' ? 'bad-text' : ''}">${d.checksum.algo.toUpperCase()}: <b>${
        { checking: 'checking…', ok: '✓ matches', mismatch: '✗ does NOT match: the file may be corrupted' }[v.state]
      }</b></span>`
    : '';
  $('#d-stats').innerHTML =
    stats.map(([k, val]) => `<span>${k}: <b>${escapeHtml(val)}</b></span>`).join('') +
    verifyLine +
    (d.note ? `<span>Note: <b>${escapeHtml(d.note)}</b></span>` : '') +
    (d.error ? `<span class="err">Error: ${escapeHtml(d.error)}</span>` : '');
  $('#d-verify').classList.toggle('hidden', d.status !== 'completed');
  $('#d-refresh').classList.toggle('hidden', !['error', 'paused', 'downloading'].includes(d.status));
  $('#d-refresh').classList.toggle('primary', d.status === 'error' && d.linkExpired);
  if (dlgRefresh.open && refreshId === d.id) updateRefreshDialog(d);

  // per-download options (don't overwrite while the user is editing)
  const lim = $('#d-limit');
  if (document.activeElement !== lim) lim.value = d.speedLimit ? Math.round(d.speedLimit / 1024) : '';
  $('#d-oncomplete').value = d.onComplete || 'none';
}

function saveOptions() {
  if (!selectedId) return;
  const kb = Number($('#d-limit').value) || 0;
  run(api(`downloads/${selectedId}/options`, 'POST', { speedLimit: kb * 1024, onComplete: $('#d-oncomplete').value }));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function select(id) {
  selectedId = id;
  render();
}

// ---------- live updates ----------
function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => { downloads = JSON.parse(e.data); render(); };
  es.onerror = () => { $('#sb-left').textContent = 'Disconnected from Blitz, retrying…'; };
}
connect();

// ---------- actions ----------
const sel = () => downloads.find((d) => d.id === selectedId);
const run = (p) => p.catch((e) => alert(e.message));

$('#btn-resume').onclick = () => sel() && run(api(`downloads/${selectedId}/resume`, 'POST', {}));
$('#btn-pause').onclick = () => sel() && run(api(`downloads/${selectedId}/pause`, 'POST', {}));
$('#btn-resume-all').onclick = () => run(api('resume-all', 'POST', {}));
$('#btn-pause-all').onclick = () => run(api('pause-all', 'POST', {}));
$('#btn-clear').onclick = () => run(api('clear-completed', 'POST', {}));
$('#d-open').onclick = () => run(api(`downloads/${selectedId}/open`, 'POST', {}));
$('#d-folder').onclick = () => run(api(`downloads/${selectedId}/open-folder`, 'POST', {}));
// ---- Refresh link (IDM's "Refresh download address") ----
const dlgRefresh = $('#dlg-refresh');
let refreshId = null;
function updateRefreshDialog(d) {
  $('#rf-pct').textContent = d.progress != null ? `${Math.floor(d.progress * 100)}%` : 'where it stopped';
  $('#rf-waiting').classList.toggle('hidden', !d.waitingForLink);
  if (d.status === 'downloading' && !d.waitingForLink && dlgRefresh.dataset.armed) dlgRefresh.close(); // refreshed!
}
$('#d-refresh').onclick = () => {
  const d = sel();
  if (!d) return;
  refreshId = d.id;
  delete dlgRefresh.dataset.armed;
  $('#rf-url').value = '';
  $('#rf-error').textContent = '';
  updateRefreshDialog(d);
  dlgRefresh.showModal();
};
$('#rf-open').onclick = async () => {
  try {
    await api(`downloads/${refreshId}/refresh`, 'POST', { open: true });
    dlgRefresh.dataset.armed = '1';
  } catch (err) {
    $('#rf-error').textContent = err.message;
  }
};
$('#rf-use').onclick = async () => {
  const url = $('#rf-url').value.trim();
  if (!url) return;
  $('#rf-error').textContent = 'Checking the new link…';
  try {
    await api(`downloads/${refreshId}/refresh`, 'POST', { url });
    dlgRefresh.close();
  } catch (err) {
    $('#rf-error').textContent = err.message;
  }
};
// Closing the dialog keeps waiting (the user may be on the website); waiting ends by itself after 15 minutes.

$('#d-verify').addEventListener('submit', async (e) => {
  e.preventDefault();
  const value = $('#d-checksum').value.trim();
  if (!value || !selectedId) return;
  try {
    await api(`downloads/${selectedId}/verify`, 'POST', { checksum: value });
    $('#d-checksum').value = '';
  } catch (err) {
    alert(err.message);
  }
});

// Add dialog: show how many links a batch pattern makes while typing
const BATCH_TIP = $('#batch-hint').innerHTML;
let batchTimer = 0;
function updateBatchHint() {
  clearTimeout(batchTimer);
  batchTimer = setTimeout(async () => {
    const hint = $('#batch-hint');
    const lines = formAdd.urls.value.split(/\s+/).filter(Boolean);
    const patterned = lines.filter((l) => /\[(\d+-\d+(:\d+)?|[a-z]-[a-z])\]/i.test(l));
    if (!patterned.length) {
      hint.innerHTML = BATCH_TIP;
      hint.classList.remove('count');
      return;
    }
    let total = lines.length - patterned.length;
    let error = '';
    for (const l of patterned) {
      const r = await api(`batch-preview?url=${encodeURIComponent(l)}`).catch(() => ({ count: 0 }));
      total += r.count;
      if (r.error) error = r.error;
    }
    hint.textContent = error || `This adds ${total} download${total === 1 ? '' : 's'}.`;
    hint.classList.add('count');
  }, 250);
}

$('#d-copy').onclick = () => {
  const d = sel();
  if (d) copyWithFeedback($('#d-copy'), d.url);
};
$('#d-limit').addEventListener('change', saveOptions);
$('#d-oncomplete').addEventListener('change', saveOptions);

for (const btn of document.querySelectorAll('#filters button')) {
  btn.onclick = () => {
    filter = btn.dataset.filter;
    document.querySelectorAll('#filters button').forEach((b) => b.classList.toggle('active', b === btn));
    render();
  };
}

// delete
const dlgDel = $('#dlg-delete');
$('#btn-delete').onclick = () => {
  const d = sel();
  if (!d) return;
  $('#del-text').textContent = d.filename || d.url;
  $('#del-file').checked = false;
  $('#del-file').parentElement.classList.toggle('hidden', d.status !== 'completed');
  dlgDel.showModal();
};
dlgDel.addEventListener('close', () => {
  if (dlgDel.returnValue !== 'ok') return;
  run(api(`downloads/${selectedId}${$('#del-file').checked ? '?deleteFile=1' : ''}`, 'DELETE'));
});

// add
const dlgAdd = $('#dlg-add');
const formAdd = $('#form-add');
formAdd.urls.addEventListener('input', updateBatchHint);
function openAdd(prefill = '') {
  formAdd.reset();
  $('#add-error').textContent = '';
  formAdd.urls.value = prefill;
  api('settings').then((s) => { formAdd.connections.value = String(s.connections); }).catch(() => {});
  dlgAdd.showModal();
  formAdd.urls.focus();
  updateBatchHint();
}
$('#btn-add').onclick = () => openAdd();
formAdd.addEventListener('submit', async (e) => {
  const later = e.submitter?.value === 'later';
  if (e.submitter?.value !== 'ok' && !later) return;
  e.preventDefault();
  const f = new FormData(formAdd);
  try {
    const res = await api('downloads', 'POST', {
      urls: String(f.get('urls')).split(/\s+/).filter(Boolean),
      connections: Number(f.get('connections')),
      filename: f.get('filename') || undefined,
      dir: f.get('dir') || undefined,
      checksum: f.get('checksum') || undefined,
      later,
    });
    if (res.errors?.length) alert('Some links were skipped:\n' + res.errors.join('\n'));
    if (res.added[0]) selectedId = res.added[0].id;
    dlgAdd.close();
    // "Download later" needs the scheduler: if it's off, open it so the user can pick a time.
    if (later && !(await api('settings')).schedule.enabled) openScheduler('Turn the scheduler on and choose when "Download later" items should start.');
  } catch (err) {
    $('#add-error').textContent = err.message;
  }
});

// settings
const dlgSet = $('#dlg-settings');
const formSet = $('#form-settings');
$('#btn-settings').onclick = async () => {
  const s = await api('settings');
  formSet.downloadDir.value = s.downloadDir;
  formSet.maxConcurrent.value = s.maxConcurrent;
  formSet.connections.value = s.connections;
  formSet.speedLimit.value = s.speedLimit ? Math.round(s.speedLimit / 1024) : '';
  formSet.sortByType.checked = s.sortByType !== false;
  formSet.askBeforeDownload.checked = s.askBeforeDownload !== false;
  const sep = s.downloadDir.includes('\\') ? '\\' : '/';
  for (const cat of CATEGORY_NAMES) {
    const input = formSet.elements[`catdir-${cat}`];
    input.value = s.categoryDirs?.[cat] || '';
    input.placeholder = s.downloadDir.replace(/[\\/]+$/, '') + sep + cat;
  }
  dlgSet.showModal();
};
dlgSet.addEventListener('close', () => {
  if (dlgSet.returnValue !== 'ok') return;
  run(api('settings', 'PUT', {
    downloadDir: formSet.downloadDir.value,
    maxConcurrent: Number(formSet.maxConcurrent.value),
    connections: Number(formSet.connections.value),
    speedLimit: (Number(formSet.speedLimit.value) || 0) * 1024,
    sortByType: formSet.sortByType.checked,
    askBeforeDownload: formSet.askBeforeDownload.checked,
    categoryDirs: Object.fromEntries(CATEGORY_NAMES.map((c) => [c, formSet.elements[`catdir-${c}`].value.trim()])),
  }));
});

// scheduler
const dlgSched = $('#dlg-scheduler');
const formSched = $('#form-scheduler');
async function openScheduler(hint = '') {
  const { schedule: s } = await api('settings');
  formSched.enabled.checked = hint ? true : s.enabled;
  formSched.start.value = s.start;
  formSched.stop.value = s.stop;
  for (const box of formSched.querySelectorAll('[name=day]')) box.checked = s.days.includes(Number(box.value));
  const waiting = downloads.filter((d) => d.status === 'scheduled').length;
  $('#sched-hint').textContent =
    hint || `${waiting || 'No'} download${waiting === 1 ? ' is' : 's are'} waiting. Use "Download later" when adding a link to schedule it.`;
  dlgSched.showModal();
}
$('#btn-scheduler').onclick = () => openScheduler();
dlgSched.addEventListener('close', () => {
  if (dlgSched.returnValue !== 'ok') return;
  run(api('settings', 'PUT', {
    schedule: {
      enabled: formSched.enabled.checked,
      start: formSched.start.value,
      stop: formSched.stop.value,
      days: [...formSched.querySelectorAll('[name=day]:checked')].map((b) => Number(b.value)),
    },
  }));
});

// Settings: one folder field per type (IDM's per-category folders). Built before the
// folder-picker wiring below, which adds the Browse buttons' behaviour.
const CATEGORY_NAMES = ['Video', 'Music', 'Documents', 'Compressed', 'Programs', 'Images', 'Other'];
$('#catdirs').innerHTML = CATEGORY_NAMES.map(
  (c) => `<span>${c}</span><input name="catdir-${c}" spellcheck="false" /><button type="button" class="browse hidden" data-for="catdir-${c}">Browse…</button>`,
).join('');

// desktop app only: progress windows + native folder picker
if (window.blitz?.openProgress) {
  $('#d-progress').classList.remove('hidden');
  $('#d-progress').onclick = () => selectedId && window.blitz.openProgress(selectedId);
}
if (window.blitz?.pickFolder) {
  for (const btn of document.querySelectorAll('.browse')) {
    btn.classList.remove('hidden');
    btn.onclick = async () => {
      const input = btn.form.elements[btn.dataset.for];
      const dir = await window.blitz.pickFolder(input.value);
      if (dir) input.value = dir;
    };
  }
}

// keyboard + paste
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); openAdd(); }
  else if (e.key === 'Delete' && selectedId) $('#btn-delete').click();
  else if (e.key === ' ' && selectedId) {
    e.preventDefault();
    const d = sel();
    if (['downloading', 'queued'].includes(d.status)) $('#btn-pause').click();
    else $('#btn-resume').click();
  }
});
document.addEventListener('paste', (e) => {
  if (document.querySelector('dialog[open]')) return;
  const text = e.clipboardData.getData('text');
  if (/https?:\/\//i.test(text)) openAdd(text.trim());
});
