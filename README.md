# Voice Mosaic

Record your voice sound by sound, then rebuild any sound (a song, a sentence) by playing those recordings on top of
each other. No recording is ever modified: never transposed, never stretched. Everything you hear in the result is
your voice.

## Start

You need [uv](https://docs.astral.sh/uv/) and [FFmpeg](https://ffmpeg.org/) (to read mp3, m4a… and for the video).
On a Mac: `brew install uv ffmpeg`.

One command, from the folder of the project:

```bash
uv run voice-mosaic
```

The first time, it installs Python and the libraries by itself (about a minute). Then it starts the app and opens
http://127.0.0.1:8075 in your browser. `Ctrl+C` in the terminal stops it. Nothing leaves your computer.

| Option | What it does |
|---|---|
| `--port 9000` | Another port than 8075. |
| `--host 0.0.0.0` | Also reachable from the other devices of your network. A phone's browser only gives the microphone to an `https` page, so recording from a phone needs an https address in front (for example `tailscale serve`). |
| `--no-browser` | Does not open the page. |
| `VOICE_MOSAIC_DATA=/path uv run voice-mosaic` | Keeps the libraries and results in another folder than `data/`. |

The tests: `uv run pytest`.

## 1. Record (the "Record" tab)

A **library** is a set of sounds. There are two kinds.

### A voice library, recorded sound by sound

1. **New library**: give a name, then either let the app measure your range (you sing your lowest note, then your
   highest) or, if you know it, give the two notes yourself. The app deduces the rest and draws up the list of sounds to record (about 200 for two
   octaves in French, 260 in English):
   - two vowels ("aah" and "ooo") sung on every note of your range;
   - the other vowels on one octave around where your voice speaks (taken as a third of the way up your range);
   - the held consonants (m, n, l, v, z…) on five notes, and in English the vowels that move (day, my, boy, now);
   - the breaths (s, sh, f…) and the plosives (p, t, k, b, d, g…), without a note.

   **Sounds of** chooses the language the sounds come from: English or French.
2. Pick a **series**, put headphones on, click **Record**. The app waits until you hold the right note (within a
   quarter tone), keeps the take when you stop and moves on to the next sound. Hold each sound for about three
   seconds.
3. The **graph** shows the pitch you sing, live, over the last six seconds: stay in the green band. The background
   turns red while a take is being recorded.
4. Each held note gets a **mark out of 100**, on its best second: 40 points for being on the note, 40 for holding
   it steady, 20 for an even volume. The mark is written on the sound's chip (green from 70, orange below: sing it
   again), and the list of series shows what is done and the average mark of each series. You can replay, redo or
   delete each take. "By hand" records without waiting for the note.
5. **Keep the note in my headphones while I sing** plays the note for as long as the app listens. With headphones
   only: on loudspeakers the microphone would record it with your voice.
6. **Film my face too** (off by default) also keeps a small silent video of each take, for whoever wants to make a
   film out of it later.

Tips: a quiet room, always the same distance to the microphone, not too loud (the app warns when the sound clips).
The browser's automatic processing (noise reduction, automatic volume) is switched off.

To add a language, add an entry to `SOUNDS` at the top of `voicemosaic/library.py`: it appears in the page by
itself.

### A library of audio files

Choose "audio files" when creating the library, then add files, as many as you like at once: pick them, pick a
whole folder, or drop them on the page. One sound per file (a note of an instrument, a noise, a word). Each file is
kept whole, up to its first 20 seconds.

## 2. Rebuild (the "Rebuild" tab)

Tick the libraries to use (their sounds are pooled), drop an audio file, choose the settings, click **Rebuild**.
With 200 sounds, 20 seconds of music take about 10 seconds to compute, a 4-minute song about a minute and around
3 GB of memory.

| Setting | Effect |
|---|---|
| Start, length | The part to rebuild. Empty length = to the end. |
| Shortest sound | Every recording played lasts at least this long (unless it dies away first). Short (0.1 s): closer to the original, the voice is less recognisable. Long (0.5 s): you really hear singing, less precise. |
| Sounds at once | About how many recordings overlap. 1 = one voice at a time; 20 to 50 = a choir. It is a target, not a wall: the real number is shown in the result. |
| Favour | The sound is analysed in slices. "The right notes (music)": 93 ms slices, long enough to tell two neighbouring notes apart, even low ones, but anything faster than that is blurred. "The right timing (speech)": 46 ms slices, which follow consonants and fast syllables, but tell low notes apart less well. |
| The volume follows the original | The volume of each recording may move while it plays. Off: one volume per recording. |

The result lets you listen to the original and to the rebuilt sound, with a few figures: how many sounds were
used, how many play at once, the mean length of a sound, and two measures between 0 and 100 % (lower is better):
**extra** (what is heard in the copy and is not in the original) and **missing** (what is in the original and the
copy lacks). Both are given twice:

- **As the ear judges it**: on loudness, counting only the part of a gap that sticks out, and ignoring an extra
  sound that a louder one next to it hides. A good copy of a song is under 10 %.
- **Strict, on the spectrogram**: any place where the copy is more than 6 dB away from the original counts in
  full. The same copy is often at 20 to 30 %.

They compare spectrograms; they do not replace listening.

A long sound is rebuilt in blocks of 20 seconds that overlap by one second and are crossfaded, so a recording
never plays across the join between two blocks.

## Where the files are

Everything is in `data/` (never sent to git: your voice is personal data). For another folder:
`VOICE_MOSAIC_DATA=/path uv run voice-mosaic`.

```
data/<library>/library.json       the list of sounds and what is recorded
data/<library>/audio/007.wav      one take per sound (24 bit, 44.1 kHz, mono)
data/<library>/video/007.mp4      its video, when asked for
data/_results/<date>/target.wav   the original part
data/_results/<date>/copy.wav     the rebuilt sound
data/_results/<date>/activity.npz how loud each recording plays at each instant (for an animation)
```

`activity.npz` holds `activity` (recordings × instants), `hop_s` (length of an instant in seconds) and `sounds`
(`<library>/<number>` of each recording, as in `library.json`).

## From a phone

Browsers give the microphone only to pages at `http://localhost` or over HTTPS. The server listens on the computer
only; to record from a phone, put an HTTPS address in front of it, for example with
[Tailscale](https://tailscale.com/kb/1312/serve): `tailscale serve --bg --https=8443 http://localhost:8075`.
There is no password: do not expose it to the Internet.

## The code

| File | Role |
|---|---|
| `voicemosaic/engine.py` | The reconstruction (`rebuild`). The principle is explained at the top of the file. |
| `voicemosaic/audio.py` | Reading sounds, spectrograms, pitch measurement (YIN), the "extra / missing" measures. |
| `voicemosaic/library.py` | The libraries: the list of sounds to record and the takes on disk. |
| `voicemosaic/server.py` | The web server (FastAPI). |
| `voicemosaic/static/` | The page: `index.html`, `app.js`, `style.css`, no dependency. |

From Python, without the page:

```python
from voicemosaic.audio import load_audio
from voicemosaic.engine import SR, Settings, rebuild

target = load_audio("song.mp3", SR)
sounds = [load_audio(p, SR) for p in ["a.wav", "b.wav"]]
copy, info = rebuild(target, sounds, Settings(seg=0.2, layers=20))
```

The starting idea comes from Driedger, Prätzlich and Müller, "Let It Bee: Towards NMF-inspired Audio Mosaicing"
(ISMIR 2015).

## Licence

[MIT](LICENSE): use it, change it and share it freely, as long as you keep the copyright notice (© Florent Lejoly).
If you publish something made with it, a mention of Voice Mosaic is appreciated.
