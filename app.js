import * as db from './db.js';
import { correct, distil, transcribe, DEFAULT_MODEL, MODELS, TranscriptionError } from './gemini.js';
import * as github from './github.js';
import { Recorder } from './recorder.js';
import { narrate, NARRATOR, sampleVoice, SCRIPT_VERSION, toWav, VOICES } from './narrate.js';
import { keepAwake } from './wake.js';
import { ACCEPT, readFiles } from './import.js';
import { audioExt, dayKey, dayLabel, escapeHtml, fileStem, fmtClock, fmtDuration, isReadable, longDate, renderMarkdown, shortDate, timeLabel, toLocalInput } from './util.js';

const $ = (sel, root = document) => root.querySelector(sel);

// ---------------------------------------------------------------- settings

const SETTINGS_KEY = 'mm.settings';
const DEFAULTS = { geminiKey: '', model: DEFAULT_MODEL, vocabulary: '', narratorVoice: NARRATOR, githubRepo: 'pienaaranker/journal', githubToken: '', githubFolder: 'journal' };

function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
}
let settings = loadSettings();

function saveSettings(next) {
  settings = { ...settings, ...next };
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode */ }
}

function githubConfig(s = settings) {
  const repo = s.githubRepo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$|\/$/g, '');
  if (!s.githubToken.trim() || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  return { token: s.githubToken.trim(), repo, folder: s.githubFolder.trim().replace(/^\/+|\/+$/g, '') };
}

// ---------------------------------------------------------------- small UI helpers

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

function confirmDialog(text, okLabel = 'OK', danger = false) {
  const dlg = $('#confirm');
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = okLabel;
  $('#confirm-ok').classList.toggle('danger', danger);
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

// ---------------------------------------------------------------- recording

const recordBtn = $('#record');
const halo = $('.record-wrap');
const recorder = new Recorder({ onLevel: (l) => halo.style.setProperty('--level', l.toFixed(3)) });
let recState = 'idle'; // idle | starting | recording | paused
let tick;

function updateRecorderUI() {
  const active = recState === 'recording' || recState === 'paused';
  document.body.dataset.rec = recState;
  recordBtn.setAttribute('aria-label', active ? 'Finish and save' : 'Start recording');
  recordBtn.disabled = recState === 'starting';
  $('#rec-actions').hidden = !active;
  $('#pause').textContent = recState === 'paused' ? 'Resume' : 'Pause';
  $('#hint').textContent = {
    idle: 'Tap to begin', starting: 'Listening…', recording: 'Tap to finish', paused: 'Paused',
  }[recState];
  if (!active) $('#timer').textContent = '00:00';
}

async function startRecording() {
  recState = 'starting';
  updateRecorderUI();
  try {
    await recorder.start();
  } catch (err) {
    recState = 'idle';
    updateRecorderUI();
    toast(err.name === 'NotAllowedError' ? 'Microphone access is blocked. Allow it in your browser settings.'
      : err.name === 'NotFoundError' ? 'No microphone found.'
      : `Could not start recording: ${err.message}`);
    return;
  }
  recState = 'recording';
  updateRecorderUI();
  tick = setInterval(() => { $('#timer').textContent = fmtClock(recorder.elapsed()); }, 250);
  navigator.storage?.persist?.().catch(() => {});
}

async function finishRecording() {
  clearInterval(tick);
  const startedAt = recorder.startedAt;
  const { blob, mimeType, duration } = await recorder.stop();
  recState = 'idle';
  updateRecorderUI();
  if (duration < 1.5 || !blob.size) {
    toast('That was very short, so nothing was saved.');
    return;
  }
  await db.putEntry({
    id: crypto.randomUUID(),
    createdAt: startedAt,
    duration,
    mimeType,
    audio: blob,
    status: 'pending',
    title: '',
    transcript: '',
    rev: 0,
  });
  await renderList();
  processQueue();
}

recordBtn.addEventListener('click', () => {
  if (recState === 'idle') startRecording();
  else if (recState === 'recording' || recState === 'paused') finishRecording();
});

$('#pause').addEventListener('click', () => {
  if (recState === 'recording') { recorder.pause(); recState = 'paused'; }
  else if (recState === 'paused') { recorder.resume(); recState = 'recording'; }
  updateRecorderUI();
});

$('#discard').addEventListener('click', async () => {
  const wasRecording = recState === 'recording';
  if (wasRecording) recorder.pause();
  if (await confirmDialog('Let this one go? The recording will not be saved.', 'Discard', true)) {
    clearInterval(tick);
    recorder.cancel();
    recState = 'idle';
  } else if (wasRecording) {
    recorder.resume();
  }
  updateRecorderUI();
});

window.addEventListener('beforeunload', (e) => {
  if (recState === 'recording' || recState === 'paused') e.preventDefault();
});

// ---------------------------------------------------------------- importing recordings

const importInput = $('#import-input');
importInput.accept = ACCEPT;
$('#import-btn').addEventListener('click', () => importInput.click());

importInput.addEventListener('change', async () => {
  const files = [...importInput.files];
  importInput.value = '';
  if (!files.length) return;

  const items = await readFiles(files);
  const existing = new Map((await db.allEntries()).filter((e) => e.source).map((e) => [`${e.source.name}|${e.source.size}`, e]));
  const seen = new Set();
  for (const item of items) {
    const key = `${item.name}|${item.size}`;
    const old = existing.get(key);
    if (item.error) continue;
    if (seen.has(key)) item.error = 'Picked twice';
    // Importing a recording again is how you bring back audio this device can no longer read.
    else if (old) {
      if (old.audioLost || !(await isReadable(old.audio))) item.replaces = old.id;
      else item.error = 'Already in your journal';
    }
    seen.add(key);
  }
  if (!(await importDialog(items))) return;

  const added = items.filter((i) => !i.error);
  for (const item of added) {
    if (item.replaces) {
      await replaceAudio(item.replaces, item);
      continue;
    }
    await db.putEntry({
      id: crypto.randomUUID(),
      createdAt: item.createdAt,
      duration: item.duration,
      mimeType: item.mimeType,
      audio: item.blob,
      status: 'pending',
      title: '',
      transcript: '',
      rev: 0,
      source: { name: item.name, size: item.size },
    });
  }
  navigator.storage?.persist?.().catch(() => {});
  toast(added.length === 1 ? 'Added to your journal.' : `Added ${added.length} recordings to your journal.`);
  // Back to the journal to watch them being written out, unless settings has unsaved changes.
  if (settingsDlg.open && Object.entries(formValues()).every(([k, v]) => v === String(settings[k] ?? '').trim())) {
    settingsDlg.close('cancel');
  }
  await renderList();
  processQueue();
});

const fmtSize = (bytes) => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** Puts new audio on an existing note whose audio was lost, keeping its date and any text. */
async function replaceAudio(id, item) {
  await db.updateEntry(id, (e) => ({
    audio: item.blob,
    mimeType: item.mimeType,
    duration: item.duration || e.duration,
    source: { name: item.name, size: item.size },
    audioLost: false,
    geminiFile: null,
    syncError: null, syncAttempts: 0, syncRetryAt: null,
    ...(e.status !== 'done' && { status: 'pending', error: null, attempts: 0, retryAt: null, runId: null }),
  }));
}

const replaceInput = $('#replace-input');
replaceInput.accept = ACCEPT;
let replaceFor = null;
replaceInput.addEventListener('change', async () => {
  const [file] = replaceInput.files;
  replaceInput.value = '';
  if (!file || !replaceFor) return;
  const [item] = await readFiles([file]);
  if (item.error) { toast(`${file.name}: ${item.error}`); return; }
  await replaceAudio(replaceFor, item);
  toast('Recording replaced.');
  if (current?.id === replaceFor) showDetail(replaceFor);
  await refresh(replaceFor);
  processQueue();
});

function chooseReplacement(id) {
  replaceFor = id;
  replaceInput.click();
}

function importDialog(items) {
  const dlg = $('#import');
  const usable = items.filter((i) => !i.error).length;
  $('#import-list').innerHTML = items.map((item, i) => `
    <li class="${item.error ? 'skip' : ''}">
      <p class="import-name">${escapeHtml(item.name)}</p>
      <p class="import-meta">${item.error
        ? escapeHtml(item.error)
        : `${fmtDuration(item.duration)} · ${fmtSize(item.size)}${item.replaces ? ' · brings back the audio for this note'
          : item.dateSource === 'file' ? ' · please check the date' : ''}`}</p>
      ${item.error || item.replaces ? '' : `<label>Recorded <input type="datetime-local" data-index="${i}" value="${toLocalInput(item.createdAt)}" required></label>`}
    </li>`).join('');
  $('#import-ok').disabled = !usable;
  $('#import-ok').textContent = usable > 1 ? `Add ${usable} to journal` : 'Add to journal';
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => {
    if (dlg.returnValue !== 'ok') { resolve(false); return; }
    for (const input of dlg.querySelectorAll('input[data-index]')) {
      const item = items[input.dataset.index];
      const ts = new Date(input.value).getTime();
      // Only replace the time if it was changed, so the original seconds survive.
      if (Number.isFinite(ts) && input.value !== toLocalInput(item.createdAt)) item.createdAt = ts;
    }
    resolve(true);
  }, { once: true }));
}

