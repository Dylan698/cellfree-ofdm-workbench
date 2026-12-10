"""Calibrate packet BLER for the system simulator using the existing OFDM waveform."""

from __future__ import annotations

import argparse
import binascii
import hashlib
import json
import math
from collections.abc import Iterable
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

import numpy as np

from ofdm_communication_platform import ofdm_core


PAYLOAD_BITS = 128
CRC_BITS = 16
REPETITIONS = 2
SUBCARRIER_SPACING_HZ = 15_000.0
BITS_PER_SYMBOL = 2 * len(ofdm_core.DATA_IDX)
FRAME_SYMBOLS = math.ceil((PAYLOAD_BITS + CRC_BITS) * REPETITIONS / BITS_PER_SYMBOL)
RESOURCE_BANDWIDTH_HZ = ofdm_core.NFFT * SUBCARRIER_SPACING_HZ
FRAME_DURATION_S = FRAME_SYMBOLS * (ofdm_core.NFFT + ofdm_core.CP_LEN) / RESOURCE_BANDWIDTH_HZ
CALIBRATION_PATH = Path(__file__).with_name("calibration.json")
CALIBRATION_GRID_DB = tuple(np.arange(-8.0, 12.5, 0.5).tolist())
VALIDATION_GRID_DB = (-4.25, -0.25, 1.75, 2.75, 3.75, 4.75, 5.75, 6.75, 8.75)


@dataclass(frozen=True)
class WaveformPoint:
    sinr_db: float
    frames: int
    frame_errors: int
    undetected_errors: int

    @property
    def bler(self) -> float:
        return self.frame_errors / self.frames

    def to_dict(self) -> dict:
        # Wilson 95% binomial interval also gives finite uncertainty at 0/100%.
        z = 1.959963984540054
        weight = 1.0 + z * z / self.frames
        center = (self.bler + z * z / (2 * self.frames)) / weight
        radius = z * math.sqrt(self.bler * (1 - self.bler) / self.frames + z * z / (4 * self.frames**2)) / weight
        gamma = 10.0 ** (self.sinr_db / 10.0)
        bit_error = 0.5 * math.erfc(math.sqrt(REPETITIONS * gamma / 2.0))
        reference = -math.expm1((PAYLOAD_BITS + CRC_BITS) * math.log1p(-bit_error))
        return {
            "sinr_db": self.sinr_db,
            "frames": self.frames,
            "frame_errors": self.frame_errors,
            "undetected_errors": self.undetected_errors,
            "observed_bler": self.bler,
            "ci95_wilson": [max(0.0, center - radius), min(1.0, center + radius)],
            "theoretical_awgn_bler": reference,
        }


