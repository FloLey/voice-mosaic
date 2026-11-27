import numpy as np
import pytest

from voicemosaic import library

SR = 44100


def tone(midi: float, seconds: float = 2.0, sr: int = SR) -> np.ndarray:
    """A held note with a few harmonics and soft edges, like a sung vowel."""
    t = np.arange(int(seconds * sr)) / sr
    f = 440.0 * 2 ** ((midi - 69) / 12)
    y = sum(np.sin(2 * np.pi * f * h * t) / h for h in (1, 2, 3, 4))
    edge = np.minimum(1, np.minimum(t, t[-1] - t) / 0.05)
    return (0.2 * y * edge).astype(np.float32)


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setattr(library, "DATA", tmp_path)
    return tmp_path