// ---------------------------------------------------------------- transcription + backup queue

// Live progress for notes being written out, kept in memory only.
const progress = new Map();
const AUTO_RETRIES = 4;
const BACKOFF_MS = [20_000, 60_000, 5 * 60_000, 15 * 60_000];
let retryTimer;
let running = null; // { id, controller } for the note being written out right now
// Counts trips to the background, to tell "the phone paused us" apart from real failures.
let hiddenCount = 0;

const needsSync = (e) => !e.remote?.audioSha || (e.status === 'done' && e.rev !== e.syncedRev);
const isDue = (e) => e.status === 'pending' && (!e.retryAt || e.retryAt <= Date.now());
const isSyncDue = (e) => needsSync(e) && !e.audioLost && (!e.syncRetryAt || e.syncRetryAt <= Date.now());

/**
 * Runs `job` one at a time. Kicking it while busy runs it once more afterwards,
 * so nothing asked for in the meantime is missed.
 */
function worker(job) {
  const w = {
    busy: false,
    again: false,
    async kick() {
      if (w.busy) { w.again = true; return; }
      w.busy = true;
      const release = keepAwake();
      try {
        do {
          w.again = false;
          await job();
        } while (w.again);
      } catch (err) {
        console.error(err);
      } finally {
        w.busy = false;
        release();
        scheduleRetry();
      }
    },
  };
  return w;
}

// Transcription and backup run separately, so a slow upload to GitHub never holds up a transcript.
const transcriber = worker(async () => {
  for (;;) {
    if (!navigator.onLine || !settings.geminiKey) return;
    const next = (await db.allEntries()).reverse().find(isDue);
    if (!next) return;
    const { interrupted } = await runTranscription(next);
    if (interrupted) return; // carry on when the app is back in front
  }
});

const backup = worker(async () => {
  const cfg = githubConfig();
  if (!cfg) return;
  for (const { id } of (await db.allEntries()).reverse()) {
    if (!navigator.onLine) return;
    const entry = await db.getEntry(id);
    if (entry && isSyncDue(entry) && entry.status !== 'transcribing') await runSync(cfg, entry);
  }
});

function processQueue() {
  transcriber.kick();
  backup.kick();
}

async function scheduleRetry() {
  const times = (await db.allEntries()).flatMap((e) => [
    e.status === 'pending' ? e.retryAt : null,
    needsSync(e) ? e.syncRetryAt : null,
  ]).filter((t) => t > Date.now());
  clearTimeout(retryTimer);
  if (times.length) retryTimer = setTimeout(processQueue, Math.min(...times) - Date.now() + 500);
}

const cancelled = () => new TranscriptionError('Cancelled', { cancelled: true });

async function runTranscription(entry) {
  // Claim the note. Each run has its own id, and results are only saved while the
  // note still belongs to that run, so a cancelled or replaced run can't overwrite anything.
  const runId = crypto.randomUUID();
  const claimed = await db.updateEntry(entry.id, (e) => (isDue(e) ? { status: 'transcribing', runId } : {}));
  if (claimed?.runId !== runId || claimed.status !== 'transcribing') return { interrupted: false };

  const controller = new AbortController();
  running = { id: entry.id, controller };
  const model = claimed.modelOverride || settings.model;
  progress.set(entry.id, { stage: 'preparing', duration: claimed.duration });
  $('#working-notice').hidden = false;
  await refresh(entry.id);

  const hiddenBefore = hiddenCount;
  let patch;
  let interrupted = false;
  try {
    // Racing against the abort means Cancel always frees the queue, even if a step inside hangs.
    const { title, transcript, times } = await Promise.race([
      transcribe({
        signal: controller.signal,
        blob: claimed.audio, mimeType: claimed.mimeType, apiKey: settings.geminiKey, model, vocabulary: settings.vocabulary,
        cachedFile: claimed.geminiFile,
        onFileUploaded: (geminiFile) => db.updateEntry(entry.id, { geminiFile }),
        onProgress: (p) => { if (running?.controller === controller) setProgress(entry.id, { ...p, duration: claimed.duration }); },
      }),
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })),
    ]);
    patch = (e) => ({
      status: 'done', title, transcript, times, error: null, attempts: 0, retryAt: null, modelOverride: null,
      model, transcribedAt: Date.now(), rev: (e.rev ?? 0) + 1,
    });
  } catch (err) {
    interrupted = !err.cancelled && !err.unreadable && hiddenCount !== hiddenBefore;
    const attempts = (claimed.attempts ?? 0) + (interrupted ? 0 : 1);
    if (err.cancelled) {
      patch = stoppedPatch;
    } else if (err.unreadable) {
      patch = { status: 'error', audioLost: true, error: err.message, retryAt: null };
    } else if (interrupted) {
      patch = { status: 'pending', error: 'Paused while the app was in the background', retryAt: null };
    } else if (err.transient && attempts < AUTO_RETRIES) {
      patch = { status: 'pending', attempts, error: err.message, retryAt: Date.now() + (err.retryAfter ?? BACKOFF_MS[attempts - 1]) };
    } else {
      patch = { status: 'error', attempts, error: err.message, retryAt: null };
    }
  } finally {
    if (running?.controller === controller) running = null;
    progress.delete(entry.id);
    $('#working-notice').hidden = true;
  }
  const updated = await db.updateEntry(entry.id, (e) => (
    e.runId === runId && e.status === 'transcribing' ? { ...(typeof patch === 'function' ? patch(e) : patch), runId: null } : {}
  ));
  await refresh(entry.id);
  return { entry: updated, interrupted };
}

async function runSync(cfg, entry) {
  try {
    await github.syncEntry(cfg, entry, (patch) => db.updateEntry(entry.id, { ...patch, syncAttempts: 0, syncRetryAt: null }));
  } catch (err) {
    const syncAttempts = (entry.syncAttempts ?? 0) + 1;
    await db.updateEntry(entry.id, {
      syncError: err.message,
      syncAttempts,
      ...(err.unreadable && { audioLost: true }),
      syncRetryAt: Date.now() + BACKOFF_MS[Math.min(syncAttempts, BACKOFF_MS.length) - 1],
    });
  }
  await refresh(entry.id);
}

