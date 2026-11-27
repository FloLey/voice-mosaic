"""The reconstruction: a target sound rebuilt by playing real recordings on top of each other.

Rules: every recording laid down plays CONTINUOUSLY, exactly as recorded (never transposed, never stretched),
for at least `seg` seconds (or until it has died away); about `layers` of them sound at once; a percussive recording starts at its
attack; the volume of a recording may follow the target in steps of `follow` seconds.

How: every STFT frame of every recording is a "grain" (one column of the dictionary W). A "stretch" is a run
of consecutive grains of one recording. The target spectrogram V is fitted by a sum of stretches with
multiplicative updates in the power domain (convolutive NMF with fixed patterns; the continuity idea comes
from Driedger, Prätzlich & Müller, "Let It Bee", ISMIR 2015). The sound is then made by overlap-adding the
original samples of each grain, every stretch shifted by a few milliseconds to fall in phase with the target.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.ndimage import maximum_filter1d
from scipy.signal import get_window

from voicemosaic.audio import STFTSettings, spectrogram

SILENT_DB = -50.0        # frames of a sound this far below its loudest frame are not grains
MIN_NORM = 0.01          # grains quieter than 1 % of the median level of the set are dropped
POWER = 1.5              # the fit is done on |spectrum| ** POWER (independent sounds add roughly in power)


# ---------------------------------------------------------------------------
# grains: the pieces of the recordings
# ---------------------------------------------------------------------------
@dataclass
class Grains:
    W: np.ndarray            # (F, K) magnitude spectra, unit L2 norm columns
    norms: np.ndarray        # (K,) norm before normalisation
    frames: np.ndarray       # (K,) frame index inside the sound
    padded: np.ndarray       # the sound, padded like the STFT, so grain k starts at frames[k] * hop

def sound_grains(y: np.ndarray, st: STFTSettings) -> Grains:
    mag = spectrogram(y, st)
    e = np.linalg.norm(mag, axis=0)
    keep = np.nonzero(e > e.max() * 10 ** (SILENT_DB / 20))[0] if e.max() > 0 else np.zeros(0, int)
    W = mag[:, keep].astype(np.float32)
    norms = np.linalg.norm(W, axis=0)
    W /= np.maximum(norms, 1e-12)
    N = st.n_fft
    padded = np.pad(np.asarray(y, dtype=np.float32), (N // 2, N))
    return Grains(W, norms.astype(np.float32), keep, padded)

def neighbours(sound_of: np.ndarray, frame_of: np.ndarray, c: int) -> dict[int, np.ndarray]:
    """For each offset i in [-c, c] \\ {0}: index of the grain (same sound, frame + i), or -1. Vectorised:
    grains are looked up by the key sound * 1e6 + frame."""
    key = sound_of.astype(np.int64) * 1_000_000 + frame_of.astype(np.int64)
    order = np.argsort(key, kind="stable")
    sk = key[order]
    out = {}
    for i in range(-c, c + 1):
        if not i:
            continue
        want = key + i
        pos = np.clip(np.searchsorted(sk, want), 0, len(sk) - 1)
        hit = sk[pos] == want
        out[i] = np.where(hit, order[pos], -1)
    return out

def shortlist(W: np.ndarray, V: np.ndarray, sound_of: np.ndarray, frame_of: np.ndarray, per_frame: int = 24,
              spread: int = 8, max_grains: int = 6000, rank: np.ndarray | None = None) -> np.ndarray:
    """Pre-selection for big libraries: the grains worth solving for.

    For each target frame, the `per_frame` best SOUNDS (each by its best grain at that frame, cosine of
    the spectra) are kept, not the best grains: the many near-identical grains of one sustained sound
    must not crowd out the other sounds that are useful as layers. Each kept grain brings its neighbours
    +-`spread` (8 = about 0.5 s) in its own sound, so it can be played on, piece after piece. Below
    `max_grains` nothing is dropped.
    Grains of one sound must be contiguous in W (they are: sounds are concatenated)."""
    K = W.shape[1]
    if K <= max_grains:
        return np.arange(K)
    Vn = V / np.maximum(np.linalg.norm(V, axis=0, keepdims=True), 1e-12)
    C = W.T.astype(np.float32) @ Vn.astype(np.float32)                      # (K, T), W columns are unit norm
    starts = np.r_[0, np.nonzero(np.diff(sound_of))[0] + 1]
    best = np.maximum.reduceat(C, starts, axis=0) if rank is None else rank   # (n_sounds, T): who is useful when
    T = C.shape[1]
    m = min(per_frame, len(starts))
    top_sounds = np.argpartition(-best, m - 1, axis=0)[:m]                  # (m, T)
    keep = np.zeros(K, dtype=bool)
    lengths = np.diff(np.r_[starts, K])
    for t in range(T):
        for snd in top_sounds[:, t]:
            a = starts[snd]
            keep[a + int(np.argmax(C[a:a + lengths[snd], t]))] = True
    top = np.nonzero(keep)[0]
    for i, idx in neighbours(sound_of, frame_of, spread).items():
        ok = idx[top] >= 0
        keep[idx[top][ok]] = True
    return np.nonzero(keep)[0]

def loud_enough(norms: np.ndarray) -> np.ndarray:
    """Near-silent grains can be scaled up thousands of times to match a spectral shape, which turns their
    noise into loud clicks (heard on high piano tails). They are left out."""
    med = float(np.median(norms)) if len(norms) else 0.0
    return norms >= MIN_NORM * med

def diagonal_sum(H: np.ndarray, nb: dict[int, np.ndarray]) -> np.ndarray:
    """C[k, n] = sum_i H[grain(k, +i), n + i]: activations that continue the same sound."""
    C = H.copy()
    T = H.shape[1]
    for i, idx in nb.items():
        ok = idx >= 0
        if not ok.any() or abs(i) >= T:
            continue
        src = H[idx[ok]]
        if i > 0:
            C[ok, :T - i] += src[:, i:]
        else:
            C[ok, -i:] += src[:, :T + i]
    return C


# ---------------------------------------------------------------------------
# stretches: which recording plays when, and how loud
# ---------------------------------------------------------------------------
def _spread(A: np.ndarray, back: dict) -> np.ndarray:
    """H[k', t'] = sum_j A[grain(k', -j), t' - j]: where each stretch's grains fall."""
    H = A.copy()
    T = A.shape[1]
    for j, idx in back.items():                       # j = 1 .. length-1, idx[k'] = grain j steps before k'
        ok = idx >= 0
        if j < T and ok.any():
            H[ok, j:] += A[idx[ok], :T - j]
    return H

def _gather(G: np.ndarray, fwd: dict) -> np.ndarray:
    """adjoint of _spread: sum over the stretch that starts at (k, t)."""
    out = G.copy()
    T = G.shape[1]
    for j, idx in fwd.items():
        ok = idx >= 0
        if j < T and ok.any():
            out[ok, :T - j] += G[idx[ok], j:]
    return out

def sound_shapes(sound_of: np.ndarray, frame_of: np.ndarray, level: np.ndarray, fps: float
                 ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per corpus frame (frames of a recording contiguous, in order): is its recording PERCUSSIVE (it dies away:
    12 dB down half a second after its peak), the index of its ATTACK frame (first frame within 20 dB of the
    peak) and of its END (one past the last frame within 35 dB of the peak: after that it is silent).
    `level` is an energy per frame. A hi-hat must start at its attack; a held note may start anywhere."""
    K = len(sound_of)
    starts = np.r_[0, np.nonzero(np.diff(sound_of))[0] + 1]
    ends = np.r_[starts[1:], K]
    perc = np.zeros(K, dtype=bool); atk = np.zeros(K, dtype=np.int64); dead = np.zeros(K, dtype=np.int64)
    half = max(1, int(round(0.5 * fps)))
    for a, b in zip(starts, ends):
        e = level[a:b]
        pk = int(np.argmax(e))
        top = float(e[pk]) or 1.0
        loud = np.nonzero(e >= top * 1e-2)[0]
        alive = np.nonzero(e >= top * 10 ** -3.5)[0]
        later = e[min(pk + half, b - a - 1)] if b - a > 1 else 0.0
        perc[a:b] = (pk + half >= b - a) or (later < top * 10 ** -1.2)
        atk[a:b] = a + int(loud[0])
        dead[a:b] = a + int(alive[-1]) + 1
    return perc, atk, dead

def fit(V: np.ndarray, Wraw: np.ndarray, sound_of: np.ndarray, frame_of: np.ndarray, length: int = 10,
        layers: int = 8, power: float = 1.5, iterations: int = 30, spacing: int = 0, floor: float = 0.05,
        gmax: float = 4.0, start_ok: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Returns (A, H): volumes of the stretches (K, T) and the per-grain activations they imply (K, T),
    both as plain amplitude gains on the recordings.
    layers: at most this many stretches sounding at once. spacing: the same recording is not restarted
    within this many frames (default length // 2)."""
    eps = np.float32(1e-10)
    L = int(max(1, length))
    nb = neighbours(sound_of, frame_of, L - 1) if L > 1 else {}
    fwd = {j: nb[j] for j in range(1, L)}
    back = {j: nb[-j] for j in range(1, L)}
    Vp = V.astype(np.float32) ** power
    Wp = Wraw.astype(np.float32) ** power
    K, T = Wp.shape[1], Vp.shape[1]
    ones = _gather(np.repeat(Wp.sum(axis=0)[:, None], T, axis=1), fwd) + eps
    A = _gather(Wp.T @ Vp, fwd) / ones
    if start_ok is not None:                           # e.g. a percussive sound may only start at its attack
        A[~start_ok] = 0                               # (a zero stays zero under multiplicative updates)
    A *= float(Vp.sum()) / max(float((Wp @ _spread(A, back)).sum()), 1e-12)
    spacing = spacing or max(1, L // 2)
    starts = np.r_[0, np.nonzero(np.diff(sound_of))[0] + 1]
    gid = np.cumsum(np.r_[0, (np.diff(sound_of) != 0).astype(int)])

    cap = np.float32(gmax ** power)                    # a recording is never boosted beyond gmax

    def restrict(A, damp):
        # ranked by the ENERGY a stretch brings (volume x its own level), never by volume alone
        E = A * ones
        # one start per recording within `spacing` frames: the one that brings the most
        best = np.maximum.reduceat(E, starts, axis=0)
        keep = E >= maximum_filter1d(best, size=2 * spacing + 1, axis=1, mode="constant")[gid]
        if 0 < layers < K:
            # at most `layers` stretches sounding at once: a stretch stays if, on most of its duration, it is
            # among the `layers` strongest playing
            Pl = _spread(np.where(keep, E, 0), back)
            kth = -np.partition(-Pl, layers - 1, axis=0)[layers - 1:layers]
            inside = _gather(((Pl >= kth) & (Pl > 0)).astype(np.float32), fwd) / L
            keep &= inside >= 0.5
        return np.where(keep, A, A * damp)

    def update(A):
        H = _spread(A, back)
        return np.minimum(A * _gather(Wp.T @ (Vp / (Wp @ H + eps)), fwd) / ones, cap)

    for it in range(iterations):
        A = update(restrict(A, np.float32(1.0 - (it + 1) / iterations)))
    A = restrict(A, 0.0)
    E = A * ones
    A[E < floor * E.max(axis=0, keepdims=True)] = 0    # a stretch far weaker than the strongest starting then
    for _ in range(8):                                 # volumes of the survivors
        A = update(A)
    A = A ** (1.0 / power)
    return A, _spread(A, back)

def follow(Hg: np.ndarray, Wraw: np.ndarray, V: np.ndarray, sound_of: np.ndarray, frame_of: np.ndarray,
           perc: np.ndarray, step: int, power: float = 1.5, gmax: float = 4.0, iterations: int = 12) -> np.ndarray:
    """The volume follows the target. The stretches stay where they are and stay continuous, but the
    volume of a sound may move while it plays, in steps: it is constant over blocks of `step` frames (1 = free
    to move at every frame; a block as long as the stretch = one volume, as before). The overlap-add smooths the
    steps. Sounds flagged in `perc` keep their single volume.
    Each block is a proper tied multiplicative update (sum of numerators / sum of denominators over the block),
    so the fit can only improve. (A sliding window instead of blocks is NOT a valid update: silent frames get
    pushed up by their neighbours at every pass; measured worse than a fixed volume.)
    Hg: (K, T) plain amplitude gains of the stretches (from fit); returns the same shape."""
    eps = np.float32(1e-10)
    if not (Hg > 0).any():
        return Hg
    step = int(max(1, step))
    Vp, Wp = V.astype(np.float32) ** power, Wraw.astype(np.float32) ** power
    col = Wp.sum(axis=0)[:, None] + eps
    Hp = Hg.astype(np.float32) ** power
    T = Hp.shape[1]
    nb = neighbours(sound_of, frame_of, step - 1) if step > 1 else {}
    cap = np.float32(gmax ** power)
    for _ in range(iterations):
        U = Wp.T @ (Vp / (Wp @ Hp + eps))
        if step == 1:
            f = U / col
        else:
            num, den = Hp * U, Hp * col
            f = np.ones_like(Hp)
            for b0 in range(0, T, step):                         # tied inside each block, along each stretch
                sl = slice(b0, min(T, b0 + step))
                f[:, sl] = diagonal_sum(num[:, sl], nb) / np.maximum(diagonal_sum(den[:, sl], nb), 1e-20)
        f[perc] = 1.0
        Hp = np.minimum(Hp * f, cap)
    return Hp ** (1.0 / power)


# ---------------------------------------------------------------------------
# from the plan to the sound
# ---------------------------------------------------------------------------
def align_shifts(H: np.ndarray, sound_of: np.ndarray, frame_of: np.ndarray, padded: list, st: STFTSettings,
                 target: np.ndarray, max_shift: int = 512, per_run: bool = False) -> np.ndarray:
    """Micro time shift (in samples, within +-max_shift ~ 12 ms) of every active grain so that its waveform
    falls in phase with the target's at the place it is laid: the shift that maximises the correlation of the
    windowed grain with the windowed target. The grain is still the real recording, read a few ms earlier or
    later; nothing is transposed. With grains in phase with the same reference, the overlap-add stops
    cancelling at random, which was the main loss.
    Returns (K, T) int16 shifts (0 where H is 0). per_run: one shift for a whole continuous stretch."""
    N, hop, D = st.n_fft, st.hop_length, int(max_shift)
    win = get_window(st.window, N, fftbins=True).astype(np.float32)
    tp = np.pad(np.asarray(target, dtype=np.float32), (N // 2, N + hop * (H.shape[1] + 1)))
    ks, ns = np.nonzero(H)
    shifts = np.zeros(H.shape, dtype=np.int16)
    L = 1 << int(np.ceil(np.log2(N + 2 * D)))
    corr_all = np.zeros((len(ks), 2 * D + 1), dtype=np.float32) if per_run else None
    for c0 in range(0, len(ks), 1024):
        kk, nn = ks[c0:c0 + 1024], ns[c0:c0 + 1024]
        S = np.zeros((len(kk), L), dtype=np.float32)
        Tw = np.zeros((len(kk), L), dtype=np.float32)
        for j, (k, n) in enumerate(zip(kk, nn)):
            src = padded[sound_of[k]]
            a = int(frame_of[k]) * hop - D
            lo, hi = max(a, 0), min(a + N + 2 * D, len(src))
            if hi > lo:
                S[j, lo - a:hi - a] = src[lo:hi]
            Tw[j, :N] = tp[n * hop:n * hop + N] * win * win
        C = np.fft.irfft(np.fft.rfft(S, axis=1) * np.conj(np.fft.rfft(Tw, axis=1)), n=L, axis=1)[:, :2 * D + 1]
        if per_run:
            corr_all[c0:c0 + len(kk)] = C * H[kk, nn][:, None]
        else:
            shifts[kk, nn] = (np.argmax(C, axis=1) - D).astype(np.int16)
    if per_run:
        nb = neighbours(sound_of, frame_of, 1)
        prv = nb[-1]
        pos = {(int(k), int(n)): j for j, (k, n) in enumerate(zip(ks, ns))}
        run_of = np.arange(len(ks))
        order = np.argsort(ns, kind="stable")
        for j in order:                                   # a grain continuing its previous grain joins its run
            k, n = int(ks[j]), int(ns[j])
            if n > 0 and prv[k] >= 0 and (int(prv[k]), n - 1) in pos:
                run_of[j] = run_of[pos[(int(prv[k]), n - 1)]]
        tot = np.zeros((len(ks), 2 * D + 1), dtype=np.float32)
        np.add.at(tot, run_of, corr_all)
        best = np.argmax(tot, axis=1) - D
        shifts[ks, ns] = best[run_of].astype(np.int16)
    return shifts

def render(H: np.ndarray, gains_norm: np.ndarray, sound_of: np.ndarray, frame_of: np.ndarray,
           padded: list[np.ndarray], st: STFTSettings, length: int, shifts: np.ndarray | None = None) -> np.ndarray:
    """Overlap-add the original (windowed) samples of every active grain at its frame position, each read
    `shifts` samples earlier or later in its recording when given (see align_shifts)."""
    N, hop = st.n_fft, st.hop_length
    win = get_window(st.window, N, fftbins=True).astype(np.float32)
    T = H.shape[1]
    out = np.zeros(T * hop + N, dtype=np.float32)
    wsum = np.zeros_like(out)
    for n in range(T):
        wsum[n * hop:n * hop + N] += win
    ks, ns = np.nonzero(H)
    g_all = H[ks, ns] / np.maximum(gains_norm[ks], 1e-12)
    for k, n, g in zip(ks, ns, g_all):
        src = padded[sound_of[k]]
        f = int(frame_of[k]) * hop + (int(shifts[k, n]) if shifts is not None else 0)
        lo, hi = max(f, 0), min(f + N, len(src))
        if hi <= lo:
            continue
        out[n * hop + lo - f:n * hop + hi - f] += g * src[lo:hi] * win[lo - f:hi - f]
    out /= np.maximum(wsum, 0.1 * float(wsum.max()))
    return out[N // 2:N // 2 + length]


@dataclass
class Settings:
    seg: float = 0.2         # a recording plays at least this long (seconds)
    layers: int = 20         # about this many recordings at once (a few more may overlap for a moment)
    follow: float = 0.03     # the volume of a recording follows the target in steps of this (0 = one volume)
    size: str = "music"      # "music": 93 ms frames; "speech": 46 ms frames (for things that move fast)
    floor: float = 0.1       # a recording far weaker than the strongest one starting then is dropped
    gmax_db: float = 12.0    # a recording is never boosted beyond this


SR = 44100
SIZES = {"speech": STFTSettings(SR, 2048, 662), "music": STFTSettings(SR, 4096, 1323)}


BLOCK_S, OVERLAP_S = 20.0, 1.0      # a long target is rebuilt in blocks (memory), crossfaded over the overlap


def _block(target: np.ndarray, corpus: tuple, st: STFTSettings, s: Settings) -> tuple[np.ndarray, np.ndarray, int, int]:
    """One block: (sound at the level the fit gives it, (grains, frames) gains, grain-frames played, stretches)."""
    W, norms, frame_of, sound_of, padded = corpus
    hop_s = st.hop_length / st.sample_rate
    S = spectrogram(target, st).astype(np.float64)
    gmax = float(10 ** (np.clip(s.gmax_db, 0, 30) / 20))
    L = max(2, int(round(float(np.clip(s.seg, 0.06, 3.0)) / hop_s)))
    pick = shortlist(W, S, sound_of, frame_of, per_frame=6, spread=int(min(max(12, 0.6 * L), 24)))
    norms, frame_of, sound_of = norms[pick], frame_of[pick], sound_of[pick]
    Wr = W[:, pick] * norms[None, :]                     # not normalised: the recording's own dynamics are kept
    perc, atk, _ = sound_shapes(sound_of, frame_of, norms.astype(np.float64) ** 2, 1.0 / hop_s)
    start_ok = ~perc | (np.arange(len(sound_of)) <= atk)
    A, _ = fit(S, Wr, sound_of, frame_of, length=L, layers=int(np.clip(s.layers, 1, 60)), power=POWER,
               floor=s.floor, gmax=gmax, start_ok=start_ok)
    nb = neighbours(sound_of, frame_of, max(L - 1, 1))
    H = _spread(A, {j: nb[-j] for j in range(1, L)})     # plain amplitude gain of every grain at every frame
    if s.follow > 0:
        H = follow(H, Wr, S, sound_of, frame_of, np.zeros(len(sound_of), bool), int(round(s.follow / hop_s)), POWER, gmax)
    Hn = H * norms[:, None]
    shifts = align_shifts(Hn, sound_of, frame_of, padded, st, target, 512, per_run=True)
    y = render(Hn, norms, sound_of, frame_of, padded, st, len(target), shifts)
    act = np.zeros((len(padded), Hn.shape[1]), np.float32)
    np.add.at(act, sound_of, Hn.astype(np.float32))
    return y, act, int((H > 0).sum()), int((A > 0).sum())


def rebuild(target: np.ndarray, sounds: list[np.ndarray], s: Settings = Settings(), progress=lambda done: None
            ) -> tuple[np.ndarray, dict]:
    """`target` and `sounds` are mono float32 at SR. Returns the rebuilt sound (same length, peak 0.89) and
    {"activity": (n_sounds, frames) how loud each recording plays, "hop_s", "layers", "run_s", "sounds_used"}.
    `progress` is called with the share done (0..1) after each block."""
    st = SIZES[s.size]
    hop, hop_s = st.hop_length, st.hop_length / st.sample_rate
    grains = [sound_grains(y, st) for y in sounds]
    W = np.concatenate([g.W for g in grains], axis=1)
    norms = np.concatenate([g.norms for g in grains])
    frame_of = np.concatenate([g.frames for g in grains])
    sound_of = np.concatenate([np.full(g.W.shape[1], k) for k, g in enumerate(grains)])
    loud = loud_enough(norms)
    corpus = (W[:, loud], norms[loud], frame_of[loud], sound_of[loud], [g.padded for g in grains])
    step, over = int(round(BLOCK_S / hop_s)), int(round(OVERLAP_S / hop_s))      # in frames
    n_blocks = max(1, int(np.ceil((len(target) / hop - over) / step)))
    y = np.zeros(len(target), np.float32)
    activity = np.zeros((len(sounds), len(target) // hop + 2), np.float32)
    played = stretches = 0
    for b in range(n_blocks):
        a = b * step * hop
        yb, act, p, n = _block(target[a:a + (step + over) * hop] if b < n_blocks - 1 else target[a:], corpus, st, s)
        act = act[:, :activity.shape[1] - b * step]
        fade_y, fade_a = np.ones(len(yb), np.float32), np.ones(act.shape[1], np.float32)
        if b:                                             # fade in over what the previous block faded out
            fade_y[:over * hop], fade_a[:over] = np.linspace(0, 1, over * hop), np.linspace(0, 1, over)
        if b < n_blocks - 1:
            fade_y[step * hop:] = np.linspace(1, 0, len(yb) - step * hop)
            fade_a[step:] = np.linspace(1, 0, max(0, act.shape[1] - step))
        y[a:a + len(yb)] += yb * fade_y
        activity[:, b * step:b * step + act.shape[1]] += act * fade_a
        played, stretches = played + p, stretches + n
        progress((b + 1) / n_blocks)
    y = (y * 0.89 / max(float(np.abs(y).max()), 1e-9)).astype(np.float32)
    return y, {"activity": activity, "hop_s": hop_s, "layers": float((activity > 0).sum(axis=0).mean()),
               "run_s": float(played / max(1, stretches) * hop_s),
               "sounds_used": int((activity.sum(axis=1) > 1e-3 * max(float(activity.sum()), 1e-12)).sum())}
