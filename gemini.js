import { blobToBase64, isReadable, UnreadableAudioError } from './util.js';

const API = 'https://generativelanguage.googleapis.com';

// Models with a free tier that accept audio. Any other model id can still be typed in settings.
export const MODELS = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', note: 'fast, free' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', note: 'newest, free' },
  { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', note: 'free' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', note: 'quickest, free' },
];
export const DEFAULT_MODEL = MODELS[0].id;

// Requests are capped at 20 MB and base64 adds a third, so larger audio goes through the Files API.
const INLINE_LIMIT = 14 * 1024 * 1024;
// Give up on a request that has sent or received nothing for this long.
const STALL_MS = 3 * 60 * 1000;

const PROMPT = `This is a personal morning journal voice note. The speaker is South African and moves freely between Afrikaans and English, often within a single sentence.

Transcribe it word for word, in the language each part was spoken. Never translate. Use correct Afrikaans spelling and diacritics (ê, ë, ô, û, 'n) and correct English spelling.
Add natural punctuation and start a new paragraph at pauses or changes of topic, keeping paragraphs to a few sentences. Begin every paragraph with the time in the recording where it starts, in square brackets, like [0:00] or [12:34]. Leave out filler sounds like "uhm" and "uh", but keep every real word, including repetitions that carry meaning.
Write [onhoorbaar] for anything you cannot make out. If there is no speech at all, write [stilte].

Write the transcript as plain text, with no heading, labels or formatting.
On the very last line, give the entry a short, gentle title of at most six words, in whichever language the note mostly uses, like this:
TITLE: <the title>`;

const DISTIL_PROMPT = `Below is the word-for-word transcript of a personal morning journal voice note. The speaker is South African and thinks out loud, moving between Afrikaans and English. They ramble, repeat themselves, lose the thread and circle back.

Write what they are trying to say, in clear, natural English: the words they would have said this morning if they had spoken in clear, well-formed sentences. This is the essence of the note, not a transcript.

It is the speaker talking, right now, in their own voice. Write in the first person ("I", "me", "my") and in the present tense, as they speak: "I feel…", "I keep thinking about…", "I want to…". Use the past tense only for things that happened before the note, as they would ("Yesterday I…"), and the future for plans.
Never report or narrate the note itself, as if looking back on it: no "I started by…", "then I talked about…", "I mentioned…", "I went on to…", "I reflected on…". Just say the thing. Never describe the speaker from the outside either: no "the speaker", "he", "she", "they", "in this note" or "the recording".
- Begin with one short paragraph that starts with "**In short:**" and captures the heart of it in two or three sentences, in the same voice (for example "**In short:** I'm…").
- Then set out their thoughts in a sensible order, grouped under short headings that start with "## ".
- Use a warm, plain voice that sounds like them talking.
- Keep every distinct thought, feeling, worry, decision and question. Leave out repetition, filler and false starts.
- Translate Afrikaans into English. Keep names of people and places as they said them.
- Don't add advice, interpretation or anything they didn't say.
- If they mention things they mean to do, end with a "## Intentions" section listing them as "- " bullets. Leave it out if there are none.

Use only "## " headings, paragraphs, "- " bullets and occasional **bold**. Don't add a title.`;

const CORRECT_PROMPT = `Below is the word-for-word transcript of a personal morning journal voice note, in Afrikaans and English, written out from the recording by speech recognition. The speaker has read it and explains what was got wrong.

Correct the transcript as the speaker explains. Fix every place the same mistake was made, such as a misheard name wherever it comes up. Change nothing else: don't tidy, rephrase, translate or correct anything they didn't point out.
Keep the paragraphs as they are, and keep the time in square brackets at the start of each one, like [1:23], exactly as given.
The speaker may only be talking about the coherent version, an English rewrite made from this transcript. If nothing they say means the transcript itself is wrong, return it unchanged.

Write only the transcript, with no heading, comment or quotation marks around it.`;

const REVISE_PROMPT = `You wrote the coherent version below from an earlier copy of the transcript. The speaker has since explained what was wrong, and the transcript above has been corrected to match.

Write the coherent version again, following all the rules above. Fix what the speaker points out, and anything the corrections to the transcript change. Keep the rest as it was.`;

export class TranscriptionError extends Error {
  constructor(message, { transient = false, retryAfter, cancelled = false } = {}) {
    super(message);
    this.transient = transient;
    this.retryAfter = retryAfter;
    this.cancelled = cancelled;
  }
}