// A cancelled note keeps its earlier text if it had some, otherwise it waits until you ask again.
const stoppedPatch = (e) => ({
  status: e.transcript ? 'done' : 'stopped', error: null, attempts: 0, retryAt: null, modelOverride: null, runId: null,
});

async function cancelEntry(id) {
  if (running?.id === id) running.controller.abort();
  // Settle it here too, so Cancel works even for a note whose run was lost (e.g. the app was closed).
  await db.updateEntry(id, (e) => (e.status === 'pending' || e.status === 'transcribing' ? stoppedPatch(e) : {}));
  await refresh(id);
}

async function retryEntry(id) {
  await db.updateEntry(id, (e) => ({
    status: e.status === 'done' ? 'done' : 'pending', attempts: 0, retryAt: null, error: null, runId: null,
    syncError: null, syncAttempts: 0, syncRetryAt: null,
  }));
  await refresh(id);
  processQueue();
}

window.addEventListener('online', processQueue);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') processQueue();
  else {
    hiddenCount++;
    if (current?.saveTimer) saveEdits();
  }
});

// ---------------------------------------------------------------- progress

function progressInfo(p) {
  if (p.stage === 'upload') {
    const share = p.total ? p.loaded / p.total : 0;
    return { pct: 0.02 + 0.33 * share, label: `Sending the audio · ${Math.round(share * 100)}%` };
  }
  if (p.stage === 'listening') return { pct: 0.38, label: 'Gemini is listening…' };
  if (p.stage === 'writing') {
    const words = p.text.trim().split(/\s+/).length;
    // A rough guess of how many words to expect, only used to move the bar along.
    const expected = Math.max(60, (p.duration / 60) * 110);
    return { pct: 0.4 + 0.58 * Math.min(1, words / expected), label: `Writing it down · ${words} words` };
  }
  return { pct: 0.02, label: 'Getting the audio ready…' };
}

function progressHtml(p) {
  const { pct, label } = progressInfo(p);
  return `
    <span class="progress ${p.stage}" role="progressbar" aria-label="${escapeHtml(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct * 100)}">
      <span style="width:${(pct * 100).toFixed(1)}%"></span>
    </span>
    <span class="progress-label">${escapeHtml(label)}</span>`;
}

let progressFrame;
function setProgress(id, p) {
  progress.set(id, p);
  if (!progressFrame) progressFrame = requestAnimationFrame(paintProgress);
}

// Updates the bar and label in place, so the Cancel button next to them stays put under your finger.
function updateProgress(container, p) {
  const bar = container?.querySelector('.progress');
  if (!bar) return;
  const { pct, label } = progressInfo(p);
  bar.className = `progress ${p.stage}`;
  bar.setAttribute('aria-valuenow', Math.round(pct * 100));
  bar.setAttribute('aria-label', label);
  bar.firstElementChild.style.width = `${(pct * 100).toFixed(1)}%`;
  container.querySelector('.progress-label').textContent = label;
}

function paintProgress() {
  progressFrame = null;
  for (const [id, p] of progress) {
    updateProgress(document.querySelector(`.entry[data-id="${id}"] .entry-status`), p);
    if (current?.id === id) {
      updateProgress($('#detail-status'), p);
      if (p.stage === 'writing') paintTranscript(p.text, p.times, { readOnly: true });
    }
  }
}

// ---------------------------------------------------------------- journal list

function statusText(e) {
  if (e.status === 'transcribing') return 'Getting the audio ready…';
  if (e.audioLost) return 'The audio for this note can’t be read on this device any more. Choose the recording again to bring it back.';
  if (e.status === 'error') return `Couldn’t write this one out: ${e.error}`;
  if (e.status === 'stopped') return 'Not written out.';
  if (e.status === 'pending') {
    if (!settings.geminiKey) return 'Waiting for a Gemini key';
    if (!navigator.onLine) return 'Will be written out when you’re online';
    if (e.retryAt > Date.now()) return `Didn’t finish (${e.error}). Trying again at ${timeLabel(e.retryAt)}.`;
    return 'Waiting to be written out';
  }
  return '';
}

const cancelButton = (id) => `<button class="ghost small" data-cancel="${id}" aria-label="Cancel transcription">Cancel</button>`;

function statusHtml(e) {
  const fix = fixJobs.get(e.id);
  if (fix?.controller) {
    return `
      <span class="progress listening"><span style="width:0%"></span></span>
      <span class="progress-label">Correcting the word-for-word text…</span>
      <button class="ghost small" data-fix-cancel>Cancel</button>`;
  }
  if (fix?.error) {
    return `<span class="status-text">Couldn’t correct it: ${escapeHtml(fix.error)}</span>
      <span class="status-actions"><button class="ghost small" data-fix-retry>Try again</button></span>`;
  }
  if (e.status === 'transcribing') return progressHtml(progress.get(e.id) ?? { stage: 'preparing' }) + cancelButton(e.id);
  const text = `<span class="status-text">${escapeHtml(statusText(e))}</span>`;
  if (e.audioLost) return `${text}<span class="status-actions"><button class="ghost small" data-replace="${e.id}">Choose the recording</button></span>`;
  const retry = { error: 'Try again', stopped: 'Transcribe' }[e.status]
    ?? (e.status === 'pending' && e.retryAt > Date.now() ? 'Try now' : '');
  const buttons = (retry ? `<button class="ghost small" data-retry="${e.id}">${retry}</button>` : '')
    + (e.status === 'pending' && settings.geminiKey ? cancelButton(e.id) : '');
  return buttons ? `${text}<span class="status-actions">${buttons}</span>` : text;
}

function syncBadge(e) {
  if (!githubConfig()) return '';
  if (e.syncError) return '<span class="sync warn" title="Backup failed">Not backed up</span>';
  if (!needsSync(e)) return '<span class="sync ok" title="Backed up to GitHub" aria-label="Backed up">✓</span>';
  return '';
}

function cardHtml(e) {
  return `
    <article class="entry ${e.status}" data-id="${e.id}">
      <div class="entry-meta">
        <span>${timeLabel(e.createdAt)}</span><span aria-hidden="true">·</span><span>${fmtDuration(e.duration)}</span>
        ${syncBadge(e)}
      </div>
      <h3 class="entry-title">
        <a class="entry-link" href="#/entry/${e.id}">${escapeHtml(e.title || (e.status === 'done' ? 'Untitled' : 'Voice note'))}</a>
      </h3>
      ${e.status === 'done'
        ? `<p class="entry-excerpt">${escapeHtml(e.transcript)}</p>`
        : `<div class="entry-status">${statusHtml(e)}</div>`}
    </article>`;
}

