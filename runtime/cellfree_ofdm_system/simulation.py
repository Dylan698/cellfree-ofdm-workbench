"""Slot-level Cell-Free uplink with deterministic traffic, radio, and queue replay."""

from __future__ import annotations

import hashlib
import json
from collections import deque
from dataclasses import asdict, dataclass
from time import perf_counter

import numpy as np

from .channel import Channel, create_topology, score_resource
from .link import load_calibration
from .scheduler import max_min_power, proportional_fair, round_robin


@dataclass(frozen=True)
class SimulationConfig:
    n_aps: int = 16
    n_ues: int = 8
    serving_aps: int = 4
    n_slots: int = 160
    n_rbs: int = 6
    max_users_per_rb: int = 3
    pilot_count: int = 8
    pilot_snr_db: float = 12.0
    arrival_rate: float = 0.45
    scheduler: str = "round_robin"
    power_policy: str = "equal"
    seed: int = 2026
    queue_capacity: int = 32
    max_attempts: int = 4
    trace_limit: int = 100
    area_side_m: float | None = None

    def __post_init__(self) -> None:
        limits = {
            "n_aps": (1, 1024), "n_ues": (1, 512), "serving_aps": (1, self.n_aps),
            "n_slots": (1, 5000), "n_rbs": (1, 64), "max_users_per_rb": (1, 8),
            "pilot_count": (1, 512), "seed": (0, 2**32 - 1),
            "queue_capacity": (1, 1000), "max_attempts": (1, 16), "trace_limit": (0, 2000),
        }
        for name, (lower, upper) in limits.items():
            value = getattr(self, name)
            if type(value) is not int or not lower <= value <= upper:
                raise ValueError(f"{name} 必须是 {lower} 到 {upper} 之间的整数")
        for name, lower, upper in (("pilot_snr_db", -20, 60), ("arrival_rate", 0, 10)):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not lower <= value <= upper:
                raise ValueError(f"{name} 必须在 {lower} 到 {upper} 之间")
        side = self.area_side_m
        if side is not None and (isinstance(side, bool) or not isinstance(side, (int, float)) or not 50 <= side <= 20_000):
            raise ValueError("area_side_m 必须在 50 到 20000 米之间")
        if self.scheduler not in ("round_robin", "proportional_fair"):
            raise ValueError("scheduler 必须为 round_robin 或 proportional_fair")
        if self.power_policy not in ("equal", "max_min", "max_min_fast"):
            raise ValueError("power_policy 必须为 equal、max_min 或 max_min_fast")


@dataclass
class Packet:
    sequence: int
    arrival_slot: int
    attempts: int = 0


def trace_event(trace: list[dict], limit: int, slot: int, user: int, packet: Packet, event: str, **details) -> None:
    if len(trace) < limit:
        trace.append({"slot": slot, "ue": user, "packet": packet.sequence, "event": event, **details})


