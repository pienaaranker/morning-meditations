import { blobToBase64 } from './util.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
export const DEFAULT_MODEL = 'gemini-3.8-flash';

const PROMPT = `This is a personal morning journal voice note. The speaker is South African and moves freely between Afrikaans and English, often within a single sentence.

Transcribe it word for word, in the language each part was spoken. Never translate. Use correct Afrikaans spelling and diacritics (ê, ë, ô, û, 'n) and correct English spelling.
Add natural punctuation and start a new paragraph at pauses or changes of topic. Leave out filler sounds like "uhm" and "uh", but keep every real word, including repetitions that carry meaning.
Write [onhoorbaar] for anything you cannot make out. If there is no speech, return an empty transcript.

Then give the entry a short, gentle title of at most six words, in whichever language the note mostly uses.

Reply with only this JSON and nothing else:
{"title": "...", "transcript": "..."}`;

// Gemini documents audio/m4a rather than audio/mp4, which is what Safari records.
function geminiMime(mimeType = '') {
  const base = mimeType.split(';')[0].trim() || 'audio/webm';
  return base === 'audio/mp4' ? 'audio/m4a' : base;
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

  const res = await fetch(`${ENDPOINT}/${encodeURIComponent(model || DEFAULT_MODEL)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: geminiMime(mimeType), data: await blobToBase64(blob) } },
          { text: prompt },
        ],
      }],
    }),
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