async function renderList() {
  const entries = await db.allEntries();
  const groups = new Map();
  for (const e of entries) {
    const key = dayKey(e.createdAt);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  $('#entries').innerHTML = entries.length
    ? [...groups.values()].map((list) => `
        <h2 class="day">${escapeHtml(dayLabel(list[0].createdAt))}</h2>
        ${list.map(cardHtml).join('')}`).join('')
    : `<p class="empty">Your journal is empty.<br>Whatever is on your mind this morning is a good place to start.</p>`;
  $('#setup-notice').hidden = Boolean(settings.geminiKey);

  const failed = entries.filter((e) => e.status === 'error' || e.syncError).length;
  $('#failed-notice').hidden = failed < 2;
  $('#failed-count').textContent = `${failed} notes didn’t finish.`;
}

// ---------------------------------------------------------------- coherent view

// Coherent versions being written right now, by note id: { controller, text, error }.
const distilJobs = new Map();

const canDistil = (e) => e.status === 'done' && Boolean(e.transcript?.trim()) && Boolean(settings.geminiKey) && !distilJobs.get(e.id)?.controller;
const wordCount = (t) => (t.trim() ? t.trim().split(/\s+/).length : 0);

function setView(view) {
  if (!current) return;
  current.view = view;
  for (const tab of document.querySelectorAll('.segmented [data-view]')) {
    const on = tab.dataset.view === view;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  $('#transcript').hidden = view !== 'verbatim';
  if (view === 'verbatim') for (const area of document.querySelectorAll('#transcript textarea')) autosize(area);
  $('#coherent').hidden = view !== 'coherent';
  refresh(current.id);
  if (view === 'coherent') ensureCoherent(current.id);
}

/** Writes the coherent version the first time it's looked at. */
async function ensureCoherent(id) {
  if (current?.saveTimer) await saveEdits();
  const e = await db.getEntry(id);
  if (e && !e.coherent && !distilJobs.has(id) && canDistil(e)) startDistil(e);
  else paintCoherent(e);
}

async function startDistil(entry, revise = null) {
  // `revise` ({ previous, note }) is kept on the job, so Try again revises rather than starts afresh.
  const job = { controller: new AbortController(), text: '', error: null, revise };
  distilJobs.set(entry.id, job);
  paintCoherent(entry);
  const release = keepAwake();
  const model = settings.model;
  try {
    const text = await Promise.race([
      distil({
        transcript: entry.transcript, ...revise, apiKey: settings.geminiKey, model, signal: job.controller.signal,
        onText: (t) => { job.text = t; paintCoherentText(entry.id); },
      }),
      new Promise((_, reject) => job.controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })),
    ]);
    await db.updateEntry(entry.id, (e) => ({
      coherent: { text, basedOn: entry.transcript, model, createdAt: Date.now() },
      narration: null, // read from the old text
      rev: (e.rev ?? 0) + 1, // so the backup picks it up
    }));
    distilJobs.delete(entry.id);
    processQueue();
  } catch (err) {
    if (err.cancelled) distilJobs.delete(entry.id);
    else Object.assign(job, { controller: null, error: err.message });
  } finally {
    release();
  }
  if (current?.id === entry.id) await refresh(entry.id);
}

const quietNote = (text) => `<p class="coherent-note">${escapeHtml(text)}</p>`;

function paintCoherent(e) {
  const el = $('#coherent');
  if (!el || !e || current?.id !== e.id) return;
  const job = distilJobs.get(e.id);
  const redo = (label) => `<button class="link" data-distil>${label}</button>`;

  if (e.status !== 'done') {
    el.innerHTML = quietNote('Once the word-for-word text is ready, a coherent version can be written from it.');
  } else if (!e.transcript?.trim()) {
    el.innerHTML = quietNote('There’s no word-for-word text to work from yet.');
  } else if (job?.controller) {
    el.innerHTML = `
      <div class="detail-status">
        <span class="progress ${job.text ? 'writing' : 'listening'}"><span style="width:${job.text ? 100 : 0}%"></span></span>
        <span class="progress-label">${job.text ? `Writing it out · ${wordCount(job.text)} words` : 'Reading what you said…'}</span>
        <button class="ghost small" data-distil-cancel>Cancel</button>
      </div>
      <div class="coherent-body">${renderMarkdown(job.text)}</div>`;
  } else if (job?.error) {
    el.innerHTML = `
      <div class="detail-status error">
        <span class="status-text">Couldn’t write the coherent version: ${escapeHtml(job.error)}</span>
        <span class="status-actions"><button class="ghost small" data-distil>Try again</button></span>
      </div>
      ${e.coherent ? `<div class="coherent-body">${renderMarkdown(e.coherent.text)}</div>` : ''}`;
  } else if (!e.coherent) {
    el.innerHTML = settings.geminiKey
      ? `${quietNote('A clear English version of what you were saying, written from the word-for-word text.')}<button class="primary" data-distil>Write it</button>`
      : quietNote('Add your Gemini key in settings to write a coherent version.');
  } else {
    const stale = e.coherent.basedOn !== e.transcript;
    el.innerHTML = `
      ${stale ? `<p class="notice small">The word-for-word text has changed since this was written. ${redo('Update it')}</p>` : ''}
      <div class="coherent-body">${renderMarkdown(e.coherent.text)}</div>
      <p class="help">Written in English by ${escapeHtml(modelLabel(e.coherent.model))} from the word-for-word text. ${redo('Write it again')}</p>`;
  }
  paintNarration(); // hidden while a new coherent version is being written
}

// Streams new words in without touching the Cancel button.
let coherentFrame;
function paintCoherentText(id) {
  if (coherentFrame) return;
  coherentFrame = requestAnimationFrame(() => {
    coherentFrame = null;
    const job = distilJobs.get(id);
    if (!job || current?.id !== id || current.view !== 'coherent') return;
    const body = $('#coherent .coherent-body');
    if (!body) return;
    body.innerHTML = renderMarkdown(job.text);
    $('#coherent .progress').className = 'progress writing';
    $('#coherent .progress > span').style.width = '100%';
    $('#coherent .progress-label').textContent = `Writing it out · ${wordCount(job.text)} words`;
  });
}

// ---------------------------------------------------------------- correcting with Gemini

// Corrections being made right now, by note id: { controller, note, error }.
const fixJobs = new Map();
// What you wrote in the Correct dialog, by note id, until it has been used.
const fixDrafts = new Map();

const canFix = (e) => canDistil(e) && !fixJobs.get(e.id)?.controller;

/** Asks what Gemini got wrong. Resolves to the explanation, or null. */
function askFix(id) {
  const dlg = $('#fix');
  const note = $('#fix-note');
  note.value = fixDrafts.get(id) ?? '';
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => {
    fixDrafts.set(id, note.value);
    resolve(dlg.returnValue === 'ok' && note.value.trim() ? note.value.trim() : null);
  }, { once: true }));
}

/**
 * Corrects the word-for-word text as you explain, then revises the coherent version (if there
 * is one) with the same explanation, so a note about either one fixes both.
 */
async function startFix(id, note) {
  if (current?.id === id && current.saveTimer) await saveEdits();
  const entry = await db.getEntry(id);
  if (!entry || !canFix(entry)) return;
  const job = { controller: new AbortController(), note, error: null };
  fixJobs.set(id, job);
  // The text can't be edited meanwhile, and the corrected text only shows once it isn't focused.
  if (current?.id === id && $('#transcript').contains(document.activeElement)) document.activeElement.blur();
  await refresh(id);
  const release = keepAwake();
  let updated = null;
  let applied = false;
  try {
    const fixed = await Promise.race([
      correct({ transcript: entry.transcript, times: entry.times, note, apiKey: settings.geminiKey, model: settings.model, signal: job.controller.signal }),
      new Promise((_, reject) => job.controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })),
    ]);
    // Only if the text is still the one that was corrected.
    updated = await db.updateEntry(id, (e) => {
      if (e.transcript !== entry.transcript) return {};
      applied = true;
      if (fixed.transcript === e.transcript) return {};
      // If Gemini dropped the times but kept the paragraphs, the old times still fit.
      const times = fixed.times ?? (transcriptRows(fixed.transcript).length === e.times?.length ? e.times : null);
      return { transcript: fixed.transcript, times, rev: (e.rev ?? 0) + 1 };
    });
    fixJobs.delete(id);
    fixDrafts.delete(id);
  } catch (err) {
    if (err.cancelled) fixJobs.delete(id);
    else Object.assign(job, { controller: null, error: err.message });
  } finally {
    release();
  }
  await refresh(id);
  if (!applied) return;

  const changed = updated.transcript !== entry.transcript;
  if (updated.coherent && canDistil(updated)) {
    startDistil(updated, { previous: updated.coherent.text, note });
    if (current?.id === id && current.view !== 'coherent') {
      toast(changed ? 'Corrected. The coherent version is being updated too.' : 'The word-for-word text was right, so only the coherent version is being updated.');
    }
  } else {
    toast(changed ? 'Corrected.' : 'Gemini didn’t find anything to change in the word-for-word text.');
    processQueue();
  }
}

