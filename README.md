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

## Importing recordings from iPhone Voice Memos

1. In Voice Memos, open a recording, tap **⋯ → Share → Save to Files**. To do several at once,
   tap **Edit** in the list, select them, then **Share → Save to Files**.
2. In the app, open **Settings** (the gear), tap **Import recordings…** and pick the files.
3. Check the dates and tap **Add to journal**.

The recording time is read from inside the `.m4a` file, so it's usually already right. If the
app could only use the file's saved date, it says *please check the date*. Importing the same
file twice is caught and skipped.

Recordings over about 14 MB go through Gemini's Files API rather than being sent inline. Gemini
deletes uploaded files after 48 hours. Voice Memos' *Lossless* quality setting makes very large
files, so keep it on *Compressed*. Multi-track `.qta` recordings can't be read by Gemini.

## Run locally

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

`localhost` counts as secure, so the microphone works. For testing on your phone, use the hosted version.

## Files

| File | What it does |
|---|---|
| `app.js` | UI, recording flow, transcription and backup queue |
| `recorder.js` | MediaRecorder with pause and a level meter |
| `wake.js` | Keeps the screen on while recording or transcribing |
| `import.js` | Reads picked audio files and finds when each was recorded |
| `narrate.js` | Reads the coherent version aloud with Gemini TTS |
| `gemini.js` | Prompts for transcribing, the coherent version and corrections; streaming requests, uploads and error handling |
| `github.js` | Markdown + audio backup through the GitHub contents API |
| `db.js` | IndexedDB storage |
| `sw.js` | Offline app shell |
| `tools/make-icons.mjs` | Regenerates the PNG icons (`node tools/make-icons.mjs`) |

To change the transcription style (e.g. keep "uhm", or add a summary), edit `PROMPT` in `gemini.js`.
After changing any app file, bump `CACHE` in `sw.js` so installed copies pick it up.

## Word for word, or coherent
Each note opens on the **word-for-word** transcript, which you can edit. Each paragraph has the
time it starts in the recording beside it; tap the time to hear that part, which helps when
fixing words Gemini got wrong. Gemini writes the times while transcribing, so notes written out
before this feature have none until you use *Transcribe again…*. Typing a blank line in a
paragraph splits it; the new part has no time. The times are kept on the phone only. The **Coherent** tab at
the top writes out, in plain English, what you were getting at: a short *In short* summary, your
thoughts grouped under headings, and any intentions you mentioned. It reads as you talking,
in the first person and present tense, as you'd have sounded speaking in clear sentences. It's written from the
word-for-word text the first time you open the tab, then kept. If you edit the word-for-word
text afterwards, it offers to update. The coherent version is also saved to GitHub, below the
transcript in the same Markdown file.

## Correcting mistakes
You can fix words by hand in the word-for-word text, or tap **Correct…** at the top of a note
and tell Gemini what it got wrong, in your own words: *"It's Stellenbosch, not Stella Bush"*, or
*"I'm not worried about work, I'm looking forward to it"*. Gemini corrects the word-for-word text
(every place the same mistake was made, keeping the paragraph times), then rewrites the coherent
version with the same explanation, keeping the rest as it was. If what you say is only about the
coherent version, the word-for-word text is left alone. Gemini works from the text, not the
recording, so say what you actually said. The prompts are `CORRECT_PROMPT` and `REVISE_PROMPT` in
`gemini.js`.

## Hearing it read aloud
On the **Coherent** tab, **Listen** reads the coherent version aloud with Gemini 3.8 Flash TTS,
in the voice of a British professor reading from a book in his study. The voice is designed once
from a description (`NARRATOR_DESCRIPTION` in `narrate.js`) and reused; Gemini keeps designed
voices for a year. If voice design isn't available on your key, it falls back to the built-in
*Sadaltager* voice, asked for a British accent. The *In short* summary isn't read; the reading
starts at the first heading.

To use another voice, open **Settings → Reading aloud** and pick one of Gemini's 30 built-in
voices (the list is `VOICES` in `narrate.js`). **Hear this voice** plays a short sample first.
Readings already saved in another voice are made again the next time you play them.

Each section is read separately, so playback starts after the first one rather than the whole
reading. The finished reading is saved on the phone with the note, so playing it again costs
nothing. It isn't backed up to GitHub, because it can always be made again. A few minutes of
reading is a few MB.

## When transcription fails
- Progress shows on each note: sending the audio (with %), Gemini listening, then the words
  arriving live as they're written.
- Temporary problems (lost connection, Gemini overloaded, rate limits) are retried automatically
  after 20 s, 1 min, 5 min and 15 min. Anything else shows **Try again**, and *Transcribe again…*
  in a note lets you pick a different model.
- **Cancel** stops a note that's being written out, or one still waiting its turn. A note that
  already had text keeps it; otherwise it shows **Transcribe** for when you want it.
- If a note's audio can no longer be read on the phone, the note says so and offers
  **Choose the recording**. Importing the same file again does the same. Either way the note
  keeps its date and any text.
- Transcription and GitHub backup run separately, so a slow backup never holds up a transcript.
- The screen stays on while notes are being written out. If the phone still sends the app to
  the background, that try is not counted as a failure and picks up when you return.
  (Keeping the screen on from a home-screen app needs iOS 18.4 or later.)

## Good to know
- Keep the screen on while recording. The app asks for a wake lock, but some phones stop the
  microphone when they lock anyway.
- The app does not restore entries from GitHub on a new phone yet. Your journal is still all
  there in the repo as readable Markdown and audio.
