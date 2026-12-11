"""Helpers for respecting OpenRouter rate-limit reset hints."""

from datetime import timezone
from email.utils import parsedate_to_datetime
import math
import time
from typing import Mapping


def retry_delay_seconds(
    headers: Mapping[str, str],
    *,
    fallback: int = 60,
    maximum: int = 3600,
    now: float | None = None,
) -> int:
    """Return a bounded wait using Retry-After or rate-limit reset headers."""
    current = time.time() if now is None else now
    candidates: list[float] = []

    retry_after = headers.get("Retry-After") or headers.get("retry-after")
    if retry_after:
        try:
            candidates.append(float(retry_after))
        except (TypeError, ValueError):
            try:
                reset_at = parsedate_to_datetime(retry_after)
                if reset_at.tzinfo is None:
                    reset_at = reset_at.replace(tzinfo=timezone.utc)
                candidates.append(reset_at.timestamp() - current)
            except (TypeError, ValueError, OverflowError):
                pass

    # X-RateLimit-Reset is commonly an absolute Unix timestamp.
    value = headers.get("X-RateLimit-Reset") or headers.get("x-ratelimit-reset")
    if value:
        try:
            candidates.append(float(value) - current)
        except (TypeError, ValueError):
            pass

    # The standardized RateLimit-Reset value is a relative delay in seconds.
    value = headers.get("RateLimit-Reset") or headers.get("ratelimit-reset")
    if value:
        try:
            candidates.append(float(value))
        except (TypeError, ValueError):
            pass

    positive = [value for value in candidates if math.isfinite(value) and value > 0]
    delay = math.ceil(min(positive)) if positive else fallback
    return max(1, min(delay, maximum))
