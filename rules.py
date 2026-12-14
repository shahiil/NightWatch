import json
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Rules:
    workers: int = 4
    batch_size: int = 2048
    worker_timeout_seconds: int = 30
    max_retries: int = 1
    lateness_minutes: int = 120
    incident_min_intervals: int = 2
    sleep_min_intervals: int = 6
    sleep_baseline_bytes: int = 10_000_000

    def __post_init__(self):
        for name, value in vars(self).items():
            minimum = 0 if name in {"max_retries", "lateness_minutes"} else 1
            if type(value) is not int or value < minimum:
                raise ValueError(f"{name} must be an integer >= {minimum}")

    @classmethod
    def load(cls, path, **overrides):
        settings = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        if not isinstance(settings, dict):
            raise ValueError("Expected a JSON object of pipeline settings")
        settings.update({k: v for k, v in overrides.items() if v is not None})
        return cls(**settings)
