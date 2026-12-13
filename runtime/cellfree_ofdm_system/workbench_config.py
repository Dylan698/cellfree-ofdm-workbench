"""Shared workload validation for the local and browser experiment workbenches."""

from __future__ import annotations

import json

from .simulation import SimulationConfig

INT_FIELDS = {
    "n_aps", "n_ues", "serving_aps", "n_slots", "n_rbs", "max_users_per_rb", "pilot_count", "seed",
    "wait_threshold", "warmup_slots", "deadline_slots",
}
FLOAT_FIELDS = {"pilot_snr_db", "arrival_rate", "area_side_m"}
STR_FIELDS = {"scheduler", "power_policy"}
MAX_LINK_SAMPLES = 12_000_000
MAX_RB_DECISIONS = 6400


def parse_config(payload: str | bytes) -> SimulationConfig:
    fields = json.loads(payload)
    if not isinstance(fields, dict):
        raise ValueError("场景配置须为 JSON 对象。")
    for name, value in fields.items():
        if name in INT_FIELDS:
            valid = type(value) is int
        elif name in FLOAT_FIELDS:
            valid = type(value) in (float, int) or (name == "area_side_m" and value is None)
        elif name in STR_FIELDS:
            valid = isinstance(value, str)
        else:
            raise ValueError(f"未知的场景参数：{name}")
        if not valid:
            raise ValueError(f"参数格式有误：{name}")
    config = SimulationConfig(**fields)
    if (
        config.n_aps * config.n_ues * config.n_slots > MAX_LINK_SAMPLES
        or config.n_rbs * config.n_slots > MAX_RB_DECISIONS
    ):
        raise ValueError("场景超过工作台的单次运行上限。请减少时隙数、规模或资源块，批量实验可使用命令行。")
    return config
