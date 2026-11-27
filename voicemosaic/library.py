"""Libraries of sounds. Two kinds:
  * "voice": the list of sounds to record is planned up front (one sound = one vowel or consonant, on one note or
    without note) and filled take by take in the browser;
  * "sounds": any audio files, added as they come (an instrument note by note, noises, another voice...).

    data/<library>/library.json     the plan and what is recorded
    data/<library>/audio/<id>.wav   one take per sound, 24 bit, 44.1 kHz mono, never retuned
    data/<library>/video/<id>.mp4   its picture, only when the singer asked for it
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import time
import unicodedata
from pathlib import Path

import numpy as np
import soundfile as sf

from voicemosaic.audio import freq_to_midi, load_audio, midi_to_freq, midi_to_name, steady_pitch, take_mark

SR = 44100
MAX_SOUND_S = 20.0          # a file of a "sounds" library is one sound (a note, a noise), not a whole piece
DATA = Path(os.environ.get("VOICE_MOSAIC_DATA") or Path(__file__).resolve().parent.parent / "data")

# The sounds asked for, per language: (key, what the singer is asked to say).
#   sung: on every note of the singing range        spoken: on an octave around the speaking pitch
#   voiced: held consonants, on 5 notes             glides (optional): vowels that move, said slowly, on 5 notes
#   breaths and plosives: no note
# To add a language, add an entry here: it shows up in the page by itself.
SOUNDS = {
    "en": {
        "name": "English",
        "sung": [("ah", "aah (father)"), ("oo", "ooo (food)")],
        "spoken": [("ee", "eee (see)"), ("ih", "ihh (sit)"), ("eh", "ehh (bed)"), ("a", "aaa (cat)"), ("uh", "uhh (cup)"),
                   ("o", "ooh (hot)"), ("aw", "aww (law)"), ("oh", "ohh (go)"), ("u", "uuh (book)"), ("er", "errr (bird)")],
        "voiced": [("m", "mmmm"), ("n", "nnnn"), ("ng", "nggg (sing)"), ("l", "llll"), ("r", "rrrr (red)"), ("v", "vvvv"),
                   ("z", "zzzz"), ("zh", "zhhh (vision)"), ("dh", "thhh (this)")],
        "glides": [("ay", "ay, slowly (day)"), ("eye", "eye, slowly (my)"), ("oy", "oy, slowly (boy)"),
                   ("ow", "ow, slowly (now)")],
        "breaths": [("s", "ssss"), ("sh", "shhh"), ("f", "ffff"), ("th", "thhh (think)"), ("h", "hhhh (breath)")],
        "plosives": [("p", "p!"), ("t", "t!"), ("k", "k!"), ("b", "b!"), ("d", "d!"), ("g", "g!"), ("ch", "ch! (chin)"),
                     ("j", "j! (jump)")],
    },
    "fr": {
        "name": "Français",
        "sung": [("a", "aaa"), ("ou", "ouuu")],
        "spoken": [("é", "éééé"), ("è", "èèèè"), ("i", "iiii"), ("o", "oooo"), ("u", "uuuu"), ("eu", "euuu"),
                   ("an", "aaan"), ("on", "ooon"), ("in", "iiin")],
        "voiced": [("m", "mmmm"), ("n", "nnnn"), ("l", "llll"), ("v", "vvvv"), ("z", "zzzz"), ("j", "jjjj")],
        "breaths": [("s", "ssss"), ("ch", "chhh"), ("f", "ffff"), ("h", "hhhh (souffle)")],
        "plosives": [("p", "p !"), ("t", "t !"), ("k", "k !"), ("b", "b !"), ("d", "d !"), ("g", "g !")],
    },
}


def speaking_pitch(low: int, high: int) -> int:
    """Where a voice usually speaks: a third of the way up its singing range, at least half an octave above the
    lowest note (so the spoken octave around it stays singable)."""
    return low + max(6, round((high - low) / 3))


def plan(low: int, high: int, speak: int | None = None, lang: str = "en") -> list[dict]:
    """Every sound to record, in recording order. low/high: singing range (MIDI notes); speak: speaking pitch,
    deduced from the range when not given; lang: which sounds (a key of SOUNDS)."""
    low, high = min(low, high), max(low, high)
    speak = speaking_pitch(low, high) if speak is None else speak
    snd = SOUNDS[lang]
    out: list[dict] = []

    def add(key: str, say: str, group: str, midi: int | None):
        out.append({"id": len(out), "sound": key, "say": say, "group": group, "midi": midi,
                    "note": midi_to_name(midi) if midi is not None else "", "recorded": False})

    for key, say in snd["sung"]:
        for m in range(low, high + 1):
            add(key, say, f"“{say}” sung", m)
    for key, say in snd["spoken"]:
        for m in range(speak - 6, speak + 7):
            add(key, say, f"“{say}”", m)
    for key, say in snd["voiced"] + snd.get("glides", []):
        for m in sorted({speak - 6 + 3 * k for k in range(5)}):
            add(key, say, f"“{say}”", m)
    for kind, title in (("breaths", "Breaths"), ("plosives", "Plosives")):
        for key, say in snd[kind]:
            add(key, say, f"{title}: {', '.join(k for k, _ in snd[kind])}", None)
    return out


def slug(name: str) -> str:
    s = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:40]


class Library:
    def __init__(self, root: Path):
        self.root = root
        self.data = json.loads((root / "library.json").read_text())

    @property
    def kind(self) -> str:
        return self.data.get("kind", "voice")

    @property
    def sounds(self) -> list[dict]:
        return self.data["sounds"]

    @classmethod
    def create(cls, name: str, low: int | None = None, high: int | None = None, lang: str = "en") -> "Library":
        """With the lowest and highest notes: a voice library and its plan. Without: an empty library of files."""
        root = DATA / slug(name)
        if not slug(name) or slug(name).startswith("_"):
            raise ValueError("invalid name")
        if (root / "library.json").exists():
            raise FileExistsError(f"this library already exists: {slug(name)}")
        (root / "audio").mkdir(parents=True)
        (root / "library.json").write_text(json.dumps({"name": name, "kind": "sounds" if low is None else "voice",
                                                       **({} if low is None else {"language": lang}),
                                                       "sounds": [] if low is None else plan(low, high, lang=lang)},
                                                      indent=1, ensure_ascii=False))
        return cls(root)

    @classmethod
    def open(cls, lib: str) -> "Library":
        root = DATA / lib
        if slug(lib) != lib or not (root / "library.json").exists():
            raise KeyError(lib)
        return cls(root)

    @staticmethod
    def all() -> list["Library"]:
        return [Library(p.parent) for p in sorted(DATA.glob("*/library.json"))]

    def save(self) -> None:
        tmp = self.root / "library.json.tmp"
        tmp.write_text(json.dumps(self.data, indent=1, ensure_ascii=False))
        tmp.replace(self.root / "library.json")

    def audio_path(self, i: int) -> Path:
        return self.root / "audio" / f"{i:03d}.wav"

    def video_path(self, i: int) -> Path:
        return self.root / "video" / f"{i:03d}.mp4"

    def recorded(self) -> list[dict]:
        return [s for s in self.sounds if s["recorded"] and self.audio_path(s["id"]).exists()]

    def save_take(self, i: int, wav: Path, video: Path | None = None, video_offset: float = 0.0) -> dict:
        """Keep a take for sound `i` (it replaces the previous one). The sound is stored as sung; only its pitch
        is measured. Returns the sound's entry, with "warning" when something looks wrong."""
        s = self.sounds[i]
        y = load_audio(wav, SR)
        if len(y) < 0.3 * SR:
            raise ValueError("take too short")
        peak = float(np.abs(y).max())
        if peak < 0.003:
            raise ValueError("take almost silent: check the microphone")
        warning = "too loud: the sound clips, move away from the microphone" if peak > 0.99 else ""
        s.pop("freq", None), s.pop("cents", None), s.pop("mark", None)
        if s["midi"] is not None:
            mark = take_mark(y, SR, midi_to_freq(s["midi"]))
            if mark is not None:
                s["mark"] = mark
            f0, a, b = steady_pitch(y, SR, midi_to_freq(s["midi"]))
            if f0 <= 0:
                warning = warning or "no held note found in the take"
            else:
                s["freq"], s["cents"] = round(f0, 2), round(100 * (freq_to_midi(f0) - s["midi"]))
                if abs(s["cents"]) > 50:
                    warning = warning or f"closer to {midi_to_name(freq_to_midi(f0))} than to {s['note']}"
                elif b - a < 1.0:
                    warning = warning or "note held for less than a second"
        sf.write(self.audio_path(i), y, SR, subtype="PCM_24")
        self.video_path(i).unlink(missing_ok=True)
        s["video"] = False
        if video is not None:                           # the picture of the same moment, without sound
            self.video_path(i).parent.mkdir(exist_ok=True)
            r = subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{max(0.0, video_offset):.3f}", "-i", str(video),
                                "-t", f"{len(y) / SR:.3f}", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20",
                                str(self.video_path(i))], capture_output=True)
            s["video"] = r.returncode == 0 and self.video_path(i).exists()
            if not s["video"]:
                warning = warning or "the video could not be kept (FFmpeg)"
        s["recorded"], s["seconds"], s["at"] = True, round(len(y) / SR, 2), time.strftime("%Y-%m-%dT%H:%M:%S")
        self.save()
        return {**s, "warning": warning}

    def add_sound(self, src: Path, name: str) -> dict:
        """A file added to a library of sounds, kept whole (its first MAX_SOUND_S seconds), never modified."""
        y = load_audio(src, SR)[:int(MAX_SOUND_S * SR)]
        if len(y) < 0.05 * SR or float(np.abs(y).max()) < 0.003:
            raise ValueError("too short or silent")
        s = {"id": len(self.sounds), "sound": name[:60], "say": name[:60], "group": "Sounds", "midi": None, "note": "",
             "recorded": True, "video": False, "seconds": round(len(y) / SR, 2), "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
        sf.write(self.audio_path(s["id"]), y, SR, subtype="PCM_24")
        self.sounds.append(s)
        self.save()
        return s

    def delete_take(self, i: int) -> None:
        s = self.sounds[i]
        self.audio_path(i).unlink(missing_ok=True)
        self.video_path(i).unlink(missing_ok=True)
        for k in ("freq", "cents", "mark", "seconds", "at", "video"):
            s.pop(k, None)
        s["recorded"] = False
        self.save()
