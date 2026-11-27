import numpy as np

from conftest import SR, tone
from voicemosaic.audio import extra_missing, heard_extra_missing, steady_pitch
from voicemosaic.engine import Settings, rebuild


def test_a_melody_is_rebuilt_with_the_right_notes():
    notes = [57, 60, 64, 67]
    sounds = [tone(m) for m in notes]
    target = np.concatenate([tone(m, 0.8) for m in (60, 67, 57)])
    y, info = rebuild(target, sounds, Settings(seg=0.3, layers=2))
    assert len(y) == len(target) and abs(float(np.abs(y).max()) - 0.89) < 1e-3
    hop = info["hop_s"]
    for k, want in enumerate((1, 3, 0)):                 # the loudest recording in the middle of each note
        a, b = int((k * 0.8 + 0.2) / hop), int((k * 0.8 + 0.6) / hop)
        assert int(info["activity"][:, a:b].sum(axis=1).argmax()) == want
    extra, missing = extra_missing(target, y, SR)
    assert extra < 0.2 and missing < 0.2
    heard = heard_extra_missing(target, y, SR)
    assert heard[0] < 0.2 and heard[1] < 0.2
    assert max(heard_extra_missing(target, target, SR)) < 1e-9


def test_layers_limits_how_many_recordings_play_at_once():
    """`layers` is a target, not a wall: a recording stays when it is among the `layers` strongest for most of its
    duration, so a few more may overlap for a moment."""
    sounds = [tone(m) for m in range(55, 67)]
    target = sum(tone(m, 1.5) for m in (55, 59, 62, 66))
    at_once = [float((rebuild(target, sounds, Settings(seg=0.3, layers=n, follow=0))[1]["activity"] > 0).sum(axis=0).mean())
               for n in (1, 4)]
    assert at_once[0] <= 1.5 and at_once[0] < at_once[1] <= 4.5


def test_steady_pitch():
    f0, a, b = steady_pitch(np.concatenate([np.zeros(SR // 2, np.float32), tone(57, 2.0)]), SR, 220.0)
    assert abs(f0 - 220.0) < 1.0 and 0.3 < a < 0.7 and b - a > 1.5
    assert steady_pitch(np.random.default_rng(0).normal(0, 0.1, SR).astype(np.float32), SR)[0] == 0


def test_a_long_sound_is_rebuilt_in_blocks_without_a_hole():
    sounds = [tone(m) for m in (57, 60, 64)]
    target = np.concatenate([tone(m, 1.0) for m in (57, 60, 64)] * 15)       # 45 s: three blocks
    done = []
    y, info = rebuild(target, sounds, Settings(seg=0.3, layers=2), done.append)
    assert len(y) == len(target) and done[-1] == 1.0 and len(done) == 3
    rms = [float(np.sqrt(np.mean(y[a:a + SR] ** 2))) for a in range(0, len(y) - SR, SR)]
    assert min(rms) > 0.5 * max(rms)                                         # the joins at 20 s and 40 s are not dips
    assert info["activity"].shape[1] >= len(target) // 1323


def test_a_steady_note_gets_a_better_mark_than_a_wobbly_or_wrong_one():
    from voicemosaic.audio import take_mark
    sr, t = 44100, np.arange(int(2.0 * 44100)) / 44100
    tone = lambda f: (0.3 * np.sin(2 * np.pi * np.cumsum(f) / sr)).astype(np.float32)
    steady = take_mark(tone(np.full(len(t), 220.0)), sr, 220.0)
    wobbly = take_mark(tone(220.0 * 2 ** (0.5 * np.sin(2 * np.pi * 5 * t) / 12)), sr, 220.0)
    wrong = take_mark(tone(np.full(len(t), 220.0 * 2 ** (1 / 12))), sr, 220.0)
    assert steady >= 95 and wobbly < steady - 20 and wrong <= 60
    assert take_mark(np.zeros(sr, np.float32), sr, 220.0) is None
