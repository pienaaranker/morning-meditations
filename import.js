// Reads audio files picked from the phone (e.g. iPhone Voice Memos saved to Files)
// and works out when each was recorded, so imported entries land on the right day.

const BY_EXTENSION = {
  m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', wav: 'audio/wav',
  ogg: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac', aif: 'audio/aiff', aiff: 'audio/aiff',
};
const ALIASES = {
  'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'video/mp4': 'audio/mp4',
  'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/x-aac': 'audio/aac',
  'audio/mp3': 'audio/mpeg', 'audio/x-aiff': 'audio/aiff', 'audio/x-flac': 'audio/flac',
};
const SUPPORTED = new Set(Object.values(BY_EXTENSION));

export const ACCEPT = ['audio/*', ...Object.keys(BY_EXTENSION).map((e) => `.${e}`)].join(',');

function mimeFor(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  const type = ALIASES[file.type] ?? file.type;
  return SUPPORTED.has(type) ? type : BY_EXTENSION[ext];
}

/** Finds a top-level (or nested, given a range) MP4 box by type. */
async function findBox(blob, from, to, type) {
  let pos = from;
  while (pos + 8 <= to) {
    const head = new DataView(await blob.slice(pos, pos + 16).arrayBuffer());
    let size = head.getUint32(0);
    const name = String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7));
    let header = 8;
    if (size === 1) { size = Number(head.getBigUint64(8)); header = 16; }
    else if (size === 0) size = to - pos;
    if (size < header) return null;
    if (name === type) return { start: pos, size, header };
    pos += size;
  }
  return null;
}

/** Creation time and duration from an MP4/M4A file's movie header, which Voice Memos sets when recording. */
async function mp4Info(blob) {
  try {
    const moov = await findBox(blob, 0, blob.size, 'moov');
    const mvhd = moov && await findBox(blob, moov.start + moov.header, moov.start + moov.size, 'mvhd');
    if (!mvhd) return {};
    const at = mvhd.start + mvhd.header;
    const v = new DataView(await blob.slice(at, at + 32).arrayBuffer());
    const long = v.getUint8(0) === 1;
    const created = long ? Number(v.getBigUint64(4)) : v.getUint32(4);
    const timescale = v.getUint32(long ? 20 : 12);
    const duration = long ? Number(v.getBigUint64(24)) : v.getUint32(16);
    const createdAt = Date.UTC(1904, 0, 1) + created * 1000; // MP4 times count from 1904, in UTC
    return {
      createdAt: createdAt > Date.UTC(2005, 0, 1) && createdAt < Date.now() + 86_400_000 ? createdAt : undefined,
      duration: timescale ? duration / timescale : undefined,
    };
  } catch {
    return {};
  }
}

/** "20261202 071503.m4a", "2026-12-02 07.15.m4a" and similar. */
function dateFromName(name) {
  const m = name.match(/(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[ T_-]*(\d{2})[:._-]?(\d{2})(?:[:._-]?(\d{2}))?)?/);
  if (!m) return undefined;
  const [y, mo, d, h = 7, mi = 0, s = 0] = m.slice(1).map((x) => (x === undefined ? undefined : Number(x)));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined;
  const ts = new Date(y, mo - 1, d, h, mi, s).getTime();
  return ts < Date.now() + 86_400_000 ? ts : undefined;
}

function mediaDuration(blob) {
  return new Promise((resolve) => {
    const audio = new Audio();
    const url = URL.createObjectURL(blob);
    let settled = false;
    const done = (d) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) ? d : 0);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(0);
    setTimeout(() => done(0), 5000);
    audio.src = url;
  });
}

/**
 * Prepares picked files for import. Each result has either an `error` or the
 * `blob`, `mimeType`, `createdAt`, `duration` and `dateSource` needed for an entry.
 */
export async function readFiles(files) {
  const results = [];
  for (const file of files) {
    const mimeType = mimeFor(file);
    if (!mimeType) {
      results.push({ name: file.name, size: file.size, error: 'Not an audio format Gemini can read' });
      continue;
    }
    // Copy the bytes now. Safari can lose access to a picked file later, so a stored
    // reference to it would stop working.
    let bytes;
    try {
      bytes = await file.arrayBuffer();
    } catch {
      results.push({ name: file.name, size: file.size, error: 'Couldn’t read this file' });
      continue;
    }
    const info = mimeType === 'audio/mp4' ? await mp4Info(file) : {};
    const fromName = dateFromName(file.name);
    const createdAt = info.createdAt ?? fromName ?? file.lastModified ?? Date.now();
    results.push({
      name: file.name,
      size: file.size,
      mimeType,
      blob: new Blob([bytes], { type: mimeType }),
      createdAt,
      dateSource: info.createdAt ? 'recording' : fromName ? 'name' : 'file',
      duration: info.duration || await mediaDuration(file),
    });
  }
  return results.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}
