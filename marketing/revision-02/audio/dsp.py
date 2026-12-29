"""Filters, meters and files. Audio is float64, shape (samples, 2), unless a name says mono."""

import wave
from pathlib import Path

import numpy as np
from scipy.signal import butter, resample_poly, sosfilt, sosfiltfilt

from clock import SR

Array = np.ndarray


def db(x: float) -> float:
    return 10 ** (x / 20)


def to_db(x: float) -> float:
    return 20 * np.log10(max(float(x), 1e-12))


def highpass(x: Array, hz: float, order: int = 2) -> Array:
    return sosfilt(butter(order, hz, "high", fs=SR, output="sos"), x, axis=0)


def lowpass(x: Array, hz: float, order: int = 2) -> Array:
    return sosfilt(butter(order, hz, "low", fs=SR, output="sos"), x, axis=0)


def bandpass(x: Array, lo: float, hi: float, order: int = 2) -> Array:
    return sosfilt(butter(order, [lo, hi], "band", fs=SR, output="sos"), x, axis=0)


def _biquad(b: list[float], a: list[float]) -> Array:
    return np.array([[*(v / a[0] for v in b), *(v / a[0] for v in a)]])


def shelf(x: Array, hz: float, gain_db: float, high: bool) -> Array:
    """RBJ shelf, slope 0.7: broad enough not to be heard as a filter."""
    amp = 10 ** (gain_db / 40)
    w = 2 * np.pi * hz / SR
    c, s = np.cos(w), np.sin(w)
    alpha = s / 2 * np.sqrt((amp + 1 / amp) * (1 / 0.7 - 1) + 2)
    k = 2 * np.sqrt(amp) * alpha
    q = 1 if high else -1
    b = [
        amp * ((amp + 1) + q * (amp - 1) * c + k),
        -2 * q * amp * ((amp - 1) + q * (amp + 1) * c),
        amp * ((amp + 1) + q * (amp - 1) * c - k),
    ]
    a = [
        (amp + 1) - q * (amp - 1) * c + k,
        2 * q * ((amp - 1) - q * (amp + 1) * c),
        (amp + 1) - q * (amp - 1) * c - k,
    ]
    return sosfilt(_biquad(b, a), x, axis=0)


def bell_eq(x: Array, hz: float, gain_db: float, q: float) -> Array:
    amp = 10 ** (gain_db / 40)
    w = 2 * np.pi * hz / SR
    alpha = np.sin(w) / (2 * q)
    b = [1 + alpha * amp, -2 * np.cos(w), 1 - alpha * amp]
    a = [1 + alpha / amp, -2 * np.cos(w), 1 - alpha / amp]
    return sosfilt(_biquad(b, a), x, axis=0)


# BS.1770 K weighting, published coefficients for 48 kHz.
_K = np.array(
    [
        [1.53512485958697, -2.69169618940638, 1.19839281085285, 1.0, -1.69065929318241, 0.73248077421585],
        [1.0, -2.0, 1.0, 1.0, -1.99004745483398, 0.99007225036621],
    ]
)


def k_weight(x: Array) -> Array:
    return sosfilt(_K, x, axis=0)


def _lufs(power: Array) -> Array:
    return -0.691 + 10 * np.log10(np.maximum(power, 1e-15))


def loudness_curve(x: Array, window: float, hop: float = 0.1) -> tuple[Array, Array]:
    """(centre time in seconds, LUFS) over a sliding window."""
    p = np.concatenate([[0.0], np.cumsum((k_weight(x) ** 2).sum(axis=1))])
    n, h = round(window * SR), round(hop * SR)
    starts = np.arange(0, len(x) - n + 1, h)
    return (starts + n / 2) / SR, _lufs((p[starts + n] - p[starts]) / n)


def integrated(x: Array) -> float:
    """Integrated loudness with both gates of BS.1770-4."""
    _, blocks = loudness_curve(x, 0.4)
    power = 10 ** ((blocks + 0.691) / 10)
    keep = blocks > -70
    if not keep.any():
        return float("-inf")
    relative = _lufs(power[keep].mean()) - 10
    return float(_lufs(power[keep & (blocks > relative)].mean()))


def section_loudness(x: Array, start: int, end: int) -> float:
    """Ungated loudness of a stretch, so that silence counts as silence."""
    return float(_lufs((k_weight(x)[start:end] ** 2).sum(axis=1).mean()))


def true_peak(x: Array) -> float:
    return max(to_db(np.abs(resample_poly(x[:, c], 4, 1)).max()) for c in range(x.shape[1]))


def smooth_zero_phase(x: Array, hz: float) -> Array:
    return sosfiltfilt(butter(1, hz, "low", fs=SR, output="sos"), x)


# Files are 24-bit PCM. Integers are exposed, because the exactness of
# mix = music + sfx is a statement about integers, not about floats.
FULL = 1 << 23


def quantise(x: Array) -> Array:
    return np.round(x * FULL).astype(np.int64)


def write_wav(path: Path, samples: Array) -> None:
    if np.abs(samples).max(initial=0) >= FULL:
        raise ValueError(f"{path.name} peaks at {to_db(np.abs(samples).max() / FULL):.1f} dBFS: turn a part down")
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = samples.astype("<i4").reshape(-1, 1).view(np.uint8)[:, :3].tobytes()
    with wave.open(str(path), "wb") as f:
        f.setnchannels(2)
        f.setsampwidth(3)
        f.setframerate(SR)
        f.writeframes(raw)


def read_wav_int(path: Path) -> Array:
    with wave.open(str(path), "rb") as f:
        if (f.getnchannels(), f.getsampwidth(), f.getframerate()) != (2, 3, SR):
            raise ValueError(f"{path.name} is not 24-bit 48 kHz stereo")
        raw = np.frombuffer(f.readframes(f.getnframes()), np.uint8).reshape(-1, 3)
    wide = np.zeros((len(raw), 4), np.uint8)
    wide[:, 1:] = raw
    return (wide.view("<i4")[:, 0] >> 8).astype(np.int64).reshape(-1, 2)
