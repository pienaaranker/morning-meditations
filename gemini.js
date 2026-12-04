import { blobToBase64 } from './util.js';

const API = 'https://generativelanguage.googleapis.com';
export const DEFAULT_MODEL = 'gemini-3.8-flash';

const PROMPT = `This is a personal morning journal voice note. The speaker is South African and moves freely between Afrikaans and English, often within a single sentence.

Transcribe it word for word, in the language each part was spoken. Never translate. Use correct Afrikaans spelling and diacritics (ê, ë, ô, û, 'n) and correct English spelling.
Add natural punctuation and start a new paragraph at pauses or changes of topic. Leave out filler sounds like "uhm" and "uh", but keep every real word, including repetitions that carry meaning.
Write [onhoorbaar] for anything you cannot make out. If there is no speech, return an empty transcript.

Then give the entry a short, gentle title of at most six words, in whichever language the note mostly uses.

Reply with only this JSON and nothing else:
{"title": "...", "transcript": "..."}`;

// Requests are capped at 20 MB and base64 adds a third, so larger audio goes through the Files API.
const INLINE_LIMIT = 14 * 1024 * 1024;

// Gemini documents audio/m4a rather than audio/mp4, which is what Safari and Voice Memos produce.
function geminiMime(mimeType = '') {
  const base = mimeType.split(';')[0].trim() || 'audio/webm';
  return base === 'audio/mp4' ? 'audio/m4a' : base;
}

async function uploadFile(blob, mimeType, apiKey) {
  const start = await fetch(`${API}/upload/v1beta/files`, {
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
  });
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) {
    const body = await start.json().catch(() => ({}));
    throw new Error(body.error?.message || `Could not upload the audio to Gemini (${start.status})`);
  }

  const done = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: blob,
  });
  let { file } = await done.json().catch(() => ({}));
  if (!done.ok || !file?.uri) throw new Error(`Could not upload the audio to Gemini (${done.status})`);

  for (let i = 0; file.state === 'PROCESSING' && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    file = await (await fetch(`${API}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': apiKey } })).json();
  }
  if (file.state === 'FAILED') throw new Error('Gemini could not process the audio file');
  return file.uri;
}

function parseReply(text) {
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const json = JSON.parse(cleaned);
    return { title: String(json.title ?? '').trim(), transcript: String(json.transcript ?? '').trim() };
  } catch {
    // The model ignored the format; keep its words rather than failing.
    return { title: '', transcript: cleaned };
  }
}

export async function transcribe({ blob, mimeType, apiKey, model, vocabulary }) {
  const prompt = vocabulary?.trim()
    ? `${PROMPT}\n\nNames, places and words that may come up: ${vocabulary.trim()}`
    : PROMPT;

  const mime = geminiMime(mimeType);
  const audio = blob.size > INLINE_LIMIT
    ? { fileData: { mimeType: mime, fileUri: await uploadFile(blob, mime, apiKey) } }
    : { inlineData: { mimeType: mime, data: await blobToBase64(blob) } };

  const res = await fetch(`${API}/v1beta/models/${encodeURIComponent(model || DEFAULT_MODEL)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [audio, { text: prompt }] }] }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message || `Gemini returned ${res.status}`);

  const parts = body.candidates?.[0]?.content?.parts ?? [];
  const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();
  if (!text) {
    const reason = body.promptFeedback?.blockReason || body.candidates?.[0]?.finishReason;
    throw new Error(reason ? `Gemini returned no text (${reason})` : 'Gemini returned no text');
  }
  return parseReply(text);
}
