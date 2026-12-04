// Optional backup: each entry becomes a Markdown file plus its audio in a private GitHub repo.
//   journal/2026/12/2026-12-04-071203.md
//   journal/2026/12/2026-12-04-071203.webm
import { audioExt, blobToBase64, fileStem, fmtDuration, isoLocal, isReadable, timeLabel, longDate, UnreadableAudioError } from './util.js';

// Nothing should hold up the backup queue forever, however slow the connection.
const REQUEST_LIMIT_MS = 10 * 60 * 1000;

const API = 'https://api.github.com';

class GitHubError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function gh(token, url, init = {}) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body && { 'Content-Type': 'application/json' }),
    },
  });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new GitHubError(body?.message || `GitHub returned ${res.status}`, res.status);
  return body;
}

const contentsUrl = (cfg, path) =>
  `${API}/repos/${cfg.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

async function currentSha(cfg, path) {
  try {
    return (await gh(cfg.token, contentsUrl(cfg, path))).sha;
  } catch (err) {
    if (err.status === 404) return undefined;
    throw err;
  }
}

async function putFile(cfg, path, content, message, sha) {
  const send = (s) => gh(cfg.token, contentsUrl(cfg, path), {
    method: 'PUT',
    body: JSON.stringify({ message, content, ...(s && { sha: s }) }),
  });
  try {
    return await send(sha);
  } catch (err) {
    // 409/422: the file changed or already exists remotely. Retry against its current version.
    if (err.status !== 409 && err.status !== 422) throw err;
    const latest = await currentSha(cfg, path);
    if (!latest || latest === sha) throw err;
    return send(latest);
  }
}

function toMarkdown(entry, audioName) {
  return `---
date: ${isoLocal(entry.createdAt)}
duration: "${fmtDuration(entry.duration)}"
audio: ${audioName}
---

# ${entry.title || 'Untitled'}

*${longDate(entry.createdAt)}, ${timeLabel(entry.createdAt)}*

${entry.transcript || ''}

[Listen](./${encodeURIComponent(audioName)})
${entry.coherent?.text ? `
---

## Coherent

${entry.coherent.text.replace(/^(#+) /gm, '#$1 ')}
` : ''}`;
}

export async function testConnection(cfg) {
  const repo = await gh(cfg.token, `${API}/repos/${cfg.repo}`);
  if (repo.permissions && !repo.permissions.push) throw new Error('This token can read the repo but not write to it.');
  return repo;
}

/**
 * Uploads whatever is missing for this entry. `save(patch)` is called after each
 * file so progress survives a failure halfway through.
 */
export async function syncEntry(cfg, entry, save) {
  const d = new Date(entry.createdAt);
  const dir = entry.remote?.dir
    ?? [cfg.folder, d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0')].filter(Boolean).join('/');
  const stem = fileStem(entry.createdAt);
  const audioName = `${stem}.${audioExt(entry.mimeType)}`;
  const label = `${longDate(entry.createdAt)} ${timeLabel(entry.createdAt)}`;
  let remote = { ...entry.remote, dir };

  if (!remote.audioSha) {
    if (!(await isReadable(entry.audio))) throw new UnreadableAudioError();
    const res = await putFile(cfg, `${dir}/${audioName}`, await blobToBase64(entry.audio), `Voice note, ${label}`);
    remote = { ...remote, audioPath: `${dir}/${audioName}`, audioSha: res.content.sha };
    await save({ remote, syncError: null });
  }

  if (entry.status === 'done' && entry.rev !== entry.syncedRev) {
    const mdPath = `${dir}/${stem}.md`;
    const markdown = await blobToBase64(new Blob([toMarkdown(entry, audioName)], { type: 'text/markdown' }));
    const title = entry.title ? ` — ${entry.title}` : '';
    const res = await putFile(cfg, mdPath, markdown, `Journal, ${label}${title}`, remote.mdSha);
    remote = { ...remote, mdPath, mdSha: res.content.sha };
    await save({ remote, syncedRev: entry.rev, syncError: null });
  }
}

export async function deleteRemote(cfg, entry) {
  for (const path of [entry.remote?.mdPath, entry.remote?.audioPath].filter(Boolean)) {
    const sha = await currentSha(cfg, path);
    if (!sha) continue;
    await gh(cfg.token, contentsUrl(cfg, path), {
      method: 'DELETE',
      body: JSON.stringify({ message: `Remove ${path.split('/').pop()}`, sha }),
    });
  }
}