// ---------------------------------------------------------------- narration

// One reading at a time. While it's being prepared its sections play as they arrive;
// once ready it's saved with the note and plays as a single track you can seek through.
const narration = {
  id: null,           // the note it belongs to
  basedOn: null,      // the coherent text it reads
  voice: null,        // the voice reading it
  audio: new Audio(),
  url: null,
  mode: 'parts',      // 'parts' while sections arrive, 'full' for the saved reading
  parts: [],
  index: -1,          // section playing in 'parts' mode
  total: 0,
  controller: null,   // while preparing
  error: null,
  loaded: false,      // a real section or reading is in the player (not the unlock blip)
  waiting: false,     // reached the end of what's ready so far
  wantsToPlay: false,
};

// A moment of silence, played straight from the tap. iPhones only let audio start from a
// tap, and this keeps the player allowed to continue once the first section arrives.
const SILENCE = URL.createObjectURL(toWav([new Uint8Array(480)], 24000, 0).blob);

const narratorVoice = () => settings.narratorVoice || NARRATOR;

// A reading is kept only while it matches the text, the script and the chosen voice.
const savedNarration = (e) => (
  e?.narration?.blob && e.narration.basedOn === e.coherent?.text && e.narration.script === SCRIPT_VERSION
  && (e.narration.voice ?? NARRATOR) === narratorVoice() ? e.narration : null);

/** Whether the reading in the player belongs to this note as it is now. */
const isMine = (e) => narration.id === e.id && narration.basedOn === e.coherent?.text && narration.voice === narratorVoice();

function loadAudio(blob) {
  if (narration.url) URL.revokeObjectURL(narration.url);
  narration.url = URL.createObjectURL(blob);
  narration.audio.src = narration.url;
  narration.loaded = true;
}

function resetNarration(id = null, basedOn = null) {
  narration.controller?.abort();
  narration.audio.pause();
  Object.assign(narration, {
    id, basedOn, voice: narratorVoice(), mode: 'parts', parts: [], index: -1, total: 0, controller: null, error: null, loaded: false, waiting: false, wantsToPlay: false,
  });
}

function playPart(i) {
  narration.index = i;
  narration.waiting = false;
  loadAudio(narration.parts[i]);
  narration.audio.play().catch(() => {});
}

function loadFull(saved, autoplay) {
  narration.mode = 'full';
  loadAudio(saved.blob);
  narration.wantsToPlay = autoplay;
  if (autoplay) narration.audio.play().catch(() => {});
}

function toggleNarration() {
  const e = current?.entry;
  if (!e?.coherent) return;
  const audio = narration.audio;
  if (narration.id === e.id && narration.wantsToPlay) {
    narration.wantsToPlay = false;
    audio.pause();
    paintNarration();
    return;
  }
  current.audio.pause(); // only one voice at a time
  if (!isMine(e)) resetNarration(e.id, e.coherent.text);
  narration.wantsToPlay = true;
  narration.error = null;

  const saved = savedNarration(e);
  if (narration.loaded && !narration.waiting) audio.play().catch(() => {});
  else if (saved) loadFull(saved, true);
  else if (narration.parts[narration.index + 1]) playPart(narration.index + 1);
  else {
    narration.waiting = true;
    narration.loaded = false;
    audio.src = SILENCE;
    audio.play().catch(() => {});
    if (!narration.controller) prepareNarration(e);
  }
  paintNarration();
}

async function prepareNarration(entry) {
  const controller = new AbortController();
  Object.assign(narration, { controller, mode: 'parts', parts: [], index: -1, total: 0, error: null });
  const release = keepAwake();
  paintNarration();
  try {
    const full = await Promise.race([
      narrate(entry.coherent.text, {
        apiKey: settings.geminiKey,
        voice: narration.voice,
        signal: controller.signal,
        onPart: (blob, i, total) => {
          if (narration.controller !== controller) return;
          narration.parts[i] = blob;
          narration.total = total;
          if (narration.waiting && narration.wantsToPlay && i === narration.index + 1) playPart(i);
          paintNarration();
        },
      }),
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })),
    ]);
    const saved = {
      blob: full.blob, duration: full.duration, basedOn: entry.coherent.text, script: SCRIPT_VERSION, voice: narration.voice, createdAt: Date.now(),
    };
    await db.updateEntry(entry.id, (e) => (e.coherent?.text === entry.coherent.text ? { narration: saved } : {}));
    if (narration.controller === controller) {
      narration.controller = null;
      // Nothing has played yet, so go straight to the whole reading.
      if (narration.index === -1 && !narration.wantsToPlay) loadFull(saved, false);
    }
  } catch (err) {
    if (narration.controller === controller) {
      Object.assign(narration, { controller: null, error: err.cancelled ? null : err.message, waiting: false, wantsToPlay: false });
      if (!err.cancelled) narration.audio.pause();
    }
  } finally {
    release();
  }
  if (current?.id === entry.id) refresh(entry.id);
}

function cancelNarration() {
  const id = narration.id;
  resetNarration(id, narration.basedOn);
  paintNarration();
}

narration.audio.addEventListener('ended', () => {
  if (!narration.loaded) return; // the unlock blip
  if (narration.mode === 'parts') {
    const next = narration.index + 1;
    if (narration.parts[next]) { playPart(next); return; }
    if (narration.controller) {
      narration.waiting = true;
      narration.loaded = false;
    } else {
      // The last section has played; from now on it's the saved reading.
      const saved = current?.id === narration.id ? savedNarration(current.entry) : null;
      if (saved) loadFull(saved, false);
      else resetNarration(narration.id, narration.basedOn);
    }
  } else {
    narration.wantsToPlay = false;
    narration.audio.currentTime = 0;
  }
  paintNarration();
});
for (const type of ['play', 'pause']) narration.audio.addEventListener(type, () => paintNarration());
narration.audio.addEventListener('timeupdate', () => tickNarration());

const voiceLabel = (id) => (id === NARRATOR ? 'A British professor' : id);

function narrationLabel(e) {
  const mine = isMine(e);
  if (mine && narration.error) return `Couldn’t prepare the reading: ${narration.error}`;
  if (mine && narration.mode === 'parts' && (narration.controller || narration.index >= 0)) {
    if (narration.waiting && narration.wantsToPlay) return narration.index < 0 ? 'Preparing the reading…' : 'Preparing the next part…';
    if (narration.index >= 0) return `Part ${narration.index + 1} of ${narration.total}`;
    return 'Preparing the reading…';
  }
  return savedNarration(e) ? null : narratorVoice() === NARRATOR ? 'Read aloud by a British narrator' : `Read aloud by ${narratorVoice()}`;
}

function paintNarration() {
  const el = $('#narration');
  if (!el) return;
  const e = current?.entry;
  const show = current?.view === 'coherent' && Boolean(e?.coherent) && !distilJobs.get(e.id)?.controller;
  el.hidden = !show;
  if (!show) return;

  const mine = isMine(e);
  const playing = mine && narration.wantsToPlay;
  const label = narrationLabel(e);
  const saved = savedNarration(e);
  el.classList.toggle('playing', playing);
  el.classList.toggle('error', Boolean(mine && narration.error));
  el.innerHTML = `
    <button class="play" data-narrate aria-label="${playing ? 'Pause the reading' : 'Play the reading'}">
      <svg class="icon-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
      <svg class="icon-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.5" height="14" rx="1"/><rect x="13.5" y="5" width="3.5" height="14" rx="1"/></svg>
    </button>
    <span class="narration-main">
      <span class="narration-title">Listen</span>
      ${label
        ? `<span class="narration-sub">${escapeHtml(label)}</span>`
        : `<input type="range" data-narrate-seek min="0" max="${saved.duration.toFixed(2)}" step="0.1" value="0" aria-label="Position in the reading">`}
    </span>
    ${label ? '' : `<span class="time" data-narrate-time>0:00 / ${fmtDuration(saved.duration)}</span>`}
    ${mine && narration.controller ? '<button class="ghost small" data-narrate-cancel>Cancel</button>' : ''}`;
  tickNarration();
}

