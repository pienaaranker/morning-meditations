# Morning Meditations

A quiet PWA for morning voice notes. Tap, speak (Afrikaans, English, or both), tap again.
Gemini writes it out, and the text and audio become a journal entry.

No build step, no server, no dependencies. Plain HTML/CSS/JS modules.

## How storage works

1. **On the phone (always):** every entry, including its audio, is saved in IndexedDB first.
   Recording works offline; transcription waits until you're online.
2. **GitHub backup (optional, recommended):** each entry is committed to a private repo:

   ```
   journal/2026/12/2026-12-04-071203.md     ← title, date, transcript (front matter + Markdown)
   journal/2026/12/2026-12-04-071203.webm   ← the original audio
   ```

   The audio uploads as soon as you stop recording, so it's safe even if transcription fails.
   Edits to the text are committed once when you leave the entry.

Cost: nothing. Gemini's free tier covers a daily note easily, a private GitHub repo is free,
and at 32 kbps a 10-minute note is about 2.4 MB, roughly 0.5–1 GB a year.

## Setup (about 10 minutes, once)

### 1. Gemini key
Create a key at <https://aistudio.google.com/apikey>.

Note: on the **free tier, Google may use your inputs to improve its products**. If that matters
for a private journal, enable billing on the key's project. A few minutes of audio a day costs cents.

### 2. GitHub backup
1. Create a **private** repo, e.g. `journal`.
2. Create a fine-grained token at <https://github.com/settings/personal-access-tokens/new>:
   - Repository access: *Only select repositories* → `journal`
   - Permissions: **Contents → Read and write**
   - Expiration: the longest it allows, and put a reminder in your calendar.

### 3. Host the app (HTTPS is required for the microphone)
The easiest free option is GitHub Pages:

```sh
cd morning-meditations
git init && git add . && git commit -m "Morning Meditations"
gh repo create morning-meditations --public --source . --push
gh api -X POST repos/{owner}/morning-meditations/pages -f "source[branch]=main" -f "source[path]=/"
```

The app code has no secrets in it, so a public repo is fine; your key and token live only in the
phone's storage. (Cloudflare Pages or Netlify work just as well.)

Then, on your phone, open `https://<you>.github.io/morning-meditations/` and:
- **iPhone:** Share → *Add to Home Screen*
- **Android:** ⋮ → *Install app*

Open it from the home screen, tap the gear, and paste the Gemini key, repo (`you/journal`) and token.

Optional: in Google Cloud console, restrict the API key to the *Generative Language API* and to
your Pages domain as an HTTP referrer.

## Run locally

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

`localhost` counts as secure, so the microphone works. For testing on your phone, use the hosted version.

## Files

| File | What it does |
|---|---|
| `app.js` | UI, recording flow, transcription and backup queue |
| `recorder.js` | MediaRecorder with pause, a level meter and a screen wake lock |
| `gemini.js` | Transcription prompt and the `generateContent` call |
| `github.js` | Markdown + audio backup through the GitHub contents API |
| `db.js` | IndexedDB storage |
| `sw.js` | Offline app shell |
| `tools/make-icons.mjs` | Regenerates the PNG icons (`node tools/make-icons.mjs`) |

To change the transcription style (e.g. keep "uhm", or add a summary), edit `PROMPT` in `gemini.js`.
After changing any app file, bump `CACHE` in `sw.js` so installed copies pick it up.

## Good to know
- Keep the screen on while recording. The app asks for a wake lock, but some phones stop the
  microphone when they lock anyway.
- The app does not restore entries from GitHub on a new phone yet. Your journal is still all
  there in the repo as readable Markdown and audio.
