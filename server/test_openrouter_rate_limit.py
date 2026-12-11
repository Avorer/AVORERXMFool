import unittest
from datetime import datetime, timezone
from email.utils import format_datetime

from openrouter_rate_limit import retry_delay_seconds


class RetryDelayTests(unittest.TestCase):
    def test_retry_after_seconds(self):
        self.assertEqual(retry_delay_seconds({"Retry-After": "17"}), 17)

    def test_retry_after_http_date(self):
        now = 1_800_000_000
        target = datetime.fromtimestamp(now + 45, timezone.utc)
        self.assertEqual(
            retry_delay_seconds({"Retry-After": format_datetime(target, usegmt=True)}, now=now),
            45,
        )

    def test_x_rate_limit_reset_epoch(self):
        self.assertEqual(
            retry_delay_seconds({"X-RateLimit-Reset": "1800000030"}, now=1_800_000_000),
            30,
        )

    def test_standard_rate_limit_reset_is_relative_seconds(self):
        self.assertEqual(retry_delay_seconds({"RateLimit-Reset": "37"}), 37)

    def test_uses_fallback_when_headers_are_missing_or_invalid(self):
        self.assertEqual(retry_delay_seconds({}, fallback=73), 73)
        self.assertEqual(retry_delay_seconds({"Retry-After": "unknown"}, fallback=73), 73)

    def test_delay_is_bounded(self):
        self.assertEqual(retry_delay_seconds({"Retry-After": "99999"}, maximum=900), 900)
        self.assertEqual(retry_delay_seconds({"Retry-After": "-4"}, fallback=12), 12)
        self.assertEqual(retry_delay_seconds({"Retry-After": "0"}, fallback=12), 12)


if __name__ == "__main__":
    unittest.main()
