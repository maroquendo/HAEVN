"""Bounded client for HAEVN's private Node media authorization endpoints.

Only the Node service talks to the database. This client never follows redirects,
uses system HTTP proxies, or includes upstream response bodies in exceptions.
"""

from __future__ import annotations

import ipaddress
import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class LocalControlError(RuntimeError):
    def __init__(self, status: int = 503, retry_after_seconds: int = 60):
        super().__init__("Private media authorization is unavailable or rejected the request")
        self.status = status
        self.retry_after_seconds = retry_after_seconds


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None


@dataclass(frozen=True)
class LocalMediaControlClient:
    base_url: str
    secret: str
    timeout: float = 8.0

    def __post_init__(self):
        parsed = urlparse(self.base_url)
        hostname = parsed.hostname or ""
        # Production uses the Docker service name `api`. Restrict cleartext
        # credentials to a private IP, localhost, or a single-label Docker name.
        try:
            address = ipaddress.ip_address(hostname)
            private_host = address.is_private or address.is_loopback
        except ValueError:
            private_host = bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}", hostname))
        if (
            parsed.scheme != "http" or not private_host
            or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.path.rstrip("/") != "/internal/media"
            or len(self.secret) < 32 or "\r" in self.secret or "\n" in self.secret
            or not 0 < self.timeout <= 15
        ):
            raise ValueError("Private media authorization configuration is invalid")
        try:
            parsed.port
        except ValueError as error:
            raise ValueError("Private media authorization configuration is invalid") from error

    def call(self, action: str, payload: dict[str, Any]) -> dict[str, Any]:
        if action not in {"verify-session", "family", "content-state", "video-access", "consume-quota", "health"}:
            raise ValueError("Unsupported private media operation")
        body = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(body) > 32_768:
            raise LocalControlError()
        request = Request(
            f"{self.base_url.rstrip('/')}/{action}", data=body, method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json",
                     "X-HAEVN-Internal-Secret": self.secret},
        )
        opener = build_opener(ProxyHandler({}), _NoRedirect())
        try:
            with opener.open(request, timeout=self.timeout) as response:
                if response.status != 200:
                    raise LocalControlError()
                raw = response.read(65_537)
                if len(raw) > 65_536:
                    raise LocalControlError()
                result = json.loads(raw)
                if not isinstance(result, dict):
                    raise LocalControlError()
                return result
        except HTTPError as error:
            # Allow only the explicit contract statuses, never redirects or an
            # arbitrary upstream message that might expose credentials/state.
            status = error.code if error.code in {401, 403, 404, 409, 429} else 503
            retry = 60
            try:
                raw = error.read(65_537)
                details = json.loads(raw) if len(raw) <= 65_536 else {}
                candidate = error.headers.get("Retry-After") or details.get("retryAfterSeconds", 60)
                retry = min(86_400, max(1, int(candidate)))
            except (ValueError, TypeError, AttributeError):
                pass
            finally:
                error.close()
            raise LocalControlError(status, retry) from None
        except (URLError, TimeoutError, OSError, ValueError, TypeError) as error:
            raise LocalControlError() from None