const connectionLost = () => new TranscriptionError('The connection was lost', { transient: true });
const cancelledError = () => new TranscriptionError('Cancelled', { cancelled: true });

function checkCancelled(signal) {
  if (signal?.aborted) throw cancelledError();
}

/** fetch that reports a lost connection or a cancel in this module's terms. */
function send(url, init, signal) {
  return fetch(url, { ...init, signal }).catch(() => { throw signal?.aborted ? cancelledError() : connectionLost(); });
}

// Gemini documents audio/m4a rather than audio/mp4, which is what Safari and Voice Memos produce.
function geminiMime(mimeType = '') {
  const base = mimeType.split(';')[0].trim() || 'audio/webm';
  return base === 'audio/mp4' ? 'audio/m4a' : base;
}

/** XMLHttpRequest rather than fetch, because it reports upload progress. */
function request({ url, headers = {}, body, onUpload, onText, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelledError()); return; }
    const xhr = new XMLHttpRequest();
    let stall;
    const poke = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        xhr.abort();
        reject(new TranscriptionError('The connection stalled', { transient: true }));
      }, STALL_MS);
    };
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { poke(); onUpload?.(e.loaded, e.total); };
    xhr.upload.onload = () => onUpload?.(1, 1);
    // Browsers skip upload events for quick uploads; response headers mean the upload is done too.
    xhr.onreadystatechange = () => { if (xhr.readyState === XMLHttpRequest.HEADERS_RECEIVED) onUpload?.(1, 1); };
    xhr.onprogress = () => { poke(); onText?.(xhr.responseText); };
    xhr.onload = () => { clearTimeout(stall); resolve(xhr); };
    xhr.onerror = () => { clearTimeout(stall); reject(connectionLost()); };
    signal?.addEventListener('abort', () => {
      clearTimeout(stall);
      xhr.abort();
      reject(cancelledError());
    }, { once: true });
    poke();
    xhr.send(body);
  });
}

function errorFrom(status, text) {
  let body;
  try { body = JSON.parse(text); } catch { body = {}; }
  const error = (Array.isArray(body) ? body[0] : body)?.error ?? {};
  const retryDelay = error.details?.find((d) => d['@type']?.endsWith('RetryInfo'))?.retryDelay;
  return new TranscriptionError(error.message || `Gemini returned ${status}`, {
    transient: status === 0 || status === 408 || status === 429 || status >= 500,
    retryAfter: retryDelay ? parseFloat(retryDelay) * 1000 : undefined,
  });
}

async function uploadFile(blob, mimeType, apiKey, onProgress, signal) {
  onProgress({ stage: 'upload', loaded: 0, total: blob.size });
  const start = await send(`${API}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(blob.size),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'morning-note' } }),
  }, signal);
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok) throw errorFrom(start.status, await start.text());
  if (!uploadUrl) throw new TranscriptionError('Gemini did not accept the audio upload');

  const done = await request({
    url: uploadUrl,
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: blob,
    onUpload: (loaded, total) => onProgress({ stage: 'upload', loaded, total }),
    signal,
  });
  if (done.status !== 200) throw errorFrom(done.status, done.responseText);
  let file = JSON.parse(done.responseText).file;

  onProgress({ stage: 'listening' });
  for (let i = 0; file.state === 'PROCESSING' && i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    checkCancelled(signal);
    const res = await send(`${API}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': apiKey } }, signal);
    if (!res.ok) throw errorFrom(res.status, await res.text());
    file = await res.json();
  }
  if (file.state !== 'ACTIVE' && file.state !== undefined) throw new TranscriptionError(`Gemini could not process the audio (${file.state})`);
  return { uri: file.uri, expiresAt: Date.parse(file.expirationTime) || Date.now() + 47 * 3600_000 };
}

/** The transcript so far, without a title line that is still arriving. */
function liveText(text) {
  const cut = text.lastIndexOf('\n');
  const last = text.slice(cut + 1).trim().toUpperCase();
  return last && ('TITLE:'.startsWith(last) || last.startsWith('TITLE:')) ? text.slice(0, Math.max(cut, 0)) : text;
}

// A paragraph's start time as the prompt asks for it: [m:ss], or [h:mm:ss] for long notes.
const STAMP = /\[(?:(\d+):)?(\d{1,3}):(\d{2})(?:\.\d+)?\]/;
const LEADING_STAMP = new RegExp(`^\\s*${STAMP.source}\\s*`);
const INLINE_STAMP = new RegExp(`[ \\t]*(${STAMP.source})`, 'g');