def run_simulation(config: SimulationConfig) -> dict:
    """Run a fixed number of 1 ms slots with a fixed calibrated transport block per grant."""
    started = perf_counter()
    topology_seed, channel_seed, arrivals_seed, decoding_seed = [
        int(seed.generate_state(1)[0]) for seed in np.random.SeedSequence(config.seed).spawn(4)
    ]
    topology = create_topology(config.n_aps, config.n_ues, config.serving_aps, topology_seed, area_m=config.area_side_m)
    channel = Channel(topology, channel_seed, config.pilot_count, config.pilot_snr_db)
    calibration = load_calibration()
    arrival_rng = np.random.default_rng(arrivals_seed)
    decoding_rng = np.random.default_rng(decoding_seed)
    queues: list[deque[Packet]] = [deque() for _ in range(config.n_ues)]
    packet_counts = np.zeros(config.n_ues, dtype=int)
    delivered = np.zeros(config.n_ues, dtype=int)
    dropped = np.zeros(config.n_ues, dtype=int)
    service_average = np.full(config.n_ues, 0.125)
    delay_samples: list[int] = []
    decision_samples: list[float] = []
    slots: list[dict] = []
    trace: list[dict] = []
    cursor = 0
    attempts = retransmissions = queue_overflows = exhausted_retries = 0
    sinr_total_db = tx_power_total = csi_error_power = channel_power = 0.0

    for slot in range(config.n_slots):
        previous_drops = int(dropped.sum())
        arrivals = arrival_rng.poisson(config.arrival_rate, config.n_ues)
        # The same slot/RB/UE gets the same draw under every scheduling policy.
        decode_draws = decoding_rng.random((config.n_rbs, config.n_ues))
        estimated, true = channel.next_slot()
        estimation_error = estimated - true
        csi_error_power += float(np.vdot(estimation_error, estimation_error).real)
        channel_power += float(np.vdot(true, true).real)
        for user in np.flatnonzero(arrivals):
            for _ in range(arrivals[user]):
                packet = Packet(int(packet_counts[user]), slot)
                packet_counts[user] += 1
                trace_event(trace, config.trace_limit, slot, int(user), packet, "arrival")
                if len(queues[user]) < config.queue_capacity:
                    queues[user].append(packet)
                else:
                    dropped[user] += 1
                    queue_overflows += 1
                    trace_event(trace, config.trace_limit, slot, int(user), packet, "drop_queue")

        available = np.array([bool(queue) for queue in queues])
        slot_delivered = np.zeros(config.n_ues, dtype=int)
        slot_attempts = 0
        decision_time = 0.0
        if config.scheduler == "proportional_fair" and available.any():
            decision_start = perf_counter()
            signal = np.sum(np.abs(estimated * topology.association) ** 2, axis=0) / channel.noise_power
            priority = (1.0 - calibration.bler(signal)) / service_average
            decision_time += perf_counter() - decision_start

        for rb in range(config.n_rbs):
            if not available.any():
                break
            decision_start = perf_counter()
            if config.scheduler == "round_robin":
                users = round_robin(available, cursor, config.max_users_per_rb)
                cursor = (int(users[-1]) + 1) % config.n_ues
            else:
                users = proportional_fair(available, priority, config.max_users_per_rb)
            available[users] = False
            if config.power_policy != "equal":
                powers = max_min_power(
                    estimated, topology.association, users, channel.noise_power,
                    fast=config.power_policy == "max_min_fast",
                )
            else:
                powers = np.ones(len(users))
            decision_time += perf_counter() - decision_start

            sinr = score_resource(estimated, true, topology.association, users, powers, channel.noise_power)
            succeeded = decode_draws[rb, users] >= calibration.bler(sinr)
            sinr_db = 10 * np.log10(np.maximum(sinr, 1e-15))
            sinr_total_db += float(sinr_db.sum())
            tx_power_total += float(powers.sum())
            slot_attempts += len(users)
            for index, user_value in enumerate(users):
                user = int(user_value)
                packet = queues[user][0]
                retransmissions += packet.attempts > 0
                packet.attempts += 1
                trace_event(trace, config.trace_limit, slot, user, packet, "attempt", rb=rb, attempt=packet.attempts, sinr_db=float(sinr_db[index]))
                if succeeded[index]:
                    queues[user].popleft()
                    slot_delivered[user] += 1
                    delay_samples.append(slot - packet.arrival_slot + 1)
                    trace_event(trace, config.trace_limit, slot, user, packet, "delivered", rb=rb, attempt=packet.attempts)
                elif packet.attempts == config.max_attempts:
                    queues[user].popleft()
                    dropped[user] += 1
                    exhausted_retries += 1
                    trace_event(trace, config.trace_limit, slot, user, packet, "drop_attempts", rb=rb, attempt=packet.attempts)
                else:
                    trace_event(trace, config.trace_limit, slot, user, packet, "retry", rb=rb, attempt=packet.attempts)

        # EWMA of useful service maintains fairness across idle and backlogged slots.
        service_average = np.maximum(0.98 * service_average + 0.02 * slot_delivered, 1e-3)
        decision_samples.append(decision_time * 1000)
        attempts += slot_attempts
        delivered += slot_delivered
        slots.append({
            "slot": slot, "arrivals": int(arrivals.sum()), "delivered": int(slot_delivered.sum()),
            "dropped": int(dropped.sum()) - previous_drops,
            "queued": sum(len(queue) for queue in queues), "attempts": slot_attempts,
        })

    pending = sum(len(queue) for queue in queues)
    arrivals_total = int(packet_counts.sum())
    delivered_total = int(delivered.sum())
    dropped_total = int(dropped.sum())
    if arrivals_total != delivered_total + dropped_total + pending:
        raise RuntimeError("分组守恒检查失败")
    # bits/ms -> Mbit/s. P5 includes UEs delivering zero payload during the run.
    user_mbps = delivered * calibration.payload_bits / (1000 * config.n_slots)
    summary = {
        "throughput_mbps": float(user_mbps.sum()),
        "p5_user_mbps": float(np.percentile(user_mbps, 5)),
        "p95_delay_ms": float(np.percentile(delay_samples, 95)) if delay_samples else None,
        "drop_rate": dropped_total / arrivals_total if arrivals_total else 0.0,
        "pending_packets": pending,
        "mean_queue_packets": sum(item["queued"] for item in slots) / (config.n_slots * config.n_ues),
        "mean_sinr_db": sinr_total_db / attempts if attempts else None,
        "csi_nmse": csi_error_power / channel_power if channel_power else None,
        "mean_tx_power": tx_power_total / attempts if attempts else None,
        "arrived_packets": arrivals_total,
        "delivered_packets": delivered_total,
        "dropped_packets": dropped_total,
        "queue_overflows": queue_overflows,
        "exhausted_retries": exhausted_retries,
        "attempts": attempts,
        "retransmissions": retransmissions,
    }
    result = {
        "schema_version": 1,
        "config": asdict(config),
        "seeds": {"topology": topology_seed, "channel": channel_seed, "arrivals": arrivals_seed, "decoding": decoding_seed},
        "summary": summary,
        "topology": {
            "area_side_m": topology.area_m,
            "ap_xy": topology.ap_xy.tolist(), "ue_xy": topology.ue_xy.tolist(),
            "association": topology.association.astype(int).tolist(),
        },
        "slots": slots,
        "users": [
            {"ue": user, "throughput_mbps": float(user_mbps[user]), "delivered": int(delivered[user]),
             "dropped": int(dropped[user]), "queued": len(queues[user])}
            for user in range(config.n_ues)
        ],
        "calibration": calibration.to_dict(),
        "trace": trace,
    }
    encoded = json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    result["fingerprint"] = hashlib.sha256(encoded).hexdigest()
    p50, p95, p99 = np.percentile(decision_samples, (50, 95, 99))
    summary.update(runtime_seconds=perf_counter() - started, peak_rss_mb=None,
                   decision_p50_ms=float(p50), decision_p95_ms=float(p95), decision_p99_ms=float(p99))
    return result
