"""Reproducible OFDM communication-system simulation core.

The module intentionally keeps the physical-layer chain explicit:

bits -> QPSK -> pilot insertion -> IFFT/CP -> multipath channel + AWGN
     -> FFT -> channel estimation -> one-tap equalizer -> QPSK demod -> BER

It is written with NumPy only so it can be reused from a notebook, a CLI
experiment, or the small web demo in ``server.py``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

import numpy as np


NFFT = 64
CP_LEN = 16

# 52 active subcarriers, matching the familiar 802.11-style baseband layout.
ACTIVE_SC = np.array(list(range(-26, 0)) + list(range(1, 27)), dtype=int)
PILOT_SC = np.array([-21, -7, 7, 21], dtype=int)
DATA_SC = np.array([k for k in ACTIVE_SC if k not in set(PILOT_SC)], dtype=int)
ACTIVE_IDX = np.mod(ACTIVE_SC, NFFT)
PILOT_IDX = np.mod(PILOT_SC, NFFT)
DATA_IDX = np.mod(DATA_SC, NFFT)
PILOT_VALUES = np.array([1, 1, 1, -1], dtype=np.complex128)


@dataclass
class SymbolObservation:
    """The received frequency-domain state needed by the estimators."""

    bits: np.ndarray
    y_freq: np.ndarray
    h_true: np.ndarray
    noise_var: float
    x_freq: np.ndarray


def qpsk_mod(bits: np.ndarray) -> np.ndarray:
    bits = np.asarray(bits, dtype=np.int8).reshape(-1, 2)
    # Gray mapping is not required for the experiment, but makes the
    # implementation and bit-error interpretation standard.
    return ((1 - 2 * bits[:, 0]) + 1j * (1 - 2 * bits[:, 1])) / np.sqrt(2.0)


def qpsk_demod(symbols: np.ndarray) -> np.ndarray:
    symbols = np.asarray(symbols)
    out = np.empty((symbols.size, 2), dtype=np.int8)
    out[:, 0] = (symbols.real < 0).astype(np.int8)
    out[:, 1] = (symbols.imag < 0).astype(np.int8)
    return out.reshape(-1)


def make_channel(rng: np.random.Generator, kind: str = "rayleigh", taps: int = 8) -> np.ndarray:
    """Generate a normalized discrete-time channel impulse response."""
    taps = max(1, int(taps))
    if kind == "awgn":
        return np.array([1.0 + 0j])
    if kind not in {"rayleigh", "two_path"}:
        raise ValueError(f"unknown channel kind: {kind}")
    if kind == "two_path":
        h = np.zeros(4, dtype=np.complex128)
        h[0] = 1.0
        h[3] = 0.55 * np.exp(1j * rng.uniform(-np.pi, np.pi))
    else:
        # Exponential power-delay profile: later paths are weaker on average.
        idx = np.arange(taps)
        pdp = np.exp(-idx / max(1.5, taps / 3.0))
        h = (rng.normal(size=taps) + 1j * rng.normal(size=taps))
        h *= np.sqrt(pdp / (2.0 * pdp.sum()))
    return h / np.sqrt(np.sum(np.abs(h) ** 2))


def channel_frequency_response(h: np.ndarray) -> np.ndarray:
    h_pad = np.zeros(NFFT, dtype=np.complex128)
    h_pad[: len(h)] = h
    return np.fft.fft(h_pad)


def _build_frequency_symbol(rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    bits = rng.integers(0, 2, size=2 * len(DATA_IDX), dtype=np.int8)
    data = qpsk_mod(bits)
    x_freq = np.zeros(NFFT, dtype=np.complex128)
    x_freq[DATA_IDX] = data
    x_freq[PILOT_IDX] = PILOT_VALUES
    return bits, x_freq


def transmit_one(
    rng: np.random.Generator,
    snr_db: float,
    channel_kind: str = "rayleigh",
    taps: int = 8,
    cfo: float = 0.0,
) -> SymbolObservation:
    """Transmit one OFDM symbol through a deterministic random realization.

    ``cfo`` is normalized carrier-frequency offset in subcarrier spacings.
    A value of 0.05 means a phase rotation of 0.05*2*pi per useful sample
    block. It is included as a stress-test knob for the demo.
    """
    bits, x_freq = _build_frequency_symbol(rng)
    h = make_channel(rng, channel_kind, taps=taps)
    h_freq = channel_frequency_response(h)
    x_time = np.fft.ifft(x_freq) * np.sqrt(NFFT)
    tx = np.concatenate([x_time[-CP_LEN:], x_time])
    clean = np.convolve(tx, h)[: len(tx)]
    n = np.arange(len(clean))
    if cfo:
        clean = clean * np.exp(1j * 2 * np.pi * cfo * n / NFFT)
    signal_power = float(np.mean(np.abs(clean) ** 2))
    noise_var = signal_power / (10.0 ** (float(snr_db) / 10.0))
    noise = np.sqrt(noise_var / 2.0) * (rng.normal(size=clean.size) + 1j * rng.normal(size=clean.size))
    received = clean + noise
    y_time = received[CP_LEN : CP_LEN + NFFT]
    y_freq = np.fft.fft(y_time) / np.sqrt(NFFT)
    return SymbolObservation(bits=bits, y_freq=y_freq, h_true=h_freq, noise_var=noise_var, x_freq=x_freq)


def _linear_interpolate_complex(x: np.ndarray, xp: np.ndarray, fp: np.ndarray) -> np.ndarray:
    order = np.argsort(xp)
    xp = xp[order]
    fp = fp[order]
    return np.interp(x, xp, fp.real) + 1j * np.interp(x, xp, fp.imag)


def _frequency_covariance(k1: np.ndarray, k2: np.ndarray, taps: int = 8) -> np.ndarray:
    """R[k1,k2] for a normalized exponential power-delay profile."""
    idx = np.arange(max(1, int(taps)))
    pdp = np.exp(-idx / max(1.5, taps / 3.0))
    pdp = pdp / pdp.sum()
    diff = (k1[:, None] - k2[None, :])[:, :, None]
    return np.sum(np.exp(-2j * np.pi * diff * idx[None, None, :] / NFFT) * pdp[None, None, :], axis=2)


def estimate_channel(
    y_freq: np.ndarray,
    x_freq: np.ndarray,
    noise_var: float,
    method: str,
    h_true: np.ndarray | None = None,
    taps: int = 8,
) -> np.ndarray:
    """Estimate H on all active subcarriers using perfect CSI, LS or LMMSE."""
    if method == "perfect":
        if h_true is None:
            raise ValueError("perfect CSI requires h_true")
        return h_true[ACTIVE_IDX]

    h_ls_p = y_freq[PILOT_IDX] / x_freq[PILOT_IDX]
    if method == "ls":
        return _linear_interpolate_complex(ACTIVE_SC, PILOT_SC, h_ls_p)
    if method != "lmmse":
        raise ValueError(f"unknown channel estimator: {method}")

    # LMMSE uses a known PDP model. The pilot values have unit magnitude.
    r_ap = _frequency_covariance(ACTIVE_SC, PILOT_SC, taps=taps)
    r_pp = _frequency_covariance(PILOT_SC, PILOT_SC, taps=taps)
    regularized = r_pp + (noise_var + 1e-10) * np.eye(len(PILOT_IDX))
    return r_ap @ np.linalg.solve(regularized, h_ls_p)


def equalize_and_count(obs: SymbolObservation, method: str, taps: int = 8) -> dict:
    h_hat = estimate_channel(obs.y_freq, obs.x_freq, obs.noise_var, method, obs.h_true, taps=taps)
    z = obs.y_freq[DATA_IDX] / np.where(np.abs(h_hat[~np.isin(ACTIVE_SC, PILOT_SC)]) < 1e-8, 1e-8, h_hat[~np.isin(ACTIVE_SC, PILOT_SC)])
    bits_hat = qpsk_demod(z)
    errors = int(np.count_nonzero(bits_hat != obs.bits))
    data_h_true = obs.h_true[DATA_IDX]
    h_true_active = obs.h_true[ACTIVE_IDX]
    mse = float(np.mean(np.abs(h_hat - h_true_active) ** 2))
    return {
        "errors": errors,
        "bits": int(obs.bits.size),
        "ber": errors / max(1, obs.bits.size),
        "channel_mse": mse,
        "constellation_real": z.real.tolist(),
        "constellation_imag": z.imag.tolist(),
    }


def simulate_snr(
    snr_db: float,
    methods: Iterable[str],
    n_symbols: int,
    seed: int,
    channel_kind: str,
    taps: int,
    cfo: float,
) -> tuple[dict, dict]:
    methods = list(methods)
    rng = np.random.default_rng(seed)
    totals = {m: {"errors": 0, "bits": 0, "mse": []} for m in methods}
    preview = {}
    for _ in range(int(n_symbols)):
        obs = transmit_one(rng, snr_db, channel_kind=channel_kind, taps=taps, cfo=cfo)
        for m in methods:
            result = equalize_and_count(obs, m, taps=taps)
            totals[m]["errors"] += result["errors"]
            totals[m]["bits"] += result["bits"]
            totals[m]["mse"].append(result["channel_mse"])
            if m not in preview:
                preview[m] = result
        if "h_true" not in preview:
            preview["h_true"] = {
                "real": obs.h_true[ACTIVE_IDX].real.tolist(),
                "imag": obs.h_true[ACTIVE_IDX].imag.tolist(),
            }
    out = {}
    for m in methods:
        out[m] = {
            "ber": totals[m]["errors"] / max(1, totals[m]["bits"]),
            "channel_mse": float(np.mean(totals[m]["mse"])),
            "throughput": 2.0 * len(DATA_IDX) / (NFFT + CP_LEN) * (1.0 - totals[m]["errors"] / max(1, totals[m]["bits"])),
            "errors": totals[m]["errors"],
            "bits": totals[m]["bits"],
        }
    return out, preview


def run_experiment(
    snrs: Iterable[float] = range(0, 22, 2),
    methods: Iterable[str] = ("perfect", "ls", "lmmse"),
    n_symbols: int = 160,
    seed: int = 2026,
    channel_kind: str = "rayleigh",
    taps: int = 8,
    cfo: float = 0.0,
    preview_snr: float = 12.0,
) -> dict:
    snrs = [float(x) for x in snrs]
    methods = list(methods)
    curves = {m: [] for m in methods}
    preview = None
    preview_summary = None
    for i, snr in enumerate(snrs):
        summary, sample = simulate_snr(
            snr, methods, n_symbols, seed + i * 1009, channel_kind, taps, cfo
        )
        for m in methods:
            curves[m].append({"snr_db": snr, **summary[m]})
        if preview is None or abs(snr - preview_snr) < abs(float(preview["snr_db"]) - preview_snr):
            preview = {"snr_db": snr, "methods": sample}
            preview_summary = summary
    return {
        "config": {
            "nfft": NFFT,
            "cp_len": CP_LEN,
            "active_subcarriers": int(len(ACTIVE_IDX)),
            "data_subcarriers": int(len(DATA_IDX)),
            "pilot_subcarriers": int(len(PILOT_IDX)),
            "snrs": snrs,
            "n_symbols": int(n_symbols),
            "seed": int(seed),
            "channel": channel_kind,
            "taps": int(taps),
            "cfo": float(cfo),
        },
        "curves": curves,
        "preview": preview,
        "preview_summary": preview_summary,
    }


if __name__ == "__main__":
    import json

    print(json.dumps(run_experiment(n_symbols=20), indent=2))