let seeking = false;
function tickNarration() {
  const e = current?.entry;
  const seek = $('#narration [data-narrate-seek]');
  if (!seek || seeking || !e) return;
  const mine = narration.id === e.id && narration.mode === 'full' && narration.loaded;
  const t = mine ? narration.audio.currentTime : 0;
  seek.value = t;
  $('#narration [data-narrate-time]').textContent = `${fmtDuration(t)} / ${fmtDuration(savedNarration(e)?.duration)}`;
}

function wireNarration() {
  const el = $('#narration');
  el.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-narrate]')) toggleNarration();
    if (ev.target.closest('[data-narrate-cancel]')) cancelNarration();
  });
  el.addEventListener('input', (ev) => {
    if (!ev.target.matches('[data-narrate-seek]')) return;
    seeking = true;
    $('#narration [data-narrate-time]').textContent = `${fmtDuration(+ev.target.value)} / ${fmtDuration(current?.entry?.narration?.duration)}`;
  });
  el.addEventListener('change', (ev) => {
    if (!ev.target.matches('[data-narrate-seek]')) return;
    const e = current?.entry;
    if (narration.id !== e.id || narration.mode !== 'full') {
      resetNarration(e.id, e.coherent.text);
      loadFull(savedNarration(e), false);
    }
    narration.audio.currentTime = +ev.target.value;
    seeking = false;
  });
}

// ---------------------------------------------------------------- entry detail

let current = null; // { id, url, audio, saveTimer }

function detailHtml(e) {
  return `
    <header class="detail-top">
      <button class="icon-btn" id="back" aria-label="Back to journal">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <p class="detail-date">${escapeHtml(shortDate(e.createdAt))} · ${timeLabel(e.createdAt)}</p>
      <button class="ghost small" id="fix-btn">Correct…</button>
    </header>

    <div class="segmented" role="tablist" aria-label="How to show this note">
      <button role="tab" id="tab-verbatim" data-view="verbatim" aria-controls="transcript" aria-selected="true">Word for word</button>
      <button role="tab" id="tab-coherent" data-view="coherent" aria-controls="coherent" aria-selected="false" tabindex="-1">Coherent</button>
    </div>

    <input class="title-input" id="title" value="${escapeHtml(e.title)}" placeholder="Untitled" aria-label="Title" autocomplete="off">

    <div class="player-bar">
      <div class="player" id="player">
        <button class="play" id="play" aria-label="Play">
          <svg class="icon-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
          <svg class="icon-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.5" height="14" rx="1"/><rect x="13.5" y="5" width="3.5" height="14" rx="1"/></svg>
        </button>
        <input type="range" id="seek" min="0" max="${Math.max(1, e.duration).toFixed(2)}" step="0.01" value="0" aria-label="Position">
        <span class="time" id="time">0:00 / ${fmtDuration(e.duration)}</span>
      </div>
    </div>

    <div class="detail-status" id="detail-status"></div>
    <div class="transcript" id="transcript" role="tabpanel" aria-labelledby="tab-verbatim"></div>
    <div class="narration" id="narration" hidden></div>
    <section class="coherent" id="coherent" role="tabpanel" aria-labelledby="tab-coherent" hidden></section>

    <footer class="detail-actions">
      <button class="ghost" id="retranscribe">Transcribe again…</button>
      <a class="ghost button" id="download" download>Download audio</a>
      <button class="ghost danger" id="delete">Delete</button>
    </footer>
    <p class="help" id="backup-status"></p>`;
}

function fillDetail(e) {
  current.entry = e;
  const title = $('#title');
  if (document.activeElement !== title) title.value = e.title || '';
  const transcribing = e.status === 'transcribing';
  if (!$('#transcript').contains(document.activeElement)) {
    const live = transcribing ? progress.get(e.id) : null;
    paintTranscript(live ? live.text ?? '' : e.transcript || '', live ? live.times : e.times, { resizeAll: true });
  }
  const fixing = Boolean(fixJobs.get(e.id)?.controller);
  for (const area of document.querySelectorAll('#transcript textarea')) area.readOnly = transcribing || fixing;
  $('#fix-btn').disabled = !canFix(e);

  const statusEl = $('#detail-status');
  const quiet = e.status === 'done' && !e.audioLost && !fixJobs.has(e.id);
  statusEl.innerHTML = quiet ? '' : statusHtml(e);
  statusEl.hidden = quiet || (current?.view === 'coherent' && !fixJobs.has(e.id));
  if (current?.view === 'coherent') paintCoherent(e);
  paintNarration();
  statusEl.classList.toggle('error', e.status === 'error' || Boolean(e.audioLost));
  $('#retranscribe').disabled = transcribing || fixing;

  const cfg = githubConfig();
  const by = e.model && e.status === 'done' ? `Written out by ${modelLabel(e.model)}. ` : '';
  $('#backup-status').textContent = by + (!cfg ? 'Saved on this device.'
    : e.syncError ? `Saved on this device. Backup failed: ${e.syncError}`
    : needsSync(e) ? 'Saved on this device. Backing up…'
    : `Saved on this device and backed up to ${cfg.repo}.`);
}

const modelLabel = (id) => MODELS.find((m) => m.id === id)?.label ?? id;

/** Fills a <select> with the models, keeping a model chosen earlier even if it's no longer listed. */
function fillModelSelect(select, selected) {
  const ids = [...new Set([...MODELS.map((m) => m.id), selected].filter(Boolean))];
  select.innerHTML = ids.map((id) => {
    const m = MODELS.find((x) => x.id === id);
    return `<option value="${escapeHtml(id)}">${escapeHtml(m ? `${m.label} (${m.note})` : id)}</option>`;
  }).join('');
  select.value = selected;
}

/** Asks which model to use for another go at a note. Resolves to a model id, or null. */
function chooseModel(entry) {
  const dlg = $('#redo');
  const select = $('#redo-model');
  fillModelSelect(select, settings.model);
  $('#redo-help').hidden = !entry.transcript;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? select.value : null), { once: true }));
}