@dataclass(frozen=True)
class LinkCalibration:
    points: tuple[WaveformPoint, ...]
    validation: tuple[WaveformPoint, ...]
    seed: int
    validation_seed: int
    waveform_sha256: str
    numpy_version: str

    payload_bits = PAYLOAD_BITS
    resource_bandwidth_hz = RESOURCE_BANDWIDTH_HZ
    frame_duration_s = FRAME_DURATION_S

    @cached_property
    def _grid(self) -> tuple[np.ndarray, np.ndarray]:
        sinr_db = np.array([point.sinr_db for point in self.points])
        # The binomial Jeffreys mean avoids asserting zero loss after a finite
        # error-free run. The common-noise waveform sweep is monotone on AWGN.
        probability = np.array([(point.frame_errors + 0.5) / (point.frames + 1) for point in self.points])
        return sinr_db, probability

    def bler(self, sinr_linear: float | np.ndarray) -> float | np.ndarray:
        """Interpolate BLER by post-combining SINR in dB, clamping the tails."""
        sinr = np.asarray(sinr_linear, dtype=float)
        if np.any(np.isnan(sinr)) or np.any(sinr < 0):
            raise ValueError("linear SINR must be nonnegative and not NaN")
        decibels = np.full(sinr.shape, -np.inf)
        np.log10(sinr, out=decibels, where=sinr > 0)
        return np.interp(10.0 * decibels, *self._grid)

    def to_dict(self) -> dict:
        predictions = self.bler(10.0 ** (np.array([point.sinr_db for point in self.validation]) / 10.0))
        validation_rows = []
        for point, prediction in zip(self.validation, predictions):
            row = point.to_dict()
            row["predicted_bler"] = float(prediction)
            row["absolute_error"] = abs(row["predicted_bler"] - point.bler)
            validation_rows.append(row)
        return {
            "format_version": 1,
            "waveform": {
                "source": "ofdm_communication_platform/ofdm_core.py",
                "source_sha256": self.waveform_sha256,
                "numpy_version": self.numpy_version,
                "channel": "AWGN with ideal synchronization and unity channel gain",
                "sinr_definition": "QPSK symbol energy over post-combining noise energy (Es/N0)",
                "coding": "uncoded payload plus CRC-16/CCITT-FALSE and soft-combined repetition-2",
                "payload_bits": self.payload_bits,
                "crc_bits": CRC_BITS,
                "nfft": ofdm_core.NFFT,
                "cp_len": ofdm_core.CP_LEN,
                "data_subcarriers": len(ofdm_core.DATA_IDX),
                "pilot_subcarriers": len(ofdm_core.PILOT_IDX),
                "subcarrier_spacing_hz": SUBCARRIER_SPACING_HZ,
                "resource_bandwidth_hz": self.resource_bandwidth_hz,
                "ofdm_symbols_per_frame": FRAME_SYMBOLS,
                "frame_duration_s": self.frame_duration_s,
            },
            "calibration_seed": self.seed,
            "validation_seed": self.validation_seed,
            "interpolation": "linear in dB with Jeffreys-smoothed BLER and clamped endpoints",
            "calibration": [point.to_dict() for point in self.points],
            "validation": validation_rows,
        }


def _crc_bits(payload: np.ndarray) -> np.ndarray:
    packed = np.packbits(payload, axis=1)
    crc = np.fromiter((binascii.crc_hqx(row, 0xFFFF) for row in packed), dtype=np.uint16, count=len(packed))
    shifts = np.arange(CRC_BITS - 1, -1, -1)
    return ((crc[:, None] >> shifts) & 1).astype(np.int8)


def _run_waveform(sinrs_db: Iterable[float], n_frames: int, seed: int) -> tuple[WaveformPoint, ...]:
    rng = np.random.default_rng(seed)
    payload = rng.integers(0, 2, size=(n_frames, PAYLOAD_BITS), dtype=np.int8)
    frame = np.concatenate((payload, _crc_bits(payload)), axis=1)
    coded = np.tile(frame, (1, REPETITIONS))
    padding = FRAME_SYMBOLS * BITS_PER_SYMBOL - coded.shape[1]
    coded = np.pad(coded, ((0, 0), (0, padding)))
    data = ofdm_core.qpsk_mod(coded.reshape(-1)).reshape(n_frames, FRAME_SYMBOLS, -1)
    frequency = np.zeros((n_frames, FRAME_SYMBOLS, ofdm_core.NFFT), dtype=np.complex128)
    frequency[:, :, ofdm_core.DATA_IDX] = data
    frequency[:, :, ofdm_core.PILOT_IDX] = ofdm_core.PILOT_VALUES
    time = np.fft.ifft(frequency, axis=-1, norm="ortho")
    tx = np.concatenate((time[:, :, -ofdm_core.CP_LEN :], time), axis=-1)
    # Share payloads and unit-noise waveforms across an SNR sweep. The separate
    # validation run draws all payloads and noise from an independent stream.
    unit_noise = (rng.standard_normal(tx.shape) + 1j * rng.standard_normal(tx.shape)) / np.sqrt(2.0)

    points = []
    for sinr_db in sinrs_db:
        rx = tx + unit_noise * 10.0 ** (-sinr_db / 20.0)
        recovered = np.fft.fft(rx[:, :, ofdm_core.CP_LEN :], axis=-1, norm="ortho")
        recovered = recovered[:, :, ofdm_core.DATA_IDX]
        soft = np.stack((recovered.real, recovered.imag), axis=-1).reshape(n_frames, -1)
        soft = soft[:, : coded.shape[1] - padding].reshape(n_frames, REPETITIONS, -1)
        decoded = (soft.sum(axis=1) < 0).astype(np.int8)
        crc_ok = np.all(_crc_bits(decoded[:, :PAYLOAD_BITS]) == decoded[:, PAYLOAD_BITS:], axis=1)
        decoded_correctly = np.all(decoded == frame, axis=1)
        points.append(WaveformPoint(
            sinr_db, n_frames, int(np.count_nonzero(~decoded_correctly)),
            int(np.count_nonzero(crc_ok & ~decoded_correctly)),
        ))
    return tuple(points)


