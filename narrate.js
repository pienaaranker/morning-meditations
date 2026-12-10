// Reads the coherent version aloud with Gemini text-to-speech. By default it's the voice of a
// British professor reading from a book, designed once from a description and reused (if voice
// design isn't available, a built-in voice is steered towards the same style). Any of Gemini's
// built-in voices can be chosen in settings instead.
import { TranscriptionError } from './gemini.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';
export const TTS_MODEL = 'gemini-3.8-flash-tts';

// Bump the version in the name whenever the description changes, so a fresh voice is designed.
const NARRATOR_NAME = 'Morning Meditations narrator v1';
const NARRATOR_DESCRIPTION = 'A professor in his sixties with a cultured, gentle Received Pronunciation British accent, '
  + 'reading aloud from a well-loved book in a quiet, book-lined study. Unhurried and measured, with thoughtful pauses, '
  + 'a low, resonant voice and quiet warmth.';
const NARRATOR_KEY = 'mm.narrator';
const STYLE = 'Reading aloud from a book: unhurried, measured and warm.';

// Used if voice design isn't available: Gemini describes Sadaltager as "knowledgeable".
const FALLBACK_VOICE = 'Sadaltager';
const FALLBACK_STYLE = 'In a cultured British Received Pronunciation accent, like a professor reading aloud from a book '
  + 'in a quiet study: unhurried, measured and warm.';

// The designed narrator, and the default.
export const NARRATOR = 'narrator';

// Gemini's built-in voices, with Google's description of each.
export const VOICES = [
  ['Achernar', 'soft'], ['Achird', 'friendly'], ['Algenib', 'gravelly'], ['Algieba', 'smooth'],
  ['Alnilam', 'firm'], ['Aoede', 'breezy'], ['Autonoe', 'bright'], ['Callirrhoe', 'easy-going'],
  ['Charon', 'informative'], ['Despina', 'smooth'], ['Enceladus', 'breathy'], ['Erinome', 'clear'],
  ['Fenrir', 'excitable'], ['Gacrux', 'mature'], ['Iapetus', 'clear'], ['Kore', 'firm'],
  ['Laomedeia', 'upbeat'], ['Leda', 'youthful'], ['Orus', 'firm'], ['Puck', 'upbeat'],
  ['Pulcherrima', 'forward'], ['Rasalgethi', 'informative'], ['Sadachbia', 'lively'], ['Sadaltager', 'knowledgeable'],
  ['Schedar', 'even'], ['Sulafat', 'warm'], ['Umbriel', 'easy-going'], ['Vindemiatrix', 'gentle'],
  ['Zephyr', 'bright'], ['Zubenelgenubi', 'casual'],
].map(([id, note]) => ({ id, note }));

const SAMPLE_TEXT = 'Good morning. This is how your notes will sound when I read them to you.';

const SAMPLE_RATE = 24000; // Gemini TTS: 24 kHz, mono, 16-bit PCM
const SECTION_GAP_MS = 700;

const cancelledError = () => new TranscriptionError('Cancelled', { cancelled: true });

async function api(path, { apiKey, method = 'GET', body, signal }) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'x-goog-api-key': apiKey, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal,
  }).catch(() => {
    throw signal?.aborted ? cancelledError() : new TranscriptionError('The connection was lost', { transient: true });
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new TranscriptionError(json.error?.message || `Gemini returned ${res.status}`, {
      transient: res.status === 429 || res.status >= 500,
    });
    err.status = res.status;
    throw err;
  }
  return json;
}

// ---------------------------------------------------------------- the narrator's voice

const voiceIdOf = (v = {}) => v.voice_id ?? v.voiceId ?? v.id ?? (v.name?.startsWith('voices/') ? v.name.slice(7) : v.name);

function savedVoice() {
  try {
    const saved = JSON.parse(localStorage.getItem(NARRATOR_KEY) || 'null');
    return saved?.name === NARRATOR_NAME ? saved.id : null;
  } catch {
    return null;
  }
}

function saveVoice(id) {
  try { localStorage.setItem(NARRATOR_KEY, JSON.stringify(id ? { id, name: NARRATOR_NAME } : null)); } catch { /* private mode */ }
}

