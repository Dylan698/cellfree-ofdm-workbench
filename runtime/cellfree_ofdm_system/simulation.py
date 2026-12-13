"""Slot-level Cell-Free uplink with deterministic traffic, radio, and queue replay."""

from __future__ import annotations

import hashlib
import json
import random
from collections import deque
from dataclasses import asdict, dataclass
from time import perf_counter

import numpy as np

from .channel import Channel, create_topology, score_resource
from .link import load_calibration
from .scheduler import max_min_power, proportional_fair, protect_waiting_users, round_robin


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
    wait_threshold: int = 16
    warmup_slots: int = 0
    deadline_slots: int = 0

    def __post_init__(self) -> None:
        limits = {
            "n_aps": (1, 1024), "n_ues": (1, 512), "serving_aps": (1, self.n_aps),
            "n_slots": (1, 5000), "n_rbs": (1, 64), "max_users_per_rb": (1, 8),
            "pilot_count": (1, 512), "seed": (0, 2**32 - 1),
            "queue_capacity": (1, 1000), "max_attempts": (1, 16), "trace_limit": (0, 2000),
            "wait_threshold": (1, 5000), "warmup_slots": (0, 4999), "deadline_slots": (0, 5000),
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
        if self.warmup_slots + max(1, self.deadline_slots) > self.n_slots:
            raise ValueError("预热后必须至少留出一个完整交付时限。请增加时隙数或缩短预热和交付时限。")
        if self.scheduler not in ("round_robin", "proportional_fair", "protected_pf"):
            raise ValueError("scheduler 必须为 round_robin、proportional_fair 或 protected_pf")
        if self.power_policy not in ("equal", "max_min", "max_min_fast"):
            raise ValueError("power_policy 必须为 equal、max_min 或 max_min_fast")


@dataclass(slots=True)
class Packet:
    sequence: int
    arrival_slot: int
    attempts: int = 0
    history: list[dict] | None = None


class _TraceSampler:
    """Keep complete histories by outcome, independent of the radio and traffic RNGs."""

    def __init__(self, config: SimulationConfig, legacy: bool):
        self.limit = config.trace_limit
        self.legacy = legacy
        self.prefix: list[dict] = []
        self.rng = random.Random(config.seed)
        self.counts = dict.fromkeys(("direct", "retried", "drop_attempts", "drop_queue"), 0)
        self.samples: dict[str, list[list[dict]]] = {key: [] for key in self.counts}

    def record(self, slot: int, user: int, packet: Packet, event: str, **details) -> None:
        if self.legacy:
            if len(self.prefix) < self.limit:
                self.prefix.append({"slot": slot, "ue": user, "packet": packet.sequence, "event": event, **details})
            return
        if event == "arrival":
            return
        terminal = event in ("delivered", "drop_attempts", "drop_queue")
        if terminal:
            outcome = ("direct" if packet.attempts == 1 else "retried") if event == "delivered" else event
            self.counts[outcome] += 1
        if self.limit < 2:
            return
        if terminal:
            # Reservoir sampling avoids filling the trace with the earliest slots.
            bucket = self.samples[outcome]
            capacity = self.limit // 2
            index = len(bucket) if len(bucket) < capacity else self.rng.randrange(self.counts[outcome])
            if index >= capacity:
                return
        if packet.history is None:
            packet.history = [{"slot": packet.arrival_slot, "ue": user, "packet": packet.sequence, "event": "arrival"}]
        packet.history.append({"slot": slot, "ue": user, "packet": packet.sequence, "event": event, **details})
        if terminal:
            if index == len(bucket):
                bucket.append(packet.history)
            else:
                bucket[index] = packet.history

    def finish(self) -> tuple[list[dict], dict]:
        if self.legacy:
            return self.prefix, {}
        selected = dict.fromkeys(self.samples, 0)
        events = []
        # Draw one packet per outcome per pass, never cutting a history in half.
        for index in range(max(map(len, self.samples.values()))):
            for outcome, bucket in self.samples.items():
                if index < len(bucket) and len(events) + len(bucket[index]) <= self.limit:
                    events.extend(bucket[index])
                    selected[outcome] += 1
        events.sort(key=lambda row: (row["slot"], row.get("rb", -1), row["ue"], row["packet"]))
        sampled = sum(selected.values())
        completed = sum(self.counts.values())
        return events, {
            "sampled_packets": sampled, "completed_packets": completed,
            "event_count": len(events), "limit": self.limit, "truncated": sampled < completed,
            "outcomes": selected,
        }


def run_simulation(config: SimulationConfig, *, schema_version: int = 2) -> dict:
    """Run a fixed number of 1 ms slots with a fixed calibrated transport block per grant."""
    if type(schema_version) is not int or schema_version not in (1, 2):
        raise ValueError("不支持的仿真结果版本。")
    if schema_version == 1 and (config.scheduler == "protected_pf" or config.warmup_slots or config.deadline_slots):
        raise ValueError("等待保护和按时交付统计需要使用新版仿真结果。")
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
    sampler = _TraceSampler(config, legacy=schema_version == 1)
    grants = np.zeros(config.n_ues, dtype=int)
    eligible = np.zeros_like(grants)
    denied = np.zeros_like(grants)
    max_wait = np.zeros_like(grants)
    user_error = np.zeros(config.n_ues)
    user_power = np.zeros(config.n_ues)
    cohort_arrivals = deadline_delivered = 0
    last_cohort_slot = config.n_slots - config.deadline_slots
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
        user_error += np.sum(np.abs(estimation_error) ** 2, axis=0)
        user_power += np.sum(np.abs(true) ** 2, axis=0)
        # Slot of arrival counts as one. Only admit packets with a full deadline
        # of follow-up, while continuing the same offered load until the end.
        if config.deadline_slots and config.warmup_slots <= slot <= last_cohort_slot:
            cohort_arrivals += int(arrivals.sum())
        for user in np.flatnonzero(arrivals):
            for _ in range(arrivals[user]):
                packet = Packet(int(packet_counts[user]), slot)
                packet_counts[user] += 1
                sampler.record(slot, int(user), packet, "arrival")
                if len(queues[user]) < config.queue_capacity:
                    queues[user].append(packet)
                else:
                    dropped[user] += 1
                    queue_overflows += 1
                    sampler.record(slot, int(user), packet, "drop_queue")

        available = np.array([bool(queue) for queue in queues])
        eligible += available
        slot_delivered = np.zeros(config.n_ues, dtype=int)
        slot_attempts = 0
        decision_time = 0.0
        if config.scheduler != "round_robin" and available.any():
            decision_start = perf_counter()
            signal = np.sum(np.abs(estimated * topology.association) ** 2, axis=0) / channel.noise_power
            priority = (1.0 - calibration.bler(signal)) / service_average
            if config.scheduler == "protected_pf":
                priority = protect_waiting_users(priority, denied, config.wait_threshold)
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

            grants[users] += 1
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
                sampler.record(slot, user, packet, "attempt", rb=rb, attempt=packet.attempts, sinr_db=float(sinr_db[index]))
                if succeeded[index]:
                    queues[user].popleft()
                    slot_delivered[user] += 1
                    delay = slot - packet.arrival_slot + 1
                    delay_samples.append(delay)
                    if delay <= config.deadline_slots and config.warmup_slots <= packet.arrival_slot <= last_cohort_slot:
                        deadline_delivered += 1
                    sampler.record(slot, user, packet, "delivered", rb=rb, attempt=packet.attempts)
                elif packet.attempts == config.max_attempts:
                    queues[user].popleft()
                    dropped[user] += 1
                    exhausted_retries += 1
                    sampler.record(slot, user, packet, "drop_attempts", rb=rb, attempt=packet.attempts)
                else:
                    sampler.record(slot, user, packet, "retry", rb=rb, attempt=packet.attempts)

        # The remaining available users were backlogged but not granted a slot.
        denied = np.where(available, denied + 1, 0)
        np.maximum(max_wait, denied, out=max_wait)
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
    trace, trace_info = sampler.finish()
    result = {
        "schema_version": schema_version,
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
    if schema_version == 1:
        for key in ("wait_threshold", "warmup_slots", "deadline_slots"):
            del result["config"][key]
    else:
        nmse = np.divide(user_error, user_power, out=np.zeros_like(user_error), where=user_power > 0)
        result["trace_info"] = trace_info
        for user, row in enumerate(result["users"]):
            row.update(grants=int(grants[user]), eligible_slots=int(eligible[user]),
                       max_wait_slots=int(max_wait[user]), csi_nmse=float(nmse[user]))
        summary.update(
            zero_grant_users=int(np.count_nonzero((eligible > 0) & (grants == 0))),
            zero_delivery_users=int(np.count_nonzero((eligible > 0) & (delivered == 0))),
            jain_index=delivered_total ** 2 / (config.n_ues * int(delivered @ delivered)) if delivered_total else None,
            user_nmse_p95=float(np.percentile(nmse, 95)),
            cohort_arrivals=cohort_arrivals,
            deadline_delivered=deadline_delivered,
            deadline_rate=deadline_delivered / cohort_arrivals if cohort_arrivals else None,
        )
    encoded = json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    result["fingerprint"] = hashlib.sha256(encoded).hexdigest()
    p50, p95, p99 = np.percentile(decision_samples, (50, 95, 99))
    summary.update(runtime_seconds=perf_counter() - started, peak_rss_mb=None,
                   decision_p50_ms=float(p50), decision_p95_ms=float(p95), decision_p99_ms=float(p99))
    return result
