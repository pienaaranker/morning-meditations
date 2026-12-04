const pad = (n) => String(n).padStart(2, '0');

export function escapeHtml(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** 125 -> "02:05" */
export function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

/** 125 -> "2:05", 42 -> "0:42" */
export function fmtDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function dayLabel(ts) {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(ts) === dayKey(now)) return 'Today';
  if (dayKey(ts) === dayKey(yesterday)) return 'Yesterday';
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, {
    weekday: 'long', day: 'numeric', month: 'long',
    ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  });
}

export function longDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

/** "Wed, 2 Dec 2026" in the phone's own date style. */
export function shortDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

export function timeLabel(ts) {
  return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** Local time as ISO 8601 with offset, e.g. 2026-12-04T07:12:03+02:00 */
export function isoLocal(ts) {
  const d = new Date(ts);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${dayKey(ts)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** File name stem for an entry, e.g. 2026-12-04-071203 */
export function fileStem(ts) {
  const d = new Date(ts);
  return `${dayKey(ts)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function audioExt(mimeType = '') {
  const base = mimeType.split(';')[0].trim();
  return {
    'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
    'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/aiff': 'aiff',
  }[base] ?? 'audio';
}

/** Value for an <input type="datetime-local">, in local time. */
export function toLocalInput(ts) {
  const d = new Date(ts);
  return `${dayKey(ts)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The audio stored for a note can't be read any more, e.g. Safari lost access to the picked file. */
export class UnreadableAudioError extends Error {
  constructor() {
    super('The audio for this note can’t be read on this device any more. Import the recording again to replace it.');
    this.unreadable = true;
  }
}

// Safari can hang rather than fail on a blob it lost access to, so every read has a time limit.
const readLimit = (blob) => 30_000 + (blob.size / 1048576) * 3_000;

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const timer = setTimeout(() => { reader.abort(); reject(new UnreadableAudioError()); }, readLimit(blob));
    reader.onload = () => {
      clearTimeout(timer);
      resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    };
    reader.onerror = () => { clearTimeout(timer); reject(new UnreadableAudioError()); };
    reader.readAsDataURL(blob);
  });
}

/** Quick check that a stored blob can still be read: its first and last bytes. */
export async function isReadable(blob) {
  if (!blob?.size) return false;
  const read = (b) => Promise.race([
    b.arrayBuffer(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10_000)),
  ]);
  try {
    await read(blob.slice(0, 65536));
    await read(blob.slice(Math.max(0, blob.size - 65536)));
    return true;
  } catch {
    return false;
  }
}

/** Renders the small Markdown subset Gemini is asked for: ## headings, paragraphs, - bullets, **bold**. */
export function renderMarkdown(md = '') {
  const inline = (t) => escapeHtml(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  const out = [];
  let para = [];
  let list = [];
  const flushPara = () => { if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`); para = []; };
  const flushList = () => { if (list.length) out.push(`<ul>${list.map((i) => `<li>${inline(i)}</li>`).join('')}</ul>`); list = []; };
  for (const raw of md.split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const bullet = line.match(/^[-*•]\s+(.*)$/);
    if (!line) { flushPara(); flushList(); }
    else if (heading) { flushPara(); flushList(); out.push(`<h3>${inline(heading[1])}</h3>`); }
    else if (bullet) { flushPara(); list.push(bullet[1]); }
    else { flushList(); para.push(line); }
  }
  flushPara();
  flushList();
  return out.join('');
}