def calibrate(
    *,
    sinrs_db: Iterable[float] = CALIBRATION_GRID_DB,
    n_frames: int = 4096,
    seed: int = 2026,
    validation_frames: int = 4096,
    validation_seed: int = 2027,
    validation_sinrs_db: Iterable[float] = VALIDATION_GRID_DB,
) -> LinkCalibration:
    """Measure the calibration curve and an independent off-grid BLER check."""
    grid = np.asarray(list(sinrs_db), dtype=float)
    holdout = np.asarray(list(validation_sinrs_db), dtype=float)
    if len(grid) < 2 or not np.all(np.isfinite(grid)) or np.any(np.diff(grid) <= 0):
        raise ValueError("calibration requires two or more strictly increasing finite SINR points")
    if n_frames < 1 or validation_frames < 1 or seed == validation_seed:
        raise ValueError("use positive frame counts and independent calibration and validation seeds")
    if not len(holdout) or not np.all(np.isfinite(holdout)) or np.any(np.isin(holdout, grid)):
        raise ValueError("validation SINRs must be finite and off the calibration grid")
    if np.any((holdout <= grid[0]) | (holdout >= grid[-1])):
        raise ValueError("validation SINRs must be inside the calibration range")
    return LinkCalibration(
        _run_waveform(grid.tolist(), n_frames, seed),
        _run_waveform(holdout.tolist(), validation_frames, validation_seed),
        seed, validation_seed,
        hashlib.sha256(Path(ofdm_core.__file__).read_bytes()).hexdigest(),
        np.__version__,
    )


def load_calibration(path: Path = CALIBRATION_PATH) -> LinkCalibration:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if data["format_version"] != 1 or data["waveform"]["payload_bits"] != PAYLOAD_BITS:
        raise ValueError("unsupported link calibration format or payload length")

    def points(name: str) -> tuple[WaveformPoint, ...]:
        return tuple(WaveformPoint(row["sinr_db"], row["frames"], row["frame_errors"], row["undetected_errors"])
                     for row in data[name])

    return LinkCalibration(
        points("calibration"), points("validation"), data["calibration_seed"], data["validation_seed"],
        data["waveform"]["source_sha256"], data["waveform"]["numpy_version"],
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frames", type=int, default=4096)
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--validation-frames", type=int, default=4096)
    parser.add_argument("--validation-seed", type=int, default=2027)
    parser.add_argument("--output", type=Path, default=CALIBRATION_PATH)
    args = parser.parse_args()
    result = calibrate(n_frames=args.frames, seed=args.seed, validation_frames=args.validation_frames,
                       validation_seed=args.validation_seed).to_dict()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    maximum_error = max(row["absolute_error"] for row in result["validation"])
    print(f"Wrote {args.output} with {len(result['calibration'])} calibration points and "
          f"{len(result['validation'])} independent validation points (maximum BLER error {maximum_error:.4f}).")


if __name__ == "__main__":
    main()