/** The designed narrator voice: remembered, found among this key's voices, or created once. */
async function narratorVoice(apiKey, signal) {
  const saved = savedVoice();
  if (saved) return saved;

  // Another device with the same key may already have designed it.
  try {
    const list = await api('/voices?type=prompted&language_code=en-GB', { apiKey, signal });
    const voices = (Array.isArray(list) ? list : list.voices ?? []).map((v) => v.voice ?? v);
    const found = voices.find((v) => (v.display_name ?? v.displayName) === NARRATOR_NAME);
    if (found && voiceIdOf(found)) {
      saveVoice(voiceIdOf(found));
      return voiceIdOf(found);
    }
  } catch (err) {
    if (err.cancelled || err.transient) throw err;
  }

  const created = await api('/voices', {
    apiKey, signal, method: 'POST',
    body: {
      store: true,
      voice: {
        model: TTS_MODEL,
        type: 'prompted',
        display_name: NARRATOR_NAME,
        gender: 'male',
        language_code: 'en-GB',
        prompted: { input: NARRATOR_DESCRIPTION },
      },
    },
  });
  const id = voiceIdOf(created.voice) ?? voiceIdOf(created);
  if (!id) throw new TranscriptionError('Gemini didn’t return a voice');
  saveVoice(id);
  return id;
}

// ---------------------------------------------------------------- speaking

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** The PCM samples and sample rate from a WAV file, or raw PCM as it is. */
function toPcm(bytes) {
  const tag = (at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (bytes.length < 12 || tag(0) !== 'RIFF') return { pcm: bytes, rate: SAMPLE_RATE };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rate = SAMPLE_RATE;
  for (let pos = 12; pos + 8 <= bytes.length;) {
    const size = view.getUint32(pos + 4, true);
    if (tag(pos) === 'fmt ') rate = view.getUint32(pos + 12, true);
    if (tag(pos) === 'data') return { pcm: bytes.subarray(pos + 8, Math.min(bytes.length, pos + 8 + size)), rate };
    pos += 8 + size + (size % 2);
  }
  return { pcm: bytes.subarray(44), rate };
}

/** Joins 16-bit mono PCM pieces into one WAV, with a short silence between them. */
export function toWav(pieces, rate = SAMPLE_RATE, gapMs = SECTION_GAP_MS) {
  const gap = new Uint8Array(Math.round((rate * gapMs) / 1000) * 2);
  const parts = pieces.flatMap((p, i) => (i ? [gap, p] : [p]));
  const length = parts.reduce((n, p) => n + p.length, 0);
  const header = new DataView(new ArrayBuffer(44));
  const text = (at, s) => [...s].forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); header.setUint32(4, 36 + length, true); text(8, 'WAVE');
  text(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true); header.setUint16(22, 1, true);
  header.setUint32(24, rate, true); header.setUint32(28, rate * 2, true); header.setUint16(32, 2, true); header.setUint16(34, 16, true);
  text(36, 'data'); header.setUint32(40, length, true);
  return { blob: new Blob([header, ...parts], { type: 'audio/wav' }), duration: length / 2 / rate };
}

async function speakInVoice(text, voice, apiKey, signal, withStyle = true) {
  const json = await api('/interactions', {
    apiKey, signal, method: 'POST',
    body: {
      model: TTS_MODEL,
      input: [{
        type: 'user_input',
        content: [{ type: 'text', text, ...(withStyle && { annotations: [{ type: 'speech_metadata', style: STYLE }] }) }],
      }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice }] },
    },
  });
  const audio = (json.steps ?? [])
    .filter((s) => s.type === 'model_output')
    .flatMap((s) => s.content ?? [])
    .filter((c) => c.type === 'audio' && c.data);
  if (!audio.length) throw new TranscriptionError('Gemini returned no audio');
  return toPcm(base64ToBytes(audio.at(-1).data));
}

