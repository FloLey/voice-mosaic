"""Sound in and out: loading, spectrograms, pitch, and two simple measures of a reconstruction."""
from __future__ import annotations

import subprocess
from dataclasses import dataclass
from math import gcd
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import get_window, resample_poly

NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def midi_to_freq(m: float) -> float:
    return 440.0 * 2 ** ((m - 69) / 12)


def freq_to_midi(f: float) -> float:
    return 69 + 12 * float(np.log2(f / 440.0))


def midi_to_name(m: float) -> str:
    m = int(round(m))
    return f"{NAMES[m % 12]}{m // 12 - 1}"


def load_audio(path: str | Path, sample_rate: int) -> np.ndarray:
    """Mono float32 at `sample_rate` (WAV/FLAC/OGG via soundfile, anything else via FFmpeg)."""
    try:
        y, sr = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception:
        cmd = ["ffmpeg", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", str(sample_rate), "-"]
        return np.frombuffer(subprocess.run(cmd, check=True, capture_output=True).stdout, dtype=np.float32).copy()
    y = y.mean(axis=1)
    if sr != sample_rate:
        g = gcd(sr, sample_rate)
        y = resample_poly(y, sample_rate // g, sr // g).astype(np.float32)
    return y


@dataclass
class STFTSettings:
    sample_rate: int = 44100
    n_fft: int = 4096                # 93 ms window: resolves low voice pitches
    hop_length: int = 1323           # 30 ms per frame at 44.1 kHz
    window: str = "hann"
    fmin: float = 20.0
    fmax: float = 16000.0


def stft(y: np.ndarray, st: STFTSettings) -> np.ndarray:
    """Complex STFT (n_fft // 2 + 1, T), centred frames, window-sum normalised."""
    win = get_window(st.window, st.n_fft, fftbins=True).astype(np.float32)
    y = np.pad(np.asarray(y, dtype=np.float32), (st.n_fft // 2, st.n_fft // 2))
    if len(y) < st.n_fft:
        y = np.pad(y, (0, st.n_fft - len(y)))
    n_frames = 1 + (len(y) - st.n_fft) // st.hop_length
    frames = np.lib.stride_tricks.sliding_window_view(y, st.n_fft)[::st.hop_length][:n_frames]
    return (np.fft.rfft(frames * win, axis=1).T * (2.0 / win.sum())).astype(np.complex64)


def spectrogram(y: np.ndarray, st: STFTSettings) -> np.ndarray:
    """Magnitudes (F, T) between fmin and fmax."""
    freqs = np.fft.rfftfreq(st.n_fft, 1.0 / st.sample_rate)
    return np.abs(stft(y, st))[(freqs >= st.fmin) & (freqs <= st.fmax)].astype(np.float32)


# ---------------------------------------------------------------------------
# pitch
# ---------------------------------------------------------------------------
def yin(frame: np.ndarray, sr: int, fmin: float = 50.0, fmax: float = 1500.0, threshold: float = 0.15) -> tuple[float, float]:
    """(f0, confidence 0..1) of a short piece of sound; f0 = 0 when no pitch is found. YIN (de Cheveigné & Kawahara
    2002): cumulative-mean-normalised difference, parabolic refinement."""
    x = np.asarray(frame, dtype=np.float64)
    x = x - x.mean()
    n = len(x)
    tau_min, tau_max = max(2, int(sr / fmax)), min(n // 2, int(sr / fmin) + 1)
    if tau_max <= tau_min + 2:
        return 0.0, 0.0
    w = n - tau_max
    fft_n = 1 << int(np.ceil(np.log2(n + w)))
    corr = np.fft.irfft(np.conj(np.fft.rfft(x[:w], fft_n)) * np.fft.rfft(x, fft_n), fft_n)[:tau_max + 1]
    cs = np.concatenate([[0.0], np.cumsum(x * x)])
    d = cs[w] + cs[np.arange(tau_max + 1) + w] - cs[np.arange(tau_max + 1)] - 2 * corr
    d[0] = 0
    cmnd = np.ones_like(d)
    cmnd[1:] = d[1:] * np.arange(1, tau_max + 1) / np.maximum(np.cumsum(d[1:]), 1e-12)
    seg = cmnd[tau_min:tau_max]
    below = np.nonzero(seg < threshold)[0]
    if len(below):
        i = int(below[0])
        while i + 1 < len(seg) and seg[i + 1] < seg[i]:      # walk to the local minimum
            i += 1
    else:
        i = int(np.argmin(seg))
        if seg[i] > 0.35:
            return 0.0, 0.0
    tau = i + tau_min
    a, b, c = cmnd[tau - 1], cmnd[tau], cmnd[min(tau + 1, tau_max)]
    den = a - 2 * b + c
    return float(sr / (tau + (0.5 * (a - c) / den if abs(den) > 1e-12 else 0.0))), float(np.clip(1 - cmnd[tau], 0, 1))


def steady_pitch(y: np.ndarray, sr: int, near: float = 0.0) -> tuple[float, float, float]:
    """(median f0, start s, end s) of the longest stretch of a take where a pitch is held; (0, 0, 0) if none.
    `near`: the expected frequency (the search stays within about an octave of it)."""
    fmin, fmax = (max(40.0, near / 2.2), near * 2.2) if near else (60.0, 1200.0)
    win, hop = int(2.5 * sr / fmin) * 2, int(0.02 * sr)
    f0 = np.array([yin(y[a:a + win], sr, fmin, fmax)[0] if a + win <= len(y) else 0.0
                   for a in range(0, max(1, len(y) - win), hop)])
    level = np.array([float(np.sqrt(np.mean(y[a:a + win] ** 2) + 1e-12)) for a in range(0, max(1, len(y) - win), hop)])
    ok = (f0 > 0) & (level > 0.1 * level.max())
    best, a = (0, 0), None
    for k in range(len(ok) + 1):                              # longest run of voiced frames
        if k < len(ok) and ok[k]:
            a = k if a is None else a
        elif a is not None:
            best, a = max(best, (k - a, a)), None
    n, a = best
    if n * hop / sr < 0.15:
        return 0.0, 0.0, 0.0
    return float(np.median(f0[a:a + n])), a * hop / sr, (a + n) * hop / sr + win / sr / 2


def take_mark(y: np.ndarray, sr: int, target: float) -> int | None:
    """A mark out of 100 for a held note, on its best second: 100, minus up to 40 for being off the note (50 cents
    = all 40), up to 40 for wobbling (a range of 100 cents = all 40) and up to 20 for an uneven volume (4 dB = all
    20), scaled down when part of that second has no clear pitch. None when no note is held."""
    fmin, fmax = max(40.0, target / 2.2), target * 2.2
    win, hop = int(2.5 * sr / fmin) * 2, int(0.02 * sr)
    starts = range(0, max(1, len(y) - win), hop)
    f0 = np.array([yin(y[a:a + win], sr, fmin, fmax)[0] if a + win <= len(y) else 0.0 for a in starts])
    db = np.array([10 * np.log10(float(np.mean(y[a:a + win] ** 2)) + 1e-12) for a in starts])
    loud = (db > db.max() - 20) & (db > -80)                 # the quiet edges and silence have no pitch worth marking
    cents = np.where((f0 > 0) & loud, 1200 * np.log2(np.maximum(f0, 1e-9) / target), np.nan)
    n = min(len(f0), int(round(1.0 * sr / hop)))
    best = None
    for a in range(0, len(f0) - n + 1, 5):
        c = cents[a:a + n]
        c = c[~np.isnan(c)]
        if len(c) < max(5, n // 2):
            continue
        off, wobble = float(np.mean(np.abs(c))), float(np.percentile(c, 95) - np.percentile(c, 5))
        raw = 100 - 40 * min(off / 50, 1) - 40 * min(wobble / 100, 1) - 20 * min(float(np.std(db[a:a + n])) / 4, 1)
        mark = round(max(0.0, raw) * min(1.0, len(c) / n / 0.9))
        best = mark if best is None else max(best, mark)
    return best


# ---------------------------------------------------------------------------
# measures of a reconstruction against its target
# ---------------------------------------------------------------------------
def _mel_db(y: np.ndarray, sr: int, n_fft: int = 2048, hop: int = 512, n_mels: int = 96) -> np.ndarray:
    P = np.abs(stft(y, STFTSettings(sr, n_fft, hop))) ** 2
    mel = lambda f: 2595 * np.log10(1 + f / 700)
    edges = 700 * (10 ** (np.linspace(mel(0), mel(sr / 2), n_mels + 2) / 2595) - 1)
    freqs = np.fft.rfftfreq(n_fft, 1 / sr)
    up = (freqs[None, :] - edges[:-2, None]) / np.maximum(edges[1:-1, None] - edges[:-2, None], 1e-9)
    down = (edges[2:, None] - freqs[None, :]) / np.maximum(edges[2:, None] - edges[1:-1, None], 1e-9)
    return 10 * np.log10(np.maximum(np.clip(np.minimum(up, down), 0, None) @ P, 1e-12))


def extra_missing(target: np.ndarray, copy: np.ndarray, sr: int) -> tuple[float, float]:
    """Two shares between 0 and 1, on a mel spectrogram, the copy brought to the target's loudness:
    extra = share of the copy's energy that is more than 6 dB above the target (things that should not be there);
    missing = share of the target's energy that the copy lacks by more than 6 dB."""
    A, B = _mel_db(target, sr), _mel_db(copy, sr)
    n = min(A.shape[1], B.shape[1])
    A, B = A[:, :n], B[:, :n]
    B = B + 10 * np.log10((10 ** (A / 10)).sum() / ((10 ** (B / 10)).sum() + 1e-12))
    Af, Bf = np.maximum(A, A.max() - 60), np.maximum(B, A.max() - 60)
    Ap, Bp = 10 ** (Af / 10), 10 ** (Bf / 10)
    return float(Bp[(Bf - Af) > 6].sum() / Bp.sum()), float(Ap[(Af - Bf) > 6].sum() / Ap.sum())


def heard_extra_missing(target: np.ndarray, copy: np.ndarray, sr: int) -> tuple[float, float]:
    """The same two shares as the ear would judge them, on 48 mel bands (40 Hz to 16 kHz) of loudness (power ** 0.3):
    missing = the loudness the copy lacks; extra = the loudness the copy has above what the original masks (a sound
    hides weaker ones in the bands next to it). Only the part of a gap that sticks out counts, and the copy is set
    to the volume that fits best. Both are divided by the loudness of the original."""
    st = STFTSettings(sr, 4096, 1323, fmin=0.0, fmax=sr / 2)
    mel = lambda f: 2595 * np.log10(1 + f / 700)
    edges = 700 * (10 ** (np.linspace(mel(40.0), mel(16000.0), 50) / 2595) - 1)
    freqs = np.fft.rfftfreq(st.n_fft, 1 / sr)
    up = (freqs[None, :] - edges[:-2, None]) / np.maximum(edges[1:-1, None] - edges[:-2, None], 1e-9)
    down = (edges[2:, None] - freqs[None, :]) / np.maximum(edges[2:, None] - edges[1:-1, None], 1e-9)
    bank = np.clip(np.minimum(up, down), 0, None).astype(np.float32)
    power = lambda y: bank @ (np.abs(stft(y, st)) ** 2)
    loud = lambda p: np.power(np.maximum(p, 0.0) + 1e-12, 0.3)
    T, R = power(target), power(copy)
    n = min(T.shape[1], R.shape[1])
    floor = float(T.max()) * 1e-6
    T, R = np.maximum(T[:, :n], floor), R[:, :n]
    db = 10 * np.log10(T + 1e-12)
    mask = db.copy()
    for d in range(1, 6):
        mask[d:] = np.maximum(mask[d:], db[:-d] - 12.0 * d)      # a low band masks the bands above it
        mask[:-d] = np.maximum(mask[:-d], db[d:] - 27.0 * d)     # and, less, the bands below
    cT = loud(T)
    cM = np.maximum(loud(10 ** ((mask - 12.0) / 10)), cT)
    best = None
    for g_db in np.arange(-12, 12.1, 1.0):
        cR = loud(np.maximum(R * 10 ** (g_db / 10), floor))
        under, over = float((np.maximum(cT - cR, 0) ** 2).sum()), float((np.maximum(cR - cM, 0) ** 2).sum())
        if best is None or under + over < best[0] + best[1]:
            best = (over, under)
    total = float((cT ** 2).sum())
    return best[0] / total, best[1] / total
