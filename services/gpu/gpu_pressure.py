"""Shared GPU pressure observations; each service owns its admission and eviction policy."""
from collections import deque


class Pressure:
    """Sample memory growth and sustained utilization without counting owned active compute."""
    def __init__(self, config):
        self.config = config
        self.samples = deque()
        self.high_since = None

    def reset(self):
        self.samples.clear()
        self.high_since = None

    def observe(self, now, used, total, utilization, active=False):
        self.samples.append((now, used))
        while self.samples and now - self.samples[0][0] > self.config.get('pressureGrowthSeconds', 3):
            self.samples.popleft()
        self.high_since = (self.high_since if self.high_since is not None else now) if not active and utilization >= self.config.get('pressureUtilization', 90) else None
        return (used / max(1, total) >= self.config.get('pressureMemoryRatio', .9)
                or bool(self.samples and used - self.samples[0][1] >= self.config.get('pressureGrowthMiB', 512) * 1048576)
                or self.high_since is not None and now - self.high_since >= self.config.get('pressureUtilizationSeconds', 5))