/**
 * Takes the time stamps out of a transcript. Returns { transcript, times }, where
 * `times[i]` is when the i-th paragraph starts in seconds (or null), and `times` is null
 * if there were no stamps at all.
 */
function unstamp(text) {
  const paras = [];
  let fresh = true;
  // A stamp in the middle of a line still starts a new paragraph.
  for (const raw of text.replace(INLINE_STAMP, '\n$1').split('\n')) {
    const m = raw.match(LEADING_STAMP);
    const line = (m ? raw.slice(m[0].length) : raw).trim();
    if (m) {
      paras.push({ at: (+(m[1] ?? 0) * 60 + +m[2]) * 60 + +m[3], text: line });
    } else if (!line) {
      fresh = true;
      continue;
    } else if (fresh || !paras.length) {
      paras.push({ at: null, text: line });
    } else {
      const last = paras[paras.length - 1];
      last.text += last.text ? `\n${line}` : line;
    }
    fresh = false;
  }
  const kept = paras.filter((p) => p.text);
  return {
    transcript: kept.map((p) => p.text).join('\n\n'),
    times: kept.some((p) => p.at !== null) ? kept.map((p) => p.at) : null,
  };
}

/** The transcript with each paragraph's time in front of it, as `unstamp` reads it back. */
function stamp(transcript, times) {
  const two = (n) => String(n).padStart(2, '0');
  const label = (t) => {
    const s = Math.round(t);
    return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
  };
  const paras = transcript.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (times?.length !== paras.length) return paras.join('\n\n');
  return paras.map((p, i) => (times[i] === null ? p : `[${label(times[i])}] ${p}`)).join('\n\n');
}

