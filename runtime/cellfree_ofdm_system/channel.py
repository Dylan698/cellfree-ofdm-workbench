"""Block-flat Cell-Free uplink, pilot observations, and true-channel scoring."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class Topology:
    ap_xy: np.ndarray
    ue_xy: np.ndarray
    association: np.ndarray
    large_scale_gain: np.ndarray
    area_m: float


def create_topology(
    n_aps: int,
    n_ues: int,
    serving_aps: int,
    seed: int,
    *,
    area_m: float | None = None,
) -> Topology:
    """Select each UE's strongest APs by static geometry and shadow fading."""
    if min(n_aps, n_ues, serving_aps) < 1:
        raise ValueError("AP, UE and serving AP counts must be positive")
    # Keep 64 AP/km² by default. The optional side length permits densification.
    side = 1000.0 * np.sqrt(n_aps / 64.0) if area_m is None else float(area_m)
    if not np.isfinite(side) or side <= 0:
        raise ValueError("area_m must be a finite, positive side length in metres")

    rng = np.random.default_rng(seed)
    ap_xy = rng.uniform(0.0, side, size=(n_aps, 2))
    ue_xy = rng.uniform(0.0, side, size=(n_ues, 2))
    distance = np.linalg.norm(ap_xy[:, None, :] - ue_xy[None, :, :], axis=2)
    shadow_db = rng.normal(0.0, 6.0, size=distance.shape)
    # In normalized units, a 100 m link without shadow loss has mean SNR 0 dB
    # at unit transmit and noise power. A distance floor avoids a singularity.
    large_scale_gain = (100.0 / np.maximum(distance, 10.0)) ** 3.5 * 10.0 ** (shadow_db / 10.0)
    cluster_size = min(n_aps, serving_aps)
    strongest = np.argsort(large_scale_gain, axis=0)[-cluster_size:, :]
    association = np.zeros_like(large_scale_gain, dtype=bool)
    np.put_along_axis(association, strongest, True, axis=0)
    return Topology(ap_xy, ue_xy, association, large_scale_gain, float(side))


def _complex_standard_normal(rng: np.random.Generator, shape: tuple[int, ...]) -> np.ndarray:
    return (rng.standard_normal(shape) + 1j * rng.standard_normal(shape)) / np.sqrt(2.0)


class Channel:
    """Draw one flat coherence block per slot and estimate it using reused pilots."""

    noise_power = 1.0

    def __init__(self, topology: Topology, seed: int, pilot_count: int, pilot_snr_db: float):
        if pilot_count < 1:
            raise ValueError("pilot_count must be positive")
        if not np.isfinite(pilot_snr_db):
            raise ValueError("pilot_snr_db must be finite")

        gains = topology.large_scale_gain
        n_aps, n_ues = gains.shape
        pilot_count = min(pilot_count, n_ues)
        self.pilot_ids = np.arange(n_ues) % pilot_count
        self._pilot_shape = (n_aps, pilot_count)
        self._channel_scale = np.sqrt(gains)
        # pilot_snr_db is the normalized SNR of the despread pilot observation
        # at unit channel gain. All reuse terms are observed at every AP.
        self._pilot_variance = 10.0 ** (-pilot_snr_db / 10.0)
        pilot_gains = np.zeros(self._pilot_shape)
        np.add.at(pilot_gains.T, self.pilot_ids, gains.T)
        self._lmmse_gain = gains / (pilot_gains[:, self.pilot_ids] + self._pilot_variance)

        fading_seed, noise_seed = np.random.SeedSequence(seed).spawn(2)
        self._fading_rng = np.random.default_rng(fading_seed)
        self._noise_rng = np.random.default_rng(noise_seed)

    def next_slot(self) -> tuple[np.ndarray, np.ndarray]:
        """Return (estimated CSI, physical channel), both AP-by-UE matrices."""
        true = self._channel_scale * _complex_standard_normal(self._fading_rng, self._channel_scale.shape)
        pilots = np.sqrt(self._pilot_variance) * _complex_standard_normal(self._noise_rng, self._pilot_shape)
        np.add.at(pilots.T, self.pilot_ids, true.T)
        estimated = self._lmmse_gain * pilots[:, self.pilot_ids]
        return estimated, true


def resource_gains(
    estimated: np.ndarray,
    channel: np.ndarray,
    association: np.ndarray,
    users: np.ndarray,
    noise_power: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Get per-resource desired power, cross-user powers and receive noise.

    Pass the estimated channel twice to calculate scheduler-visible gains. Pass
    the true channel as the second argument only when evaluating a decision.
    """
    weights = np.where(association[:, users], estimated[:, users], 0.0)
    gains = np.abs(weights.conj().T @ channel[:, users]) ** 2
    desired = np.diag(gains).copy()
    np.fill_diagonal(gains, 0.0)
    return desired, gains, noise_power * np.sum(np.abs(weights) ** 2, axis=0)


def score_resource(
    estimated: np.ndarray,
    true: np.ndarray,
    association: np.ndarray,
    users: np.ndarray,
    powers: np.ndarray,
    noise_power: float,
) -> np.ndarray:
    """Score selected users on the physical channel using estimated MR weights."""
    desired, interference, noise = resource_gains(estimated, true, association, users, noise_power)
    denominator = interference @ powers + noise
    return np.divide(desired * powers, denominator, out=np.zeros_like(desired), where=denominator > 0)