function autosize(el) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + 2}px`;
}

// The word-for-word text is shown a paragraph at a time, each beside the time it starts in the
// recording. The times are kept in `entry.times`, one per paragraph of `entry.transcript`.

/** The paragraphs of a transcript with their start times, or none if the times no longer line up. */
function transcriptRows(text, times) {
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const aligned = times?.length === paras.length;
  return paras.length ? paras.map((p, i) => ({ text: p, at: aligned ? times[i] : null })) : [{ text: '', at: null }];
}

/** Updates the paragraphs in place, so streaming text doesn't rebuild them on every word. */
function paintTranscript(text, times, { readOnly = false, resizeAll = false } = {}) {
  const box = $('#transcript');
  const rows = transcriptRows(text, times);
  while (box.children.length > rows.length) box.lastElementChild.remove();
  while (box.children.length < rows.length) {
    box.insertAdjacentHTML('beforeend', '<div class="para"><button class="stamp" type="button"></button><textarea rows="1"></textarea></div>');
  }
  box.classList.toggle('stamped', rows.some((r) => r.at !== null));
  rows.forEach((r, i) => {
    const row = box.children[i];
    const [stamp, area] = row.children;
    row.dataset.at = r.at ?? '';
    stamp.hidden = r.at === null;
    stamp.textContent = r.at === null ? '' : fmtDuration(r.at);
    stamp.setAttribute('aria-label', `Play from ${fmtDuration(r.at)}`);
    area.placeholder = i === 0 ? 'The words will appear here.' : '';
    area.setAttribute('aria-label', `Paragraph ${i + 1}`);
    area.readOnly = readOnly;
    if (area.value !== r.text) area.value = r.text;
    else if (!resizeAll) return;
    autosize(area);
  });
}

/** Reads the paragraphs back. A blank line typed inside one splits it; the new part has no time. */
function readTranscript() {
  const paras = [];
  for (const row of $('#transcript').querySelectorAll('.para')) {
    const at = row.dataset.at === '' ? null : +row.dataset.at;
    const parts = row.querySelector('textarea').value.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    parts.forEach((text, i) => paras.push({ text, at: i === 0 ? at : null }));
  }
  return {
    transcript: paras.map((p) => p.text).join('\n\n'),
    times: paras.some((p) => p.at !== null) ? paras.map((p) => p.at) : null,
  };
}

/** Marks the paragraph being played. */
function markPlaying(t) {
  let now = null;
  for (const row of document.querySelectorAll('#transcript .para')) {
    if (row.dataset.at !== '' && +row.dataset.at <= t + 0.25) now = row;
  }
  for (const row of document.querySelectorAll('#transcript .para.now')) if (row !== now) row.classList.remove('now');
  now?.classList.add('now');
}

async function showDetail(id) {
  const e = await db.getEntry(id);
  if (!e) { location.replace('#/'); return; }
  closeDetail();
  const view = $('#detail');
  view.innerHTML = detailHtml(e);
  $('#home').hidden = true;
  view.hidden = false;
  window.scrollTo(0, 0);

  const url = URL.createObjectURL(e.audio);
  const audio = new Audio(url);
  current = { id, url, audio, saveTimer: null, view: 'verbatim' };
  fillDetail(e);
  wirePlayer(audio, e.duration);

  const download = $('#download');
  download.href = url;
  download.download = `${fileStem(e.createdAt)}.${audioExt(e.mimeType)}`;

  $('#back').addEventListener('click', () => (history.state?.fromHome ? history.back() : location.assign('#/')));

  wireNarration();
  const tabs = [...document.querySelectorAll('.segmented [data-view]')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => setView(tab.dataset.view));
    tab.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      const next = tabs[(tabs.indexOf(tab) + (ev.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      setView(next.dataset.view);
    });
  }
  $('#coherent').addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-distil-cancel]')) distilJobs.get(id)?.controller.abort();
    if (ev.target.closest('[data-distil]')) {
      if (current?.saveTimer) await saveEdits();
      const entry = await db.getEntry(id);
      if (entry && canDistil(entry)) startDistil(entry, distilJobs.get(id)?.revise);
    }
  });

  const scheduleSave = () => {
    clearTimeout(current.saveTimer);
    current.saveTimer = setTimeout(saveEdits, 600);
  };
  $('#title').addEventListener('input', scheduleSave);
  $('#transcript').addEventListener('input', (ev) => { autosize(ev.target); scheduleSave(); });
  $('#transcript').addEventListener('click', (ev) => {
    const stamp = ev.target.closest('.stamp');
    if (stamp) {
      audio.currentTime = +stamp.parentElement.dataset.at;
      audio.play();
      return;
    }
    // Tapping the space below the text carries on at the end, as one long text box would.
    const last = ev.currentTarget.querySelector('.para:last-child textarea');
    if (ev.target === ev.currentTarget && ev.clientY > last.getBoundingClientRect().bottom) {
      last.focus();
      last.setSelectionRange(last.value.length, last.value.length);
    }
  });
  $('#title').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ev.target.blur(); });

  $('#retranscribe').addEventListener('click', async () => {
    if (!settings.geminiKey) { toast('Add your Gemini key in settings first.'); openSettings(); return; }
    const model = await chooseModel(await db.getEntry(id));
    if (!model) return;
    await db.updateEntry(id, {
      status: 'pending', error: null, attempts: 0, retryAt: null, modelOverride: model === settings.model ? null : model,
    });
    await refresh(id);
    processQueue();
  });

  const fix = async (draft) => {
    if (!settings.geminiKey) { toast('Add your Gemini key in settings first.'); openSettings(); return; }
    if (draft !== undefined) fixDrafts.set(id, draft);
    const note = await askFix(id);
    if (note) startFix(id, note);
  };
  $('#fix-btn').addEventListener('click', () => fix());

  $('#detail-status').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-fix-cancel]')) fixJobs.get(id)?.controller?.abort();
    if (ev.target.closest('[data-fix-retry]')) {
      const { note } = fixJobs.get(id) ?? {};
      fixJobs.delete(id);
      refresh(id);
      fix(note);
    }
    if (ev.target.closest('[data-retry]')) retryEntry(id);
    if (ev.target.closest('[data-cancel]')) cancelEntry(id);
    if (ev.target.closest('[data-replace]')) chooseReplacement(id);
  });

  $('#delete').addEventListener('click', async () => {
    const entry = await db.getEntry(id);
    const cfg = githubConfig();
    const remote = cfg && (entry.remote?.audioPath || entry.remote?.mdPath);
    const ok = await confirmDialog(
      remote ? 'Delete this entry from this device and from your GitHub backup?' : 'Delete this entry? This can’t be undone.',
      'Delete', true);
    if (!ok) return;
    if (remote) {
      try { await github.deleteRemote(cfg, entry); } catch (err) {
        if (!(await confirmDialog(`Couldn’t remove it from GitHub (${err.message}). Delete it from this device anyway?`, 'Delete', true))) return;
      }
    }
    await db.deleteEntry(id);
    location.replace('#/');
  });
}

async function saveEdits() {
  if (!current) return;
  clearTimeout(current.saveTimer);
  current.saveTimer = null;
  if (!$('#transcript')) return;
  const title = $('#title').value.trim();
  const { transcript, times } = readTranscript();
  const id = current.id;
  const entry = await db.getEntry(id);
  if (!entry || (entry.title === title && entry.transcript === transcript && String(entry.times ?? '') === String(times ?? ''))) return;
  await db.updateEntry(id, (e) => ({
    title, transcript, times, rev: (e.rev ?? 0) + 1,
    ...(e.status !== 'done' && transcript.trim() && { status: 'done', error: null }),
  }));
}

// Edits are saved locally as you type but only backed up when you leave the entry,
// so a long edit becomes one commit rather than dozens.
function closeDetail() {
  if (!current) return;
  (current.saveTimer ? saveEdits() : Promise.resolve()).then(processQueue);
  current.audio.pause();
  URL.revokeObjectURL(current.url);
  narration.wantsToPlay = false;
  narration.audio.pause(); // a reading still being prepared carries on and is saved
  current = null;
}

function wirePlayer(audio, duration) {
  const player = $('#player');
  const play = $('#play');
  const seek = $('#seek');
  const time = $('#time');
  let dragging = false;
  // MediaRecorder WebM files often report Infinity as duration, so use the recorded length.
  const total = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration);
  const show = (t) => { time.textContent = `${fmtDuration(t)} / ${fmtDuration(total())}`; };

  play.addEventListener('click', () => (audio.paused ? audio.play() : audio.pause()));
  audio.addEventListener('play', () => {
    player.classList.add('playing');
    play.setAttribute('aria-label', 'Pause');
    if (narration.wantsToPlay) { narration.wantsToPlay = false; narration.audio.pause(); }
  });
  audio.addEventListener('pause', () => { player.classList.remove('playing'); play.setAttribute('aria-label', 'Play'); });
  audio.addEventListener('ended', () => { seek.value = 0; show(0); markPlaying(-1); });
  audio.addEventListener('timeupdate', () => {
    markPlaying(audio.currentTime);
    if (dragging) return;
    seek.max = total();
    seek.value = audio.currentTime;
    show(audio.currentTime);
  });
  seek.addEventListener('input', () => { dragging = true; show(+seek.value); });
  seek.addEventListener('change', () => { audio.currentTime = +seek.value; dragging = false; });
}

// ---------------------------------------------------------------- routing

async function refresh(id) {
  await renderList();
  if (current && (!id || id === current.id)) {
    const e = await db.getEntry(current.id);
    if (e) fillDetail(e);
  }
}

function route() {
  const match = location.hash.match(/^#\/entry\/([\w-]+)$/);
  if (match) {
    showDetail(match[1]);
    return;
  }
  closeDetail();
  $('#detail').hidden = true;
  $('#detail').innerHTML = '';
  $('#home').hidden = false;
  renderList();
}

$('#entries').addEventListener('click', (ev) => {
  const retry = ev.target.closest('[data-retry]');
  if (retry) { retryEntry(retry.dataset.retry); return; }
  const cancel = ev.target.closest('[data-cancel]');
  if (cancel) { cancelEntry(cancel.dataset.cancel); return; }
  const replace = ev.target.closest('[data-replace]');
  if (replace) { chooseReplacement(replace.dataset.replace); return; }
  const link = ev.target.closest('a.entry-link');
  if (!link) return;
  ev.preventDefault();
  history.pushState({ fromHome: true }, '', link.getAttribute('href'));
  route();
});

// A hairline under the sticky header once the note scrolls beneath it. When the player
// reaches the header it pins below it, and the hairline moves under the player.
window.addEventListener('scroll', () => {
  const top = $('.detail-top');
  if (!top) return;
  const bar = $('.player-bar');
  const pinned = Boolean(bar) && bar.getBoundingClientRect().top <= top.getBoundingClientRect().bottom + 0.5;
  top.classList.toggle('scrolled', window.scrollY > 4 && !pinned);
  bar?.classList.toggle('pinned', pinned);
}, { passive: true });

window.addEventListener('hashchange', route);
window.addEventListener('popstate', route);

// ---------------------------------------------------------------- settings dialog

const settingsDlg = $('#settings');
const form = $('#settings-form');

function formValues() {
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, (form.elements[k]?.value ?? '').trim()]));
}

function fillVoiceSelect(select, selected) {
  select.innerHTML = `<option value="${NARRATOR}">${voiceLabel(NARRATOR)} (designed for this app)</option>
    <optgroup label="Gemini voices">
      ${VOICES.map((v) => `<option value="${v.id}">${v.id} (${v.note})</option>`).join('')}
    </optgroup>`;
  select.value = selected;
}

async function openSettings() {
  fillModelSelect(form.elements.model, settings.model);
  fillVoiceSelect(form.elements.narratorVoice, narratorVoice());
  for (const [k, v] of Object.entries(settings)) if (form.elements[k]) form.elements[k].value = v;
  const info = $('#storage-info');
  const entries = await db.allEntries();
  const bytes = entries.reduce((n, e) => n + (e.audio?.size ?? 0), 0);
  const persisted = await navigator.storage?.persisted?.().catch(() => false);
  info.textContent = `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}, ${(bytes / 1048576).toFixed(1)} MB of audio on this device.`
    + (persisted ? ' Storage is marked as persistent.' : '');
  settingsDlg.returnValue = '';
  settingsDlg.showModal();
}

document.addEventListener('click', (ev) => {
  if (ev.target.closest('[data-open-settings]')) openSettings();
});
$('#close-settings').addEventListener('click', () => settingsDlg.close('cancel'));
settingsDlg.addEventListener('close', async () => {
  stopSample();
  if (settingsDlg.returnValue !== 'save') return;
  const values = formValues();
  const voiceBefore = narratorVoice();
  saveSettings({ ...values, model: values.model || DEFAULT_MODEL, narratorVoice: values.narratorVoice || NARRATOR });
  // A reading in the old voice stops; the next Listen reads in the new one.
  if (narratorVoice() !== voiceBefore) {
    resetNarration(narration.id, narration.basedOn);
    paintNarration();
  }
  // A new key or token is a fresh chance for anything that failed before.
  for (const e of await db.allEntries()) {
    if (e.status === 'error' || e.syncError || e.retryAt) await retryEntry(e.id);
  }
});

// Hearing a voice before choosing it. Samples are kept while the app is open.
const samples = new Map();
const sample = { audio: new Audio(), controller: null };

function stopSample() {
  sample.controller?.abort();
  sample.controller = null;
  sample.audio.pause();
  $('#hear-voice').textContent = 'Hear this voice';
}

$('#hear-voice').addEventListener('click', async (ev) => {
  const voice = form.elements.narratorVoice.value;
  const apiKey = form.elements.geminiKey.value.trim();
  if (sample.controller) { stopSample(); return; }
  if (!apiKey) { toast('Add your Gemini key first.'); return; }
  current?.audio.pause();
  narration.wantsToPlay = false;
  narration.audio.pause();
  // iPhones only let audio start from a tap, so start a moment of silence now.
  sample.audio.src = SILENCE;
  sample.audio.play().catch(() => {});
  const controller = new AbortController();
  sample.controller = controller;
  ev.target.textContent = 'Stop';
  try {
    const key = `${voice}\n${apiKey}`;
    if (!samples.has(key)) samples.set(key, URL.createObjectURL(await sampleVoice(voice, { apiKey, signal: controller.signal })));
    if (sample.controller !== controller) return;
    sample.audio.src = samples.get(key);
    await sample.audio.play();
  } catch (err) {
    if (sample.controller === controller && !err.cancelled) toast(`Couldn’t play the voice: ${err.message}`);
    if (sample.controller === controller) stopSample();
  }
});
sample.audio.addEventListener('ended', () => { if (sample.audio.src !== SILENCE) stopSample(); });
$('#settings-form').elements.narratorVoice.addEventListener('change', stopSample);

$('#retry-all').addEventListener('click', async () => {
  for (const e of await db.allEntries()) {
    if (e.status === 'error' || e.syncError) await retryEntry(e.id);
  }
});

$('#test-github').addEventListener('click', async (ev) => {
  const cfg = githubConfig({ ...DEFAULTS, ...formValues() });
  if (!cfg) { toast('Add a repository like your-name/journal and a token.'); return; }
  ev.target.disabled = true;
  try {
    const repo = await github.testConnection(cfg);
    toast(repo.private ? `Connected to ${repo.full_name}.` : `Connected, but ${repo.full_name} is public. Consider making it private.`);
  } catch (err) {
    toast(`GitHub: ${err.message}`);
  } finally {
    ev.target.disabled = false;
  }
});

$('#sync-now').addEventListener('click', () => {
  form.requestSubmit(form.querySelector('button[value="save"]'));
  toast('Backing up…');
});

// ---------------------------------------------------------------- start

function paintHeader() {
  $('#greeting').textContent = greeting();
  $('#today').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

async function start() {
  paintHeader();
  setInterval(paintHeader, 60_000);
  updateRecorderUI();

  // An entry left "transcribing" means the app was closed mid-request.
  for (const e of await db.allEntries()) {
    if (e.status === 'transcribing') await db.updateEntry(e.id, { status: 'pending', runId: null });
  }
  route();
  processQueue();

  if ('serviceWorker' in navigator) {
    // When an update has been installed, reload into it, unless you're mid-recording or editing.
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && recState === 'idle' && !current && !transcriber.busy && !backup.busy) location.reload();
    });
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

start();