function parseReply(text) {
  const match = text.match(/(?:^|\n)[ \t*_#]*TITLE[ \t*_]*:[ \t]*(.*?)[ \t*_]*$/i);
  if (!match) return { title: '', ...unstamp(text) };
  return { title: match[1].replace(/^["“']|["”']$/g, '').trim(), ...unstamp(text.slice(0, match.index)) };
}

// Models that turned down a thinking level, so later notes don't ask twice.
const noThinking = new Set();

/** Streams a reply from Gemini. Resolves to { text, finish }; `onProgress` sees the text as it grows. */
async function streamText({ apiKey, model, parts, onProgress = () => {}, signal, thinkingLevel }) {
  const thinking = Boolean(thinkingLevel) && !noThinking.has(model);
  const body = JSON.stringify({
    contents: [{ role: 'user', parts }],
    ...(thinking && { generationConfig: { thinkingConfig: { thinkingLevel } } }),
  });

  // Small requests go up in a blink, so skip straight to waiting on Gemini.
  onProgress(body.length < 512 * 1024 ? { stage: 'listening' } : { stage: 'upload', loaded: 0, total: body.length });

  let text = '';
  let finish;
  let streamError;
  let seen = 0;
  const consume = (raw, final = false) => {
    const end = final ? raw.length : raw.lastIndexOf('\n') + 1;
    if (end <= seen) return;
    for (const line of raw.slice(seen, end).split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      let chunk;
      try { chunk = JSON.parse(line.slice(5)); } catch { continue; }
      if (chunk.error) streamError = chunk.error;
      const candidate = chunk.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) if (part.text && !part.thought) text += part.text;
      finish = candidate?.finishReason ?? chunk.promptFeedback?.blockReason ?? finish;
    }
    seen = end;
  };

  const xhr = await request({
    url: `${API}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    onUpload: (loaded, total) => onProgress(loaded >= total ? { stage: 'listening' } : { stage: 'upload', loaded, total }),
    onText: (raw) => {
      consume(raw);
      if (text) onProgress({ stage: 'writing', text });
    },
    signal,
  });

  if (xhr.status !== 200) {
    const err = errorFrom(xhr.status, xhr.responseText);
    // Not every model accepts a thinking level; ask again without one.
    if (thinking && xhr.status === 400 && /think/i.test(err.message)) {
      noThinking.add(model);
      return streamText({ apiKey, model, parts, onProgress, signal });
    }
    throw err;
  }
  consume(xhr.responseText, true);
  if (streamError) throw errorFrom(streamError.code ?? 500, JSON.stringify({ error: streamError }));
  if (!text.trim()) {
    throw new TranscriptionError(finish && finish !== 'STOP' ? `Gemini stopped without text (${finish})` : 'Gemini returned no text', {
      transient: !finish || finish === 'STOP' || finish === 'OTHER',
    });
  }
  return { text, finish };
}

/**
 * Transcribes a recording, resolving to { title, transcript, times } (see `unstamp`).
 * `onProgress` receives { stage: 'preparing' | 'upload' | 'listening' | 'writing', ... }.
 * Large files are uploaded once and reused on retries via `cachedFile` / `onFileUploaded`.
 * Aborting `signal` stops it, rejecting with an error whose `cancelled` is true.
 */
export async function transcribe({ blob, mimeType, apiKey, model, vocabulary, cachedFile, onFileUploaded, onProgress = () => {}, signal }) {
  const mime = geminiMime(mimeType);
  const prompt = vocabulary?.trim()
    ? `${PROMPT}\n\nNames, places and words that may come up: ${vocabulary.trim()}`
    : PROMPT;

  onProgress({ stage: 'preparing' });
  if (!(await isReadable(blob))) throw new UnreadableAudioError();
  checkCancelled(signal);
  let audio;
  let reused = false;
  if (blob.size > INLINE_LIMIT) {
    let file = cachedFile?.expiresAt > Date.now() + 3600_000 ? cachedFile : null;
    reused = Boolean(file);
    if (!file) {
      file = await uploadFile(blob, mime, apiKey, onProgress, signal);
      await onFileUploaded?.(file);
    }
    audio = { fileData: { mimeType: mime, fileUri: file.uri } };
  } else {
    audio = { inlineData: { mimeType: mime, data: await blobToBase64(blob) } };
  }
  checkCancelled(signal);

  try {
    const { text, finish } = await streamText({
      apiKey,
      model: model || DEFAULT_MODEL,
      parts: [audio, { text: prompt }],
      // Transcribing needs little reasoning, and thinking slows long notes down a lot.
      thinkingLevel: 'low',
      onProgress: (p) => {
        if (p.stage !== 'writing') { onProgress(p); return; }
        const { transcript, times } = unstamp(liveText(p.text));
        onProgress({ ...p, text: transcript, times });
      },
      signal,
    });
    const reply = parseReply(text);
    if (finish === 'MAX_TOKENS') {
      reply.transcript += '\n\n[The transcript was cut short here.]';
      reply.times?.push(null);
    }
    return reply;
  } catch (err) {
    // A previously uploaded file may have expired or been removed; upload afresh next time.
    if (reused && !err.transient && !err.cancelled) {
      await onFileUploaded?.(null);
      err.transient = true;
    }
    throw err;
  }
}

/**
 * Corrects a transcript as the speaker explains in `note`, keeping each paragraph's time.
 * Resolves to { transcript, times }. Aborting `signal` stops it.
 */
export async function correct({ transcript, times, note, apiKey, model, signal }) {
  const { text, finish } = await streamText({
    apiKey,
    model: model || DEFAULT_MODEL,
    parts: [{ text: `${CORRECT_PROMPT}\n\nWhat the speaker says was wrong:\n"""\n${note}\n"""\n\nTranscript:\n"""\n${stamp(transcript, times)}\n"""` }],
    signal,
  });
  // Better to change nothing than to save a transcript with its end missing.
  if (finish === 'MAX_TOKENS') throw new TranscriptionError('The corrected text was cut short, so nothing was changed');
  return unstamp(text.replace(/^\s*"""[ \t]*\n?|\n?[ \t]*"""\s*$/g, ''));
}

/**
 * Turns a word-for-word transcript into a coherent English account of what was meant.
 * With `previous` and `note`, revises an earlier coherent version as the speaker explains instead.
 * `onText` receives the text as it is written. Aborting `signal` stops it.
 */
export async function distil({ transcript, previous, note, apiKey, model, onText = () => {}, signal }) {
  const revise = previous && note
    ? `\n\n${REVISE_PROMPT}\n\nWhat the speaker says was wrong:\n"""\n${note}\n"""\n\nThe earlier coherent version:\n"""\n${previous}\n"""`
    : '';
  const { text, finish } = await streamText({
    apiKey,
    model: model || DEFAULT_MODEL,
    parts: [{ text: `${DISTIL_PROMPT}\n\nTranscript:\n"""\n${transcript}\n"""${revise}` }],
    onProgress: (p) => { if (p.stage === 'writing') onText(p.text); },
    signal,
  });
  return finish === 'MAX_TOKENS' ? `${text.trim()}\n\n[This was cut short.]` : text.trim();
}
