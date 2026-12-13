"""Per-slot scheduling and per-resource-block power controls."""

from __future__ import annotations

import numpy as np

from .channel import resource_gains


def round_robin(available: np.ndarray, cursor: int, limit: int) -> np.ndarray:
    """Select available users by cyclic index, beginning at the cursor."""
    candidates = np.flatnonzero(available)
    start = np.searchsorted(candidates, cursor)
    return np.concatenate((candidates[start:], candidates[:start]))[:limit]


def proportional_fair(available: np.ndarray, priority: np.ndarray, limit: int) -> np.ndarray:
    """Select the largest estimated instantaneous service / historical service ratios."""
    candidates = np.flatnonzero(available)
    order = np.argsort(-priority[candidates], kind="stable")
    return candidates[order[:limit]]


def protect_waiting_users(priority: np.ndarray, denied: np.ndarray, threshold: int) -> np.ndarray:
    """Serve the longest waiters first from their threshold-th eligible slot."""
    # Above the maximum PF score, ties retain the stable user ordering.
    return np.where(denied + 1 >= threshold, priority.max() + 1.0 + denied, priority)


def _certified_max_min(coupling: np.ndarray, thermal: np.ndarray, identity: np.ndarray) -> np.ndarray | None:
    """Solve the capped positive system and verify matching SINR bounds."""
    scale = max(float(coupling.max()), float(thermal.max()))
    coupling, thermal = coupling / scale, thermal / scale
    corner = np.arange(len(thermal))
    cap_matrices = np.broadcast_to(coupling, (len(thermal), *coupling.shape)).copy()
    # Cap i augments F by u e_i^T. The strictest Perron bound determines gamma.
    cap_matrices[corner, :, corner] += thermal
    try:
        target = 1.0 / float(np.abs(np.linalg.eigvals(cap_matrices)).max())
        powers = np.linalg.solve(identity - target * coupling, target * thermal)
    except (np.linalg.LinAlgError, ZeroDivisionError):
        return None
    if not np.all((powers > 0.0) & (powers <= 1.0 + 1e-8)):
        return None

    powers = np.minimum(powers, 1.0)
    strongest = int(np.argmax(powers))
    cross = coupling @ powers
    achieved = float(np.min(powers / (cross + thermal)))
    # Collatz-Wielandt on the strongest user's cap gives an upper bound.
    upper = 1.0 / float(np.min((cross + thermal * powers[strongest]) / powers))
    if not np.isfinite(upper) or abs(upper - achieved) > 1e-9 * upper:
        return None
    return powers


def max_min_power(
    estimated: np.ndarray, association: np.ndarray, users: np.ndarray, noise_power: float, *, fast: bool = False,
) -> np.ndarray:
    """Maximize minimum estimated MR SINR for a fixed user group at unit power caps."""
    if len(users) <= 1:
        return np.ones(len(users))

    signal, gain, noise = resource_gains(estimated, estimated, association, users, noise_power)
    if np.any(signal <= 0):
        return np.ones(len(users))

    coupling = gain / signal[:, None]
    thermal = noise / signal
    identity = np.eye(len(users))
    if fast:
        certified = _certified_max_min(coupling, thermal, identity)
        if certified is not None:
            return certified

    low = 1.0 / float((coupling.sum(axis=1) + thermal).max())
    high = 1.0 / float(thermal.max())
    best = np.ones(len(users))
    for _ in range(18):
        target = (low + high) / 2
        try:
            candidate = np.linalg.solve(identity - target * coupling, target * thermal)
        except np.linalg.LinAlgError:
            high = target
            continue
        if np.all((candidate >= 0.0) & (candidate <= 1.0)):
            best = candidate
            low = target
        else:
            high = target
    return best