// Request shapes for a built-in voice, newest first; the first one the API accepts is remembered.
const FALLBACK_REQUESTS = [
  (text, voice, style) => ({
    contents: [{ role: 'user', parts: [{ text, speech_metadata: { style } }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice } } },
  }),
  (text, voice, style) => ({
    contents: [{ role: 'user', parts: [{ text: `${style}\n\n${text}` }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
  }),
];
let fallbackShape = 0;

async function speakBuiltIn(text, voice, style, apiKey, signal) {
  for (;;) {
    try {
      const json = await api(`/models/${TTS_MODEL}:generateContent`, { apiKey, signal, method: 'POST', body: FALLBACK_REQUESTS[fallbackShape](text, voice, style) });
      const part = json.candidates?.[0]?.content?.parts?.find((p) => (p.inlineData ?? p.inline_data)?.data);
      if (!part) throw new TranscriptionError('Gemini returned no audio');
      return toPcm(base64ToBytes((part.inlineData ?? part.inline_data).data));
    } catch (err) {
      if (err.status === 400 && fallbackShape < FALLBACK_REQUESTS.length - 1) { fallbackShape++; continue; }
      throw err;
    }
  }
}

let designedUnavailable = false;

/** Speaks one passage in the designed narrator's voice. Resolves to { pcm, rate }. */
async function speakNarrator(text, apiKey, signal) {
  if (!designedUnavailable) {
    try {
      const voice = await narratorVoice(apiKey, signal);
      try {
        return await speakInVoice(text, voice, apiKey, signal);
      } catch (err) {
        if (err.status === 404) {
          // The voice expired (they last a year) or was deleted: design it again.
          saveVoice(null);
          return await speakInVoice(text, await narratorVoice(apiKey, signal), apiKey, signal);
        }
        if (err.status === 400) return await speakInVoice(text, voice, apiKey, signal, false);
        throw err;
      }
    } catch (err) {
      if (err.cancelled || err.transient) throw err;
      // Voice design isn't available to this key or model: use the built-in voice from now on.
      designedUnavailable = true;
    }
  }
  return speakBuiltIn(text, FALLBACK_VOICE, FALLBACK_STYLE, apiKey, signal);
}

/** Speaks one passage in `voice`, the designed narrator or a built-in voice. Resolves to { pcm, rate }. */
async function speak(text, voice, apiKey, signal) {
  if (!voice || voice === NARRATOR) return speakNarrator(text, apiKey, signal);
  try {
    try {
      return await speakInVoice(text, voice, apiKey, signal);
    } catch (err) {
      if (err.status === 400) return await speakInVoice(text, voice, apiKey, signal, false);
      throw err;
    }
  } catch (err) {
    if (err.cancelled || err.transient) throw err;
    return speakBuiltIn(text, voice, STYLE, apiKey, signal);
  }
}

/** A sentence in `voice`, to hear it before choosing it. Resolves to a WAV blob. */
export async function sampleVoice(voice, { apiKey, signal }) {
  const spoken = await speak(SAMPLE_TEXT, voice, apiKey, signal);
  return toWav([spoken.pcm], spoken.rate, 0).blob;
}

// ---------------------------------------------------------------- the script

const asSentence = (t) => (/[.!?…:;]["”’)]?$/.test(t) ? t : `${t}.`);

function splitLong(text, max) {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?…]+[.!?…]+["”’)]*\s*/g) ?? [text];
  const out = [''];
  for (const s of sentences) {
    if (out.at(-1).length + s.length > max && out.at(-1)) out.push('');
    out[out.length - 1] += s;
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

// Bump when the script changes, so readings saved from an older script are made again.
export const SCRIPT_VERSION = 2;

/**
 * Turns the coherent Markdown into passages to read: one per section, headings read as titles.
 * The "In short:" summary is left out; it's there to glance at, and the reading covers it anyway.
 */
export function narrationScript(markdown) {
  const sections = [];
  let current = [];
  let inSummary = false;
  const flush = () => { if (current.length) sections.push(current.join(' ')); current = []; };
  for (const raw of markdown.split('\n')) {
    const line = raw.trim().replace(/\*\*(.+?)\*\*/g, '$1');
    if (/^in short\s*:/i.test(line)) inSummary = true;
    if (!line || /^#/.test(line)) inSummary = false;
    if (inSummary || !line || /^\[.*\]$/.test(line)) continue;
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const bullet = line.match(/^[-*•]\s+(.*)$/);
    if (heading) { flush(); current.push(asSentence(heading[1])); }
    else current.push(asSentence(bullet ? bullet[1] : line));
  }
  flush();
  return sections.flatMap((s) => splitLong(s, 1400));
}

/**
 * Reads the passages one by one. `onPart(wavBlob, index, total)` gets each as soon as it's
 * ready, so playback can start early. Resolves to the whole reading as one WAV.
 */
export async function narrate(markdown, { apiKey, voice = NARRATOR, signal, onPart = () => {} }) {
  const passages = narrationScript(markdown);
  if (!passages.length) throw new TranscriptionError('There’s nothing to read');
  const pieces = [];
  let rate = SAMPLE_RATE;
  for (const [i, passage] of passages.entries()) {
    if (signal?.aborted) throw cancelledError();
    const spoken = await speak(passage, voice, apiKey, signal);
    rate = spoken.rate;
    pieces.push(spoken.pcm);
    onPart(toWav([spoken.pcm], rate, 0).blob, i, passages.length);
  }
  return toWav(pieces, rate);
}
