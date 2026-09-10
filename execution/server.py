#!/usr/bin/env python3
"""HAEVN's authenticated, resource-bounded clean-media service.

The service deliberately keeps media processing out of the browser. Hostinger
production uses the private Node API for identity, authorization and quotas, and
durable local storage for media. Firebase remains an explicit rollback backend.
"""

from __future__ import annotations

import asyncio
import base64
import errno
import hashlib
import hmac
import json
import logging
import math
import os
import re
import shutil
import signal
import tempfile
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qs, quote, unquote, urlparse
from weakref import WeakValueDictionary

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field, StrictInt

import local_media
from local_control import LocalControlError, LocalMediaControlClient

try:  # Optional only so pure helper tests can run before dependencies are installed.
    import firebase_admin
    from firebase_admin import auth as firebase_auth
    from firebase_admin import firestore as firebase_firestore
except ImportError:  # pragma: no cover - exercised by deployment health diagnostics
    firebase_admin = None
    firebase_auth = None
    firebase_firestore = None

try:
    from firebase_admin import app_check as firebase_app_check
except ImportError:  # pragma: no cover - exercised by deployment health diagnostics
    firebase_app_check = None

try:
    from google.cloud import storage as cloud_storage
    import google.auth as google_auth
    from google.auth.transport.requests import Request as GoogleAuthRequest
    from google.oauth2 import service_account as google_service_account
except ImportError:  # pragma: no cover - exercised by deployment health diagnostics
    cloud_storage = None
    google_auth = None
    GoogleAuthRequest = None
    google_service_account = None


load_dotenv()

LOGGER = logging.getLogger("haevn.media")
logging.basicConfig(
    level=os.getenv("MEDIA_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)

BASE_DIR = Path(__file__).resolve().parent
# Retain linked components for the durable store's explicit symlink rejection.
MEDIA_DIR = Path(os.path.abspath(os.getenv("MEDIA_LOCAL_DIR", str(BASE_DIR / "media"))))
MEDIA_DIR.mkdir(parents=True, exist_ok=True)


def _env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    try:
        return max(minimum, int(os.getenv(name, str(default))))
    except ValueError:
        return default


def _env_quota_int(name: str, default: int, minimum: int = 1) -> int:
    value = os.getenv(name)
    if value is None:
        return default
    try:
        parsed = int(value)
    except ValueError as error:
        raise RuntimeError(f"{name} must be an integer of at least {minimum}") from error
    if parsed < minimum:
        raise RuntimeError(f"{name} must be an integer of at least {minimum}")
    return parsed


@dataclass(frozen=True)
class MediaQuotaPolicy:
    user_limit: int
    family_limit: int
    window_seconds: int


AUTH_REQUIRED = _env_bool("MEDIA_AUTH_REQUIRED", True)
AUTH_BACKEND = os.getenv("AUTH_BACKEND", "firebase").strip().lower()
if AUTH_BACKEND not in {"firebase", "local"}:
    raise RuntimeError("AUTH_BACKEND must be firebase or local")
MEDIA_INTERNAL_API_URL = os.getenv("MEDIA_INTERNAL_API_URL", "http://api:8080/internal/media").strip().rstrip("/")
MEDIA_INTERNAL_API_SECRET = os.getenv("MEDIA_INTERNAL_API_SECRET", "")
REQUIRE_APP_CHECK = _env_bool("MEDIA_REQUIRE_APP_CHECK", False)
VERIFY_REVOKED_TOKENS = _env_bool("MEDIA_VERIFY_REVOKED_TOKENS", True)
STORAGE_BUCKET = (
    os.getenv("MEDIA_STORAGE_BUCKET")
    or os.getenv("FIREBASE_STORAGE_BUCKET")
    or ""
).strip()
PUBLIC_BASE_URL = os.getenv("MEDIA_PUBLIC_BASE_URL", "").strip().rstrip("/")
MEDIA_SIGNING_SECRET = os.getenv("MEDIA_SIGNING_SECRET", "").encode("utf-8")
STORAGE_BACKEND = os.getenv("MEDIA_STORAGE_BACKEND", "cloud").strip().lower()
if STORAGE_BACKEND not in {"cloud", "local"}:
    raise RuntimeError("MEDIA_STORAGE_BACKEND must be cloud or local")
LOCAL_TOTAL_BYTES = _env_quota_int("MEDIA_LOCAL_MAX_TOTAL_BYTES", 20 * 1024**3)
LOCAL_FAMILY_BYTES = _env_quota_int("MEDIA_LOCAL_MAX_FAMILY_BYTES", 5 * 1024**3)
LOCAL_FREE_FLOOR_BYTES = _env_quota_int("MEDIA_LOCAL_MIN_FREE_BYTES", 1024**3)

MAX_DURATION_SECONDS = _env_int("MEDIA_MAX_DURATION_SECONDS", 7_200)
MAX_FILE_BYTES = _env_int("MEDIA_MAX_FILE_BYTES", 500 * 1024 * 1024)
MAX_CONCURRENT_JOBS = _env_int("MEDIA_MAX_CONCURRENT_JOBS", 2)
if STORAGE_BACKEND == "local":
    MAX_CONCURRENT_JOBS = 1
FFMPEG_THREADS = _env_int("MEDIA_FFMPEG_THREADS", 1 if STORAGE_BACKEND == "local" else 2)
EXTRACT_TIMEOUT_SECONDS = _env_int("MEDIA_EXTRACT_TIMEOUT_SECONDS", 45)
DOWNLOAD_TIMEOUT_SECONDS = _env_int("MEDIA_DOWNLOAD_TIMEOUT_SECONDS", 900)
QUEUE_TIMEOUT_SECONDS = _env_int("MEDIA_QUEUE_TIMEOUT_SECONDS", 20)
LOCAL_URL_TTL_SECONDS = _env_int("MEDIA_LOCAL_URL_TTL_SECONDS", 3_600)
SIGNED_URL_TTL_SECONDS = _env_int("MEDIA_SIGNED_URL_TTL_SECONDS", 3_600)
KEEP_LOCAL_CACHE = _env_bool("MEDIA_KEEP_LOCAL_CACHE", not AUTH_REQUIRED)

MEDIA_QUOTA_POLICIES = {
    "extract": MediaQuotaPolicy(
        user_limit=_env_quota_int("MEDIA_EXTRACT_USER_QUOTA_LIMIT", 60),
        family_limit=_env_quota_int("MEDIA_EXTRACT_FAMILY_QUOTA_LIMIT", 240),
        window_seconds=_env_quota_int(
            "MEDIA_EXTRACT_QUOTA_WINDOW_SECONDS", 3_600, minimum=60
        ),
    ),
    "download": MediaQuotaPolicy(
        user_limit=_env_quota_int("MEDIA_DOWNLOAD_USER_QUOTA_LIMIT", 12),
        family_limit=_env_quota_int("MEDIA_DOWNLOAD_FAMILY_QUOTA_LIMIT", 48),
        window_seconds=_env_quota_int(
            "MEDIA_DOWNLOAD_QUOTA_WINDOW_SECONDS", 86_400, minimum=60
        ),
    ),
}

DEFAULT_ALLOWED_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "instagram.com",
    "www.instagram.com",
    "tiktok.com",
    "www.tiktok.com",
    "m.tiktok.com",
    "vm.tiktok.com",
    "v.tiktok.com",
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com",
    "x.com",
    "www.x.com",
    "facebook.com",
    "www.facebook.com",
    "m.facebook.com",
    "fb.watch",
}
configured_hosts = {
    host.strip().lower().rstrip(".")
    for host in os.getenv("MEDIA_ALLOWED_HOSTS", "").split(",")
    if host.strip()
}
ALLOWED_HOSTS = configured_hosts or DEFAULT_ALLOWED_HOSTS

DEFAULT_CORS_ORIGINS = (
    "http://localhost:3000,http://localhost:5173,"
    "capacitor://localhost,https://localhost,http://localhost,https://gotohaevn.com,https://www.gotohaevn.com"
)
CORS_ORIGINS = [
    origin.strip().rstrip("/")
    for origin in os.getenv("MEDIA_CORS_ORIGINS", DEFAULT_CORS_ORIGINS).split(",")
    if origin.strip()
]
if "*" in CORS_ORIGINS:
    raise RuntimeError("MEDIA_CORS_ORIGINS must list explicit trusted origins")

_JOB_SEMAPHORE = asyncio.Semaphore(MAX_CONCURRENT_JOBS)
_DOWNLOAD_LOCKS: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

app = FastAPI(
    title="HAEVN Media Server",
    description="Authenticated clean-video processing for HAEVN families",
    version="2.0.0",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Range", "X-Firebase-AppCheck"],
    expose_headers=[
        "Accept-Ranges",
        "Content-Length",
        "Content-Range",
        "Retry-After",
    ],
    max_age=600,
)


class ExtractRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2_048)
    family_id: Optional[str] = Field(default=None, max_length=128)
    content_generation: Optional[StrictInt] = Field(
        default=None, alias="contentGeneration", ge=0
    )


class DownloadRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2_048)
    family_id: Optional[str] = Field(default=None, max_length=128)
    upload_to_firebase: bool = True
    content_generation: Optional[StrictInt] = Field(
        default=None, alias="contentGeneration", ge=0
    )


class UrlParseRequest(BaseModel):
    text: str = Field(min_length=1, max_length=4_096)


class MediaUrlRequest(BaseModel):
    media_reference: str = Field(min_length=3, max_length=320)
    video_id: str = Field(min_length=1, max_length=180)
    content_generation: Optional[StrictInt] = Field(
        default=None, alias="contentGeneration", ge=0
    )


@dataclass(frozen=True)
class Principal:
    uid: str
    email: Optional[str]
    claims: dict[str, Any]
    authentication_disabled: bool = False


class MediaQuotaExceeded(Exception):
    def __init__(self, retry_after_seconds: int):
        super().__init__("media quota exceeded")
        self.retry_after_seconds = retry_after_seconds


class FamilyContentStateConflict(PermissionError):
    pass


def sanitize_url(raw_input: str) -> str:
    """Extract a URL from Android/iOS share text without resolving it."""
    match = re.search(r"(https?://[^\s]+)", raw_input.strip(), flags=re.IGNORECASE)
    if match:
        return match.group(1).rstrip(").,;!?'\"")
    return raw_input.strip()


def validate_media_url(raw_input: str) -> str:
    """Accept HTTPS URLs only from the explicitly supported media hosts."""
    clean_url = sanitize_url(raw_input)
    if any(ord(character) < 0x20 or ord(character) == 0x7F for character in clean_url):
        raise HTTPException(status_code=400, detail="The video URL contains invalid characters.")
    try:
        parsed = urlparse(clean_url)
        hostname = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
    except ValueError as error:
        raise HTTPException(status_code=400, detail="The video URL is malformed.") from error

    if parsed.scheme.lower() != "https":
        raise HTTPException(status_code=400, detail="Video URLs must use HTTPS.")
    if not hostname or hostname not in ALLOWED_HOSTS:
        raise HTTPException(status_code=400, detail="This video host is not supported.")
    if parsed.username or parsed.password or port not in (None, 443):
        raise HTTPException(status_code=400, detail="The video URL contains unsupported credentials or a port.")
    path = parsed.path or "/"
    query = parse_qs(parsed.query)
    identifies_video = False
    if hostname == "youtu.be":
        identifies_video = bool(re.fullmatch(r"/[A-Za-z0-9_-]{11}/?", path))
    elif hostname in {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"}:
        identifies_video = bool(
            (path == "/watch" and re.fullmatch(r"[A-Za-z0-9_-]{11}", (query.get("v") or [""])[0]))
            or re.fullmatch(r"/(?:shorts|embed|live)/[A-Za-z0-9_-]{11}/?", path)
        )
    elif hostname in {"instagram.com", "www.instagram.com"}:
        identifies_video = bool(re.match(r"^/(?:p|reel|reels|tv)/[A-Za-z0-9_-]+/?", path))
    elif hostname in {"vm.tiktok.com", "v.tiktok.com"}:
        identifies_video = bool(re.match(r"^/[A-Za-z0-9_-]+/?", path))
    elif hostname in {"tiktok.com", "www.tiktok.com", "m.tiktok.com"}:
        identifies_video = bool(
            re.match(r"^/@[^/]+/video/\d+/?", path)
            or re.match(r"^/t/[A-Za-z0-9_-]+/?", path)
        )
    elif hostname in {"twitter.com", "www.twitter.com", "mobile.twitter.com", "x.com", "www.x.com"}:
        identifies_video = bool(re.match(r"^/[^/]+/status/\d+/?", path))
    elif hostname == "fb.watch":
        identifies_video = bool(re.match(r"^/[A-Za-z0-9_-]+/?", path))
    elif hostname in {"facebook.com", "www.facebook.com", "m.facebook.com"}:
        identifies_video = bool(
            re.search(r"/videos/\d+/?", path)
            or re.match(r"^/reel/\d+/?", path)
            or re.fullmatch(r"/share/(?:r|v)/[A-Za-z0-9_-]+/?", path)
            or (path.rstrip("/") == "/watch" and (query.get("v") or [""])[0].isdigit())
        )
    if not identifies_video:
        raise HTTPException(status_code=400, detail="The video URL does not identify a video.")
    return clean_url


def normalize_family_id(value: str) -> str:
    family_id = value.strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", family_id):
        raise HTTPException(status_code=400, detail="The family identifier is invalid.")
    return family_id


def normalize_filename(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,160}\.mp4", value):
        raise HTTPException(status_code=404, detail="Media file not found.")
    return value


def get_safe_id(url: str) -> str:
    """Derive a deterministic, filesystem-safe ID for a supported URL."""
    yt_match = re.search(r"(?:v=|youtu\.be/|shorts/|embed/)([a-zA-Z0-9_-]{11})", url)
    if yt_match:
        return yt_match.group(1)
    ig_match = re.search(r"instagram\.com/(?:p|reel|reels|tv)/([a-zA-Z0-9_-]+)", url)
    if ig_match:
        return f"ig_{ig_match.group(1)}"
    tt_match = re.search(r"(?:video/|/t/)([a-zA-Z0-9_-]+)", url)
    if tt_match:
        return f"tt_{tt_match.group(1)}"
    return hashlib.sha256(url.encode("utf-8")).hexdigest()[:32]


async def run_cmd(
    command: list[str], timeout_seconds: int = EXTRACT_TIMEOUT_SECONDS
) -> tuple[int, str, str]:
    """Run a bounded child process and never include its arguments in logs."""
    if STORAGE_BACKEND == "local" and os.name != "nt":
        # Applies to provider downloads and all their subprocesses, including
        # streams whose upstream Content-Length is missing or inaccurate.
        command = ["prlimit", f"--fsize={MAX_FILE_BYTES}", "--", *command]
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=os.name != "nt",
        )
    except FileNotFoundError:
        return 127, "", "Required media processor is unavailable"

    limit_exceeded = False

    async def guard_disk():
        nonlocal limit_exceeded
        while process.returncode is None:
            try:
                used = await asyncio.to_thread(local_media.tree_bytes, MEDIA_DIR / ".tmp")
                exhausted = used > 4 * MAX_FILE_BYTES or shutil.disk_usage(MEDIA_DIR).free < LOCAL_FREE_FLOOR_BYTES
            except (OSError, local_media.LocalMediaError):
                # Fail closed when accounting itself becomes unavailable.
                exhausted = True
            if exhausted:
                limit_exceeded = True
                if os.name != "nt":
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    process.kill()
                return
            await asyncio.sleep(0.2)

    disk_guard = asyncio.create_task(guard_disk()) if STORAGE_BACKEND == "local" else None
    try:
        stdout_bytes, stderr_bytes = await asyncio.wait_for(
            process.communicate(), timeout=timeout_seconds
        )
    except asyncio.TimeoutError:
        if os.name != "nt":
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        else:
            process.kill()
        await process.communicate()
        return 124, "", "Media processing timed out"
    except asyncio.CancelledError:
        if os.name != "nt":
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        else:
            process.kill()
        await asyncio.shield(process.communicate())
        raise
    finally:
        if disk_guard is not None:
            disk_guard.cancel()
            await asyncio.gather(disk_guard, return_exceptions=True)

    if limit_exceeded:
        raise HTTPException(status_code=507, detail="Media processing exceeded available disk space.")
    # Bound retained output. yt-dlp JSON is normally far smaller than this.
    stdout = stdout_bytes[-10_000_000:].decode("utf-8", errors="replace")
    stderr = stderr_bytes[-8_192:].decode("utf-8", errors="replace")
    return process.returncode or 0, stdout, stderr


def _firebase_app():
    if firebase_admin is None:
        raise RuntimeError("firebase-admin is not installed")
    try:
        return firebase_admin.get_app()
    except ValueError:
        options: dict[str, str] = {}
        project_id = os.getenv("GOOGLE_CLOUD_PROJECT") or os.getenv("FIREBASE_PROJECT_ID")
        if project_id:
            options["projectId"] = project_id
        if STORAGE_BUCKET:
            options["storageBucket"] = STORAGE_BUCKET
        return firebase_admin.initialize_app(options=options or None)


def _local_control_client() -> LocalMediaControlClient:
    if REQUIRE_APP_CHECK:
        raise RuntimeError("Firebase App Check cannot be required with local authentication")
    return LocalMediaControlClient(MEDIA_INTERNAL_API_URL, MEDIA_INTERNAL_API_SECRET)


def _principal_payload(principal: Principal) -> dict[str, Any]:
    return {"uid": principal.uid, "email": principal.email, "claims": principal.claims}


def _local_control_sync(action: str, payload: dict[str, Any]) -> dict[str, Any]:
    """Translate the narrow private API contract into existing domain failures."""
    try:
        return _local_control_client().call(action, payload)
    except LocalControlError as error:
        if error.status in {401, 403}:
            raise PermissionError("Inactive media principal or insufficient permission") from None
        if error.status == 404:
            raise FileNotFoundError("Saved video not found") from None
        if error.status == 409:
            raise FamilyContentStateConflict("Family content changed") from None
        if error.status == 429:
            raise MediaQuotaExceeded(error.retry_after_seconds) from None
        raise RuntimeError("Private media authorization is unavailable") from None


async def _require_local_principal(request: Request) -> Principal:
    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token or len(token) > 16_384:
        raise HTTPException(status_code=401, detail="A sign-in session is required.")
    try:
        result = await asyncio.to_thread(_local_control_client().call, "verify-session", {"token": token})
        value = result.get("principal")
        if (
            not isinstance(value, dict) or not isinstance(value.get("uid"), str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value["uid"])
            or not isinstance(value.get("claims"), dict)
            or (value.get("email") is not None and not isinstance(value["email"], str))
        ):
            raise ValueError("Invalid private session response")
        return Principal(uid=value["uid"], email=value.get("email"), claims=value["claims"])
    except LocalControlError as error:
        if error.status in {401, 403}:
            raise HTTPException(status_code=401, detail="The sign-in session is invalid or expired.") from None
        raise HTTPException(status_code=503, detail="Authentication is temporarily unavailable.") from None
    except Exception:
        # Do not log token-bearing request or provider errors.
        LOGGER.error("Could not verify the local sign-in session")
        raise HTTPException(status_code=503, detail="Authentication is temporarily unavailable.") from None


async def require_principal(request: Request) -> Principal:
    """Verify the configured session, unless explicitly disabled for development."""
    if not AUTH_REQUIRED:
        return Principal(
            uid="local-development",
            email=None,
            claims={},
            authentication_disabled=True,
        )

    if AUTH_BACKEND == "local":
        return await _require_local_principal(request)

    if firebase_auth is None:
        LOGGER.error("Authentication is required but firebase-admin is unavailable")
        raise HTTPException(status_code=503, detail="Authentication is temporarily unavailable.")

    if REQUIRE_APP_CHECK:
        if firebase_app_check is None:
            LOGGER.error("App Check is required but firebase-admin App Check is unavailable")
            raise HTTPException(
                status_code=503,
                detail="Application verification is temporarily unavailable.",
            )
        app_check_token = request.headers.get("x-firebase-appcheck", "").strip()
        if not app_check_token:
            raise HTTPException(
                status_code=401,
                detail="A Firebase App Check token is required.",
            )
        try:
            await asyncio.to_thread(
                firebase_app_check.verify_token,
                app_check_token,
                _firebase_app(),
            )
        except Exception as error:
            LOGGER.info("Rejected an invalid or expired Firebase App Check token")
            raise HTTPException(
                status_code=401,
                detail="The Firebase App Check token is invalid or expired.",
            ) from error

    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(status_code=401, detail="A Firebase ID token is required.")

    try:
        decoded = await asyncio.to_thread(
            firebase_auth.verify_id_token,
            token,
            _firebase_app(),
            VERIFY_REVOKED_TOKENS,
        )
    except Exception as error:
        LOGGER.info("Rejected an invalid or expired Firebase ID token")
        raise HTTPException(status_code=401, detail="The sign-in session is invalid or expired.") from error

    uid = str(decoded.get("uid") or decoded.get("sub") or "")
    if not uid:
        raise HTTPException(status_code=401, detail="The sign-in session has no user identifier.")
    return Principal(uid=uid, email=decoded.get("email"), claims=decoded)


async def require_parent_principal(request: Request) -> Principal:
    principal = await require_principal(request)
    if principal.claims.get("role") == "child":
        raise HTTPException(status_code=403, detail="Only a parent can process new media.")
    return principal


def _claim_family_ids(claims: dict[str, Any]) -> set[str]:
    values: list[Any] = [claims.get("familyId"), claims.get("family_id")]
    family_ids = claims.get("familyIds") or claims.get("family_ids")
    if isinstance(family_ids, list):
        values.extend(family_ids)
    return {
        value
        for value in values
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value)
    }


def _uses_normalized_members(family_data: dict[str, Any]) -> bool:
    value = family_data.get("schemaVersion")
    if value is None:
        return False
    if isinstance(value, bool) or (
        isinstance(value, str) and not value.strip()
    ):
        # bool is a numeric subtype in Python, while blank strings are not a
        # migration version. Both are malformed markers and must fail closed.
        return True
    try:
        version = float(value)
    except (TypeError, ValueError):
        # A malformed migration marker must fail closed rather than reviving
        # stale root-level membership data.
        return True
    return not math.isfinite(version) or version >= 2


def _is_active_parent_member(member_data: dict[str, Any]) -> bool:
    return (
        member_data.get("role") == "parent"
        and member_data.get("status") == "active"
        and not member_data.get("suspended", False)
    )


def _is_legacy_family_member(
    family_data: dict[str, Any], principal: Principal
) -> bool:
    """Read embedded membership only for an unmigrated pre-v2 family."""
    if _uses_normalized_members(family_data):
        return False
    if family_data.get("ownerId") == principal.uid:
        return True
    active_parents: list[dict[str, Any]] = []
    for member in family_data.get("members") or []:
        if not isinstance(member, dict):
            continue
        if not (
            member.get("role") == "parent"
            and member.get("status", "active") == "active"
            and not member.get("suspended", False)
        ):
            continue
        if str(member.get("id") or "").startswith("invite_"):
            continue
        active_parents.append(member)
        if member.get("id") == principal.uid:
            return True

    # Email matching is only a migration locator and therefore requires the
    # identity provider to have verified that address. Exact UID matches above
    # do not need this weaker fallback.
    if principal.claims.get("email_verified") is not True:
        return False
    normalized_email = (principal.email or "").strip().lower()
    for member in active_parents:
        member_email = str(member.get("email") or "").strip().lower()
        if normalized_email and member_email == normalized_email:
            return True
    return False


def _family_authorizes_parent_membership(
    family_data: dict[str, Any],
    member_exists: bool,
    member_data: dict[str, Any],
    principal: Principal,
) -> bool:
    # Once a normalized member record exists it is authoritative, including
    # pending/suspended states. A v2 family never falls back to embedded root
    # members if the normalized record was removed.
    if member_exists:
        return _is_active_parent_member(member_data)
    return _is_legacy_family_member(family_data, principal)


def _family_authorizes_parent(
    family_data: dict[str, Any],
    member_exists: bool,
    member_data: dict[str, Any],
    principal: Principal,
) -> bool:
    return family_data.get("deletionPending") is not True and (
        _family_authorizes_parent_membership(
            family_data, member_exists, member_data, principal
        )
    )


def _discover_family_sync(principal: Principal, requested_family_id: Optional[str]) -> str:
    if AUTH_BACKEND == "local":
        payload = {"principal": _principal_payload(principal)}
        if requested_family_id:
            payload["familyId"] = requested_family_id
        result = _local_control_sync("family", payload)
        family_id = result.get("familyId")
        if not isinstance(family_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", family_id):
            raise RuntimeError("Malformed private family response")
        if requested_family_id and family_id != requested_family_id:
            raise PermissionError("Wrong family returned")
        return family_id
    if firebase_firestore is None:
        raise RuntimeError("Firestore support is unavailable")
    database = firebase_firestore.client(app=_firebase_app())
    families = database.collection("families")

    def authorizes(family_id: str, family_snapshot: Any = None) -> bool:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", family_id):
            return False
        family_ref = families.document(family_id)
        snapshot = family_snapshot if family_snapshot is not None else family_ref.get()
        if not snapshot.exists:
            return False
        member_snapshot = (
            family_ref.collection("members").document(principal.uid).get()
        )
        family_data = snapshot.to_dict() or {}
        authorized = _family_authorizes_parent_membership(
            family_data,
            member_snapshot.exists,
            member_snapshot.to_dict() or {},
            principal,
        )
        if authorized and family_data.get("deletionPending") is True:
            raise FamilyContentStateConflict("family deletion pending")
        return authorized

    if requested_family_id:
        if authorizes(requested_family_id):
            return requested_family_id
        raise PermissionError("not a member")

    # Normalized sessions write one canonical lookup document. Treat a valid
    # mapping as authoritative, but still verify its live family member record
    # so a stale mapping cannot preserve access after removal or suspension.
    user_snapshot = database.collection("users").document(principal.uid).get()
    if user_snapshot.exists:
        user_data = user_snapshot.to_dict() or {}
        mapped_family_id = str(user_data.get("familyId") or "")
        if re.fullmatch(r"[A-Za-z0-9_-]{1,128}", mapped_family_id):
            if user_data.get("role") == "parent" and authorizes(mapped_family_id):
                return mapped_family_id
            raise LookupError("no family")

    discovered: set[str] = set()
    likely_owner_family = f"family_{principal.uid}"
    owner_snapshot = families.document(likely_owner_family).get()
    if owner_snapshot.exists and authorizes(likely_owner_family, owner_snapshot):
        discovered.add(likely_owner_family)

    for snapshot in families.where("ownerId", "==", principal.uid).limit(3).stream():
        if authorizes(snapshot.id, snapshot):
            discovered.add(snapshot.id)

    normalized_email = (principal.email or "").strip().lower()
    if normalized_email:
        for snapshot in families.where(
            "memberEmails", "array_contains", normalized_email
        ).limit(3).stream():
            if authorizes(snapshot.id, snapshot):
                discovered.add(snapshot.id)

    if len(discovered) == 1:
        return discovered.pop()
    if not discovered:
        raise LookupError("no family")
    raise RuntimeError("multiple families")


def _validate_active_child_sync(principal: Principal, family_id: str) -> None:
    if AUTH_BACKEND == "local":
        if principal.claims.get("familyId") != family_id:
            raise PermissionError("Child belongs to another family")
        _discover_family_sync(principal, family_id)
        return
    if firebase_firestore is None:
        raise RuntimeError("Firestore support is unavailable")
    child_id = str(principal.claims.get("childId") or "")
    credential_version = principal.claims.get("credentialVersion")
    if not child_id or isinstance(credential_version, bool) or not isinstance(credential_version, int) or credential_version < 1:
        raise PermissionError("missing child claims")
    family_ref = (
        firebase_firestore.client(app=_firebase_app())
        .collection("families")
        .document(family_id)
    )
    family_snapshot = family_ref.get()
    if not family_snapshot.exists:
        raise PermissionError("family not found")
    family_data = family_snapshot.to_dict() or {}
    member_snapshot = family_ref.collection("members").document(child_id).get()
    member = member_snapshot.to_dict() or {}
    if not (
        member_snapshot.exists
        and member.get("role") == "child"
        and member.get("status") == "active"
        and not member.get("deletionPending", False)
        and not member.get("suspended", False)
        and member.get("credentialVersion") == credential_version
    ):
        raise PermissionError("inactive child")
    if family_data.get("deletionPending") is True:
        raise FamilyContentStateConflict("family deletion pending")


def _stored_media_reference(video: dict[str, Any]) -> Optional[str]:
    reference = video.get("mediaReference")
    if isinstance(reference, str):
        try:
            family_id, filename = parse_media_reference(reference)
            return make_media_reference(family_id, filename)
        except HTTPException:
            return None

    # Migration support for records created while permanent Firebase download
    # links were used. Only the object path is retained; the token is ignored.
    media_url = video.get("localVideoUrl")
    if not isinstance(media_url, str):
        return None
    try:
        parsed = urlparse(media_url)
        marker = "/o/"
        if parsed.hostname != "firebasestorage.googleapis.com" or marker not in parsed.path:
            return None
        object_path = unquote(parsed.path.split(marker, 1)[1])
        match = re.fullmatch(
            r"families/([A-Za-z0-9_-]{1,128})/media/([A-Za-z0-9_-]{1,160}\.mp4)",
            object_path,
        )
        return f"{match.group(1)}/{match.group(2)}" if match else None
    except ValueError:
        return None


def _validate_video_record_access(
    video: dict[str, Any], principal: Principal, media_reference: str
) -> None:
    if _stored_media_reference(video) != media_reference:
        raise PermissionError("media does not belong to video")
    if principal.claims.get("role") == "child":
        child_id = str(principal.claims.get("childId") or "")
        recipient_ids = video.get("recipientIds") or []
        if not child_id or child_id not in recipient_ids:
            raise PermissionError("video is not assigned to child")


def _authorize_video_access_sync(
    principal: Principal,
    family_id: str,
    video_id: str,
    media_reference: str,
) -> None:
    if AUTH_BACKEND == "local":
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,180}", video_id):
            raise PermissionError("Invalid saved video")
        result = _local_control_sync("video-access", {
            "principal": _principal_payload(principal), "familyId": family_id,
            "videoId": video_id, "mediaReference": media_reference,
        })
        if result.get("allowed") is not True:
            raise PermissionError("Saved video access was not authorized")
        return
    if firebase_firestore is None:
        raise RuntimeError("Firestore support is unavailable")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,180}", video_id):
        raise PermissionError("invalid video")
    snapshot = (
        firebase_firestore.client(app=_firebase_app())
        .collection("families")
        .document(family_id)
        .collection("videos")
        .document(video_id)
        .get()
    )
    if not snapshot.exists:
        raise FileNotFoundError("video not found")
    video = snapshot.to_dict() or {}
    _validate_video_record_access(video, principal, media_reference)


async def resolve_authorized_family(
    principal: Principal, requested_family_id: Optional[str]
) -> str:
    requested = normalize_family_id(requested_family_id) if requested_family_id else None
    if principal.authentication_disabled:
        return requested or "local-development"

    claimed_ids = _claim_family_ids(principal.claims)
    if principal.claims.get("role") == "child":
        child_family_id = str(principal.claims.get("familyId") or "")
        effective_family_id = requested or child_family_id
        if not effective_family_id or effective_family_id != child_family_id:
            raise HTTPException(status_code=403, detail="You do not belong to this family.")
        try:
            await asyncio.to_thread(
                _validate_active_child_sync, principal, effective_family_id
            )
            return effective_family_id
        except FamilyContentStateConflict as error:
            raise HTTPException(
                status_code=409,
                detail="This family is being deleted. Refresh and try again.",
            ) from error
        except PermissionError as error:
            raise HTTPException(
                status_code=403,
                detail="This child session is no longer active.",
            ) from error
        except Exception as error:
            LOGGER.exception("Could not validate child membership")
            raise HTTPException(
                status_code=503,
                detail="Family authorization is temporarily unavailable.",
            ) from error

    membership_family_id = requested
    if not membership_family_id and len(claimed_ids) == 1:
        membership_family_id = next(iter(claimed_ids))

    try:
        return await asyncio.to_thread(_discover_family_sync, principal, membership_family_id)
    except FamilyContentStateConflict as error:
        raise HTTPException(
            status_code=409,
            detail="This family is being deleted. Refresh and try again.",
        ) from error
    except PermissionError as error:
        raise HTTPException(status_code=403, detail="You do not belong to this family.") from error
    except LookupError as error:
        raise HTTPException(status_code=403, detail="No active family membership was found.") from error
    except RuntimeError as error:
        if str(error) == "multiple families":
            raise HTTPException(
                status_code=409,
                detail="Choose a family before processing this video.",
            ) from error
        LOGGER.exception("Could not resolve family membership")
        raise HTTPException(status_code=503, detail="Family authorization is temporarily unavailable.") from error
    except Exception as error:
        LOGGER.exception("Could not resolve family membership")
        raise HTTPException(status_code=503, detail="Family authorization is temporarily unavailable.") from error


def _validate_family_content_state_sync(
    family_id: str, expected_generation: int
) -> int:
    if AUTH_BACKEND == "local":
        result = _local_control_sync("content-state", {
            "familyId": family_id, "contentGeneration": expected_generation,
        })
        generation = result.get("contentGeneration")
        if type(generation) is not int or generation < 0:
            raise RuntimeError("Malformed private family content generation")
        if generation != expected_generation:
            raise FamilyContentStateConflict("Family content generation changed")
        return generation
    if firebase_firestore is None:
        raise RuntimeError("Firestore support is unavailable")
    snapshot = (
        firebase_firestore.client(app=_firebase_app())
        .collection("families")
        .document(family_id)
        .get()
    )
    if not snapshot.exists:
        raise FamilyContentStateConflict("family no longer exists")
    family = snapshot.to_dict() or {}
    if family.get("deletionPending") is True:
        raise FamilyContentStateConflict("family deletion pending")
    if family.get("contentResetInProgress") is True:
        raise FamilyContentStateConflict("family reset in progress")
    generation = family.get("contentGeneration", 0)
    if (
        isinstance(generation, bool)
        or not isinstance(generation, int)
        or generation < 0
    ):
        raise RuntimeError("Malformed family content generation")
    if generation != expected_generation:
        raise FamilyContentStateConflict("family content generation changed")
    return generation


async def validate_family_content_state(
    principal: Principal,
    family_id: str,
    expected_generation: Optional[int],
    *,
    reauthorize: bool = False,
) -> int:
    if principal.authentication_disabled:
        return expected_generation if expected_generation is not None else 0
    if expected_generation is None:
        raise HTTPException(
            status_code=409,
            detail=(
                "The family content version is required. Refresh and try again."
            ),
        )
    if reauthorize:
        await resolve_authorized_family(principal, family_id)
    try:
        return await asyncio.to_thread(
            _validate_family_content_state_sync,
            family_id,
            expected_generation,
        )
    except FamilyContentStateConflict as error:
        raise HTTPException(
            status_code=409,
            detail=(
                "Family content changed or is being reset. Refresh and try again."
            ),
        ) from error
    except Exception as error:
        LOGGER.exception("Could not validate the family content generation")
        raise HTTPException(
            status_code=503,
            detail="Family content validation is temporarily unavailable.",
        ) from error


def _media_quota_document_id(
    operation: str, scope_type: str, scope_value: str
) -> str:
    material = (
        f"haevn-media-quota:v1\0{operation}\0{scope_type}\0{scope_value}"
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def _quota_state(
    snapshot: Any,
    current_time: datetime,
    window_seconds: int,
) -> tuple[int, datetime]:
    if not snapshot.exists:
        return 0, current_time

    data = snapshot.to_dict() or {}
    count = data.get("count")
    window_started_at = data.get("windowStartedAt")
    if (
        isinstance(count, bool)
        or not isinstance(count, int)
        or count < 0
        or not isinstance(window_started_at, datetime)
    ):
        raise RuntimeError("Malformed durable media quota state")
    if window_started_at.tzinfo is None:
        window_started_at = window_started_at.replace(tzinfo=timezone.utc)
    else:
        window_started_at = window_started_at.astimezone(timezone.utc)

    elapsed_seconds = (current_time - window_started_at).total_seconds()
    if elapsed_seconds < -60:
        raise RuntimeError("Durable media quota window is in the future")
    if elapsed_seconds >= window_seconds:
        return 0, current_time
    return count, window_started_at


def _consume_media_quota_sync(
    principal: Principal,
    family_id: str,
    operation: str,
    current_time: Optional[datetime] = None,
) -> None:
    """Atomically charge durable user and family quotas in the active database."""
    if AUTH_BACKEND == "local":
        if operation not in MEDIA_QUOTA_POLICIES:
            raise RuntimeError("Unknown media quota operation")
        result = _local_control_sync("consume-quota", {
            "principal": _principal_payload(principal), "familyId": family_id,
            "operation": operation,
        })
        if result.get("consumed") is not True:
            raise RuntimeError("Durable media quota was not charged")
        return
    if firebase_firestore is None:
        raise RuntimeError("Firestore support is unavailable")
    policy = MEDIA_QUOTA_POLICIES.get(operation)
    if policy is None:
        raise RuntimeError("Unknown media quota operation")

    now = current_time or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    else:
        now = now.astimezone(timezone.utc)
    database = firebase_firestore.client(app=_firebase_app())
    # Reuse the server-only abuse-prevention collection used by Functions.
    # The domain-separated hash keeps these documents collision-independent.
    collection = database.collection("apiRateLimits")
    scopes = (
        ("user", principal.uid, policy.user_limit),
        ("family", family_id, policy.family_limit),
    )
    references = [
        collection.document(
            _media_quota_document_id(operation, scope_type, scope_value)
        )
        for scope_type, scope_value, _limit in scopes
    ]

    @firebase_firestore.transactional
    def consume(transaction: Any) -> None:
        # Firestore requires every transaction read to happen before its first
        # write. Checking both scopes first also makes charging all-or-none.
        snapshots = [
            reference.get(transaction=transaction) for reference in references
        ]
        states = [
            _quota_state(snapshot, now, policy.window_seconds)
            for snapshot in snapshots
        ]
        retry_after_values = []
        for (count, window_started_at), (_scope_type, _scope_value, limit) in zip(
            states, scopes
        ):
            if count >= limit:
                elapsed = max(0, int((now - window_started_at).total_seconds()))
                retry_after_values.append(
                    max(1, policy.window_seconds - elapsed)
                )
        if retry_after_values:
            raise MediaQuotaExceeded(max(retry_after_values))

        for reference, (scope_type, _scope_value, _limit), (
            count,
            window_started_at,
        ) in zip(references, scopes, states):
            transaction.set(
                reference,
                {
                    "count": count + 1,
                    "windowStartedAt": window_started_at,
                    "expiresAt": now
                    + timedelta(seconds=policy.window_seconds * 2),
                    "operation": operation,
                    "scopeType": scope_type,
                    "updatedAt": now,
                },
                merge=True,
            )

    consume(database.transaction(max_attempts=5))


async def consume_media_quota(
    principal: Principal, family_id: str, operation: str
) -> None:
    if principal.authentication_disabled:
        return
    try:
        await asyncio.to_thread(
            _consume_media_quota_sync, principal, family_id, operation
        )
    except MediaQuotaExceeded as error:
        raise HTTPException(
            status_code=429,
            detail=(
                "Media processing has reached its temporary usage limit. "
                "Please try again later."
            ),
            headers={"Retry-After": str(error.retry_after_seconds)},
        ) from error
    except FamilyContentStateConflict as error:
        raise HTTPException(status_code=409, detail="Family content changed. Refresh and try again.") from error
    except PermissionError as error:
        raise HTTPException(status_code=403, detail="This family membership is no longer active.") from error
    except Exception as error:
        # Production must not fall back to an in-memory/per-instance allowance:
        # that would let callers bypass the quota by reaching another instance.
        LOGGER.exception("Could not enforce durable media usage limits")
        raise HTTPException(
            status_code=503,
            detail="Media usage limits are temporarily unavailable.",
        ) from error


async def _acquire_job_slot() -> None:
    try:
        await asyncio.wait_for(_JOB_SEMAPHORE.acquire(), timeout=QUEUE_TIMEOUT_SECONDS)
    except asyncio.TimeoutError as error:
        raise HTTPException(
            status_code=429,
            detail="The media processor is busy. Please try again shortly.",
            headers={"Retry-After": str(QUEUE_TIMEOUT_SECONDS)},
        ) from error


async def _extract_ytdlp_info(clean_url: str) -> dict[str, Any]:
    await _acquire_job_slot()
    try:
        code, stdout, _ = await run_cmd(
            [
                "yt-dlp",
                "--dump-single-json",
                "--no-playlist",
                "--no-warnings",
                "--quiet",
                "--socket-timeout",
                "15",
                "--retries",
                "2",
                clean_url,
            ],
            EXTRACT_TIMEOUT_SECONDS,
        )
    finally:
        _JOB_SEMAPHORE.release()

    if code != 0 or not stdout.strip():
        LOGGER.warning("yt-dlp metadata extraction failed with exit code %s", code)
        raise HTTPException(status_code=422, detail="The video provider could not supply metadata.")
    try:
        data = json.loads(stdout)
    except json.JSONDecodeError as error:
        LOGGER.warning("yt-dlp returned malformed metadata")
        raise HTTPException(status_code=502, detail="The video provider returned invalid metadata.") from error

    duration = int(data.get("duration") or 0)
    if duration and duration > MAX_DURATION_SECONDS:
        raise HTTPException(
            status_code=413,
            detail=f"Videos must be {MAX_DURATION_SECONDS // 60} minutes or shorter.",
        )
    estimated_size = int(data.get("filesize") or data.get("filesize_approx") or 0)
    if estimated_size and estimated_size > MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail="This video is too large to process.")
    return data


def _metadata_response(data: dict[str, Any], clean_url: str) -> dict[str, Any]:
    return {
        "success": True,
        "videoId": data.get("id") or get_safe_id(clean_url),
        "title": data.get("title") or data.get("fulltitle") or "Shared Video",
        "description": str(data.get("description") or "")[:1_000],
        "thumbnailUrl": data.get("thumbnail"),
        "duration": int(data.get("duration") or 0),
        "uploader": data.get("uploader") or data.get("channel") or "Unknown Creator",
        "originalUrl": clean_url,
    }


async def _download_to_path(
    clean_url: str, final_path: Path, duration_seconds: int = 0
) -> None:
    final_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + DOWNLOAD_TIMEOUT_SECONDS

    def remaining_seconds() -> int:
        return max(1, math.ceil(deadline - time.monotonic()))

    def find_source(attempt_directory: Path) -> Optional[Path]:
        # yt-dlp selects the final extension after merging. Restrict discovery to
        # known media containers so a sidecar or an unfinished fragment can never
        # be mistaken for the downloaded video.
        media_suffixes = {
            ".3gp",
            ".avi",
            ".flv",
            ".m4v",
            ".mkv",
            ".mov",
            ".mp4",
            ".mpeg",
            ".mpg",
            ".ts",
            ".webm",
        }
        candidates = [
            path
            for path in attempt_directory.iterdir()
            if path.is_file() and path.suffix.lower() in media_suffixes
        ]
        return max(candidates, key=lambda path: path.stat().st_size, default=None)

    async def download_attempt(
        attempt_root: Path, *, remove_sponsors: bool
    ) -> tuple[int, Optional[Path]]:
        attempt_root.mkdir()
        output_template = attempt_root / "source.%(ext)s"
        arguments = [
            "yt-dlp",
            "--no-playlist",
            "--no-warnings",
            "--quiet",
            "--socket-timeout",
            "20",
            "--retries",
            "2",
            "--fragment-retries",
            "2",
            "--max-filesize",
            str(MAX_FILE_BYTES),
            "--match-filter",
            f"duration <= {MAX_DURATION_SECONDS}",
            "-f",
            "bestvideo[height<=1080]+bestaudio/best[height<=1080]",
            "-o",
            str(output_template),
        ]
        if remove_sponsors:
            arguments.extend(["--sponsorblock-remove", "all"])
        # Keep the untrusted provider URL last and never log this argument list.
        arguments.append(clean_url)
        code, _, _ = await run_cmd(arguments, remaining_seconds())
        return code, find_source(attempt_root)

    with tempfile.TemporaryDirectory(
        prefix="haevn-media-", dir=MEDIA_DIR / ".tmp" if STORAGE_BACKEND == "local" else None
    ) as temporary_directory:
        temporary_root = Path(temporary_directory)
        code, source_path = await download_attempt(
            temporary_root / "sponsorblock", remove_sponsors=True
        )
        if code != 0 or source_path is None:
            if code == 124 or time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail="Media processing timed out.")
            LOGGER.info("SponsorBlock download failed; retrying without SponsorBlock")
            # Release failed fragments before a second attempt consumes space.
            shutil.rmtree(temporary_root / "sponsorblock")
            code, source_path = await download_attempt(
                temporary_root / "fallback", remove_sponsors=False
            )
        if code != 0 or source_path is None:
            if code == 124 or time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail="Media processing timed out.")
            LOGGER.warning("yt-dlp download failed with exit code %s", code)
            raise HTTPException(status_code=422, detail="The video could not be downloaded.")

        source_size = source_path.stat().st_size
        if source_size < 10_240:
            raise HTTPException(status_code=422, detail="The downloaded video was incomplete.")
        if source_size > MAX_FILE_BYTES:
            raise HTTPException(status_code=413, detail="The downloaded video exceeds the size limit.")

        # A .mp4 extension alone does not guarantee an iPad-compatible file.
        # Normalize every provider format to H.264/AAC, even dimensions, and a
        # front-loaded MP4 index. -fs bounds disk use; a capped/incomplete result
        # is rejected by the postcondition below rather than published.
        transcoded_path = temporary_root / "video.mp4"
        audio_bitrate = 128_000
        video_rate_arguments = ["-crf", "23"]
        if duration_seconds > 0:
            # Leave 12% for muxing variance while targeting a bitrate that keeps
            # even the maximum accepted duration below the configured file cap.
            target_total_bitrate = int(
                MAX_FILE_BYTES * 8 * 0.88 / max(1, duration_seconds)
            )
            audio_bitrate = 96_000 if target_total_bitrate >= 300_000 else 48_000
            target_video_bitrate = min(
                5_000_000, target_total_bitrate - audio_bitrate
            )
            if target_video_bitrate < 100_000:
                raise HTTPException(
                    status_code=413,
                    detail="The video cannot fit within the configured media size limit.",
                )
            video_rate_arguments = [
                "-b:v",
                str(target_video_bitrate),
                "-maxrate",
                str(target_video_bitrate * 2),
                "-bufsize",
                str(target_video_bitrate * 4),
            ]

        code, _, _ = await run_cmd(
            [
                "ffmpeg",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(source_path),
                "-threads",
                str(FFMPEG_THREADS),
                "-filter_threads",
                str(FFMPEG_THREADS),
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-sn",
                "-dn",
                "-vf",
                "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                *video_rate_arguments,
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                str(audio_bitrate),
                "-movflags",
                "+faststart",
                "-max_muxing_queue_size",
                "2048",
                "-fs",
                str(MAX_FILE_BYTES),
                "-f",
                "mp4",
                str(transcoded_path),
            ],
            remaining_seconds(),
        )
        if code != 0 or not transcoded_path.exists():
            if code == 124 or time.monotonic() >= deadline:
                raise HTTPException(status_code=504, detail="Media processing timed out.")
            LOGGER.warning("ffmpeg normalization failed with exit code %s", code)
            raise HTTPException(status_code=422, detail="The video could not be converted safely.")

        file_size = transcoded_path.stat().st_size
        if file_size < 10_240:
            raise HTTPException(status_code=422, detail="The converted video was incomplete.")
        if file_size >= MAX_FILE_BYTES:
            raise HTTPException(status_code=413, detail="The converted video exceeds the size limit.")
        shutil.move(str(transcoded_path), str(final_path))


def make_media_reference(family_id: str, filename: str) -> str:
    return f"{normalize_family_id(family_id)}/{normalize_filename(filename)}"


def parse_media_reference(media_reference: str) -> tuple[str, str]:
    parts = media_reference.strip().split("/")
    if len(parts) != 2:
        raise HTTPException(status_code=400, detail="The media reference is invalid.")
    return normalize_family_id(parts[0]), normalize_filename(parts[1])


def _cloud_object_name(family_id: str, filename: str) -> str:
    return f"families/{family_id}/media/{filename}"


def _remove_legacy_download_token(blob: Any) -> None:
    """Revoke old permanent links and keep HTTP caching below the URL lifetime."""
    metadata = dict(blob.metadata or {})
    changed = metadata.pop("firebaseStorageDownloadTokens", None) is not None
    desired_cache_control = "private, max-age=300"
    if getattr(blob, "cache_control", None) != desired_cache_control:
        blob.cache_control = desired_cache_control
        changed = True
    if changed:
        blob.metadata = metadata or None
        blob.patch(timeout=60)


def _generate_cloud_signed_url(blob: Any) -> tuple[str, str]:
    if google_auth is None or GoogleAuthRequest is None:
        raise RuntimeError("Google authentication support is unavailable")
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=SIGNED_URL_TTL_SECONDS)
    credentials, _ = google_auth.default(
        scopes=["https://www.googleapis.com/auth/cloud-platform"]
    )

    if google_service_account is not None and isinstance(
        credentials, google_service_account.Credentials
    ):
        url = blob.generate_signed_url(
            version="v4",
            expiration=expires_at,
            method="GET",
            response_type="video/mp4",
            credentials=credentials,
        )
    else:
        credentials.refresh(GoogleAuthRequest())
        service_account_email = getattr(credentials, "service_account_email", None)
        if not service_account_email or not credentials.token:
            raise RuntimeError("The runtime identity cannot sign Cloud Storage URLs")
        url = blob.generate_signed_url(
            version="v4",
            expiration=expires_at,
            method="GET",
            response_type="video/mp4",
            service_account_email=service_account_email,
            access_token=credentials.token,
        )
    return url, expires_at.isoformat()


def _existing_cloud_media_sync(
    family_id: str,
    filename: str,
    content_generation: Optional[int] = None,
) -> Optional[tuple[str, int, str]]:
    if not STORAGE_BUCKET or cloud_storage is None:
        return None
    client = cloud_storage.Client(project=os.getenv("GOOGLE_CLOUD_PROJECT") or None)
    bucket = client.bucket(STORAGE_BUCKET)
    object_name = _cloud_object_name(family_id, filename)
    blob = bucket.blob(object_name)
    if not blob.exists():
        return None
    blob.reload()
    if content_generation is not None:
        stored_generation = (blob.metadata or {}).get("contentGeneration")
        if stored_generation is None:
            if content_generation != 0:
                return None
        elif (
            not isinstance(stored_generation, str)
            or not stored_generation.isdigit()
            or int(stored_generation) != content_generation
        ):
            return None
    file_size = int(blob.size or 0)
    if file_size < 10_240 or file_size > MAX_FILE_BYTES:
        return None
    _remove_legacy_download_token(blob)
    signed_url, expires_at = _generate_cloud_signed_url(blob)
    return signed_url, file_size, expires_at


def _upload_to_cloud_sync(
    local_path: Path,
    family_id: str,
    filename: str,
    content_generation: int,
) -> tuple[str, str, int]:
    if not STORAGE_BUCKET or cloud_storage is None:
        raise RuntimeError("Cloud Storage is not configured")
    client = cloud_storage.Client(project=os.getenv("GOOGLE_CLOUD_PROJECT") or None)
    bucket = client.bucket(STORAGE_BUCKET)
    object_name = _cloud_object_name(family_id, filename)
    blob = bucket.blob(object_name)

    existing_generation = 0
    if blob.exists():
        blob.reload()
        _remove_legacy_download_token(blob)
        existing_generation = int(blob.generation or 0)
        if existing_generation <= 0:
            raise RuntimeError("Cloud Storage object generation is unavailable")
    blob.metadata = {
        key: value
        for key, value in (blob.metadata or {}).items()
        if key != "firebaseStorageDownloadTokens"
    }
    blob.metadata["contentGeneration"] = str(content_generation)
    blob.cache_control = "private, max-age=300"
    blob.upload_from_filename(
        str(local_path),
        content_type="video/mp4",
        timeout=300,
        checksum="auto",
        if_generation_match=existing_generation,
    )
    uploaded_generation = int(blob.generation or 0)
    if uploaded_generation <= 0:
        raise RuntimeError("Uploaded Cloud Storage generation is unavailable")
    try:
        signed_url, expires_at = _generate_cloud_signed_url(blob)
    except Exception:
        try:
            blob.delete(if_generation_match=uploaded_generation, timeout=60)
        except Exception:
            LOGGER.exception("Could not remove media after URL signing failed")
        raise
    return signed_url, expires_at, uploaded_generation


def _delete_cloud_media_generation_sync(
    family_id: str, filename: str, object_generation: int
) -> None:
    if not STORAGE_BUCKET or cloud_storage is None:
        raise RuntimeError("Cloud Storage is not configured")
    client = cloud_storage.Client(project=os.getenv("GOOGLE_CLOUD_PROJECT") or None)
    blob = client.bucket(STORAGE_BUCKET).blob(
        _cloud_object_name(family_id, filename)
    )
    blob.delete(if_generation_match=object_generation, timeout=60)


def _signed_local_url(
    request: Request, family_id: str, filename: str, *,
    principal: Optional[Principal] = None, content_generation: Optional[int] = None,
    object_generation: Optional[str] = None, video_id: str = "",
) -> tuple[str, str]:
    base_url = PUBLIC_BASE_URL or str(request.base_url).rstrip("/")
    path = f"/media/{quote(family_id, safe='')}/{quote(filename, safe='')}"
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=LOCAL_URL_TTL_SECONDS)
    if not AUTH_REQUIRED:
        return f"{base_url}{path}", expires_at.isoformat()
    if not MEDIA_SIGNING_SECRET:
        raise HTTPException(
            status_code=503,
            detail="Local media signing is not configured.",
        )
    expires = int(expires_at.timestamp())
    context = ""
    if STORAGE_BACKEND == "local":
        if principal is None or content_generation is None or object_generation is None:
            raise HTTPException(status_code=503, detail="Playback authorization is unavailable.")
        claims = {key: principal.claims[key] for key in (
            "role", "childId", "credentialVersion", "familyId", "familyIds", "email_verified"
        ) if key in principal.claims}
        value = {"uid": principal.uid, "email": principal.email, "claims": claims,
                 "contentGeneration": content_generation, "generation": object_generation,
                 "videoId": video_id}
        context = base64.urlsafe_b64encode(json.dumps(value, separators=(",", ":")).encode()).decode().rstrip("=")
    payload = _local_signature_payload(family_id, filename, expires, context)
    signature = hmac.new(MEDIA_SIGNING_SECRET, payload, hashlib.sha256).hexdigest()
    query = f"expires={expires}&token={signature}"
    if context:
        query += f"&context={context}"
    return f"{base_url}{path}?{query}", expires_at.isoformat()


def _local_signature_payload(family_id: str, filename: str, expires: int, context: str) -> bytes:
    suffix = f":v2:{context}" if context else ""
    return f"{family_id}/{filename}:{expires}{suffix}".encode("utf-8")


def _valid_media_signature(family_id: str, filename: str, expires: str, token: str, context: str = "") -> bool:
    if not MEDIA_SIGNING_SECRET or not expires.isascii() or not expires.isdigit() or len(expires) > 12 or len(context) > 4096:
        return False
    expiry = int(expires)
    if expiry < int(time.time()) or expiry > int(time.time()) + LOCAL_URL_TTL_SECONDS + 60:
        return False
    if STORAGE_BACKEND == "local" and not context:
        return False
    payload = _local_signature_payload(family_id, filename, expiry, context)
    expected = hmac.new(MEDIA_SIGNING_SECRET, payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, token)


def _decode_local_context(context: str) -> tuple[Principal, dict[str, Any]]:
    try:
        data = json.loads(base64.urlsafe_b64decode(context + "=" * (-len(context) % 4)))
        if not isinstance(data, dict) or not isinstance(data.get("claims"), dict):
            raise ValueError("Invalid context")
        if not isinstance(data.get("uid"), str) or not 1 <= len(data["uid"]) <= 128:
            raise ValueError("Invalid principal")
        if data.get("email") is not None and not isinstance(data["email"], str):
            raise ValueError("Invalid email")
        if type(data.get("contentGeneration")) is not int or data["contentGeneration"] < 0:
            raise ValueError("Invalid content generation")
        if not re.fullmatch(r"[a-f0-9]{32}", str(data.get("generation", ""))):
            raise ValueError("Invalid object generation")
        if not isinstance(data.get("videoId"), str):
            raise ValueError("Invalid video")
        return Principal(uid=data["uid"], email=data.get("email"), claims=data["claims"]), data
    except (ValueError, TypeError, KeyError) as error:
        raise HTTPException(status_code=401, detail="Invalid playback authorization.") from error


def _read_local_media(family_id: str, filename: str, content_generation=None):
    try:
        record = local_media.read_media(MEDIA_DIR, family_id, filename, content_generation)
    except local_media.LocalMediaError as error:
        raise HTTPException(status_code=404, detail="Media file not found.") from error
    if record is None:
        raise HTTPException(status_code=404, detail="Media file not found.")
    return record


@app.get("/api/haevn/health")
async def health_check(response: Response) -> dict[str, Any]:
    """Lightweight readiness information without exposing local paths or secrets."""
    executable = shutil.which("yt-dlp")
    ffmpeg_executable = shutil.which("ffmpeg")
    local_ready = (
        STORAGE_BACKEND == "local" and MEDIA_DIR.is_dir()
        and os.access(MEDIA_DIR, os.W_OK) and len(MEDIA_SIGNING_SECRET) >= 32
        and (os.name == "nt" or bool(shutil.which("prlimit")))
        and LOCAL_FAMILY_BYTES >= MAX_FILE_BYTES + 4096
        and LOCAL_TOTAL_BYTES >= 4 * MAX_FILE_BYTES + 1024 * 1024
    )
    if local_ready:
        try:
            local_media.safe_path(MEDIA_DIR, "health", "health.mp4")
        except local_media.LocalMediaError:
            local_ready = False
    local_authorization_ready = False
    if AUTH_REQUIRED and AUTH_BACKEND == "local":
        try:
            result = await asyncio.to_thread(_local_control_client().call, "health", {})
            local_authorization_ready = result.get("ready") is True
        except Exception:
            local_authorization_ready = False
    authentication_ready = (
        local_authorization_ready and STORAGE_BACKEND == "local"
        if AUTH_BACKEND == "local"
        else (firebase_admin is not None and firebase_firestore is not None
              and (not REQUIRE_APP_CHECK or firebase_app_check is not None))
    )
    ready = bool(executable and ffmpeg_executable) and (
        not AUTH_REQUIRED
        or (
            authentication_ready
            and (local_ready if STORAGE_BACKEND == "local" else (
                cloud_storage is not None and bool(STORAGE_BUCKET)
            ))
        )
    )
    if not ready:
        response.status_code = 503
    return {
        "status": "ok" if ready else "degraded",
        "service": "haevn-media-server",
        "version": app.version,
        "ytDlpAvailable": bool(executable),
        "ffmpegAvailable": bool(ffmpeg_executable),
        "authenticationRequired": AUTH_REQUIRED,
        "authenticationBackend": AUTH_BACKEND,
        "localAuthorizationReady": local_authorization_ready,
        "durableMediaQuotasRequired": AUTH_REQUIRED,
        "appCheckRequired": AUTH_REQUIRED and REQUIRE_APP_CHECK,
        "firebaseAppCheckAvailable": firebase_app_check is not None,
        "firebaseAdminAvailable": firebase_admin is not None,
        "firebaseFirestoreAvailable": firebase_firestore is not None,
        "cloudStorageConfigured": bool(STORAGE_BUCKET),
        "storageBackend": STORAGE_BACKEND,
        "localStorageConfigured": local_ready,
    }


@app.post("/api/haevn/extract-url")
async def extract_url_from_text(
    request_body: UrlParseRequest,
    _principal: Principal = Depends(require_parent_principal),
) -> dict[str, str]:
    clean_url = validate_media_url(request_body.text)
    return {"clean_url": clean_url, "safe_id": get_safe_id(clean_url)}


@app.post("/api/haevn/extract")
async def extract_metadata(
    request_body: ExtractRequest,
    principal: Principal = Depends(require_parent_principal),
) -> dict[str, Any]:
    clean_url = validate_media_url(request_body.url)
    family_id = await resolve_authorized_family(principal, request_body.family_id)
    content_generation = await validate_family_content_state(
        principal, family_id, request_body.content_generation
    )
    await consume_media_quota(principal, family_id, "extract")
    data = await _extract_ytdlp_info(clean_url)
    await validate_family_content_state(
        principal,
        family_id,
        content_generation,
        reauthorize=True,
    )
    response = _metadata_response(data, clean_url)
    response["contentGeneration"] = content_generation
    return response


@app.post("/api/haevn/download")
async def download_clean_video(
    request_body: DownloadRequest,
    request: Request,
    principal: Principal = Depends(require_parent_principal),
) -> dict[str, Any]:
    clean_url = validate_media_url(request_body.url)
    family_id = await resolve_authorized_family(principal, request_body.family_id)
    content_generation = await validate_family_content_state(
        principal, family_id, request_body.content_generation
    )
    await consume_media_quota(principal, family_id, "download")
    metadata = await _extract_ytdlp_info(clean_url)
    safe_id = get_safe_id(clean_url)
    if STORAGE_BACKEND == "local":
        return await _download_durable_local(
            request, principal, clean_url, family_id, content_generation, metadata, safe_id
        )
    filename = normalize_filename(f"{safe_id}.mp4")
    output_path = MEDIA_DIR / family_id / filename
    lock_key = f"{family_id}/{filename}"
    download_lock = _DOWNLOAD_LOCKS.setdefault(lock_key, asyncio.Lock())
    uploaded_object_generation: Optional[int] = None

    async def cleanup_new_output() -> None:
        output_path.unlink(missing_ok=True)
        if uploaded_object_generation is None:
            return
        try:
            await asyncio.to_thread(
                _delete_cloud_media_generation_sync,
                family_id,
                filename,
                uploaded_object_generation,
            )
        except Exception:
            # A generation-match failure means another writer already replaced
            # this object; never delete that newer writer's media.
            LOGGER.exception("Could not remove an abandoned media generation")

    async with download_lock:
        cloud_cached: Optional[tuple[str, int, str]] = None
        if request_body.upload_to_firebase and STORAGE_BUCKET:
            try:
                cloud_cached = await asyncio.to_thread(
                    _existing_cloud_media_sync,
                    family_id,
                    filename,
                    content_generation,
                )
            except Exception as error:
                LOGGER.exception("Cloud Storage lookup failed for an authenticated media job")
                raise HTTPException(
                    status_code=503,
                    detail="Durable media storage is temporarily unavailable.",
                ) from error

        cached = bool(cloud_cached) or (
            output_path.exists() and 10_240 <= output_path.stat().st_size <= MAX_FILE_BYTES
        )
        if cloud_cached:
            media_url, file_size, media_url_expires_at = cloud_cached
            storage_kind = "firebase"
        elif not cached:
            if output_path.exists():
                output_path.unlink()
            await _acquire_job_slot()
            try:
                await _download_to_path(
                    clean_url, output_path, int(metadata.get("duration") or 0)
                )
            finally:
                _JOB_SEMAPHORE.release()

        if not cloud_cached:
            file_size = output_path.stat().st_size
            storage_kind = "local"
        if not cloud_cached and request_body.upload_to_firebase and STORAGE_BUCKET:
            try:
                await validate_family_content_state(
                    principal,
                    family_id,
                    content_generation,
                    reauthorize=True,
                )
            except HTTPException:
                if not cached:
                    output_path.unlink(missing_ok=True)
                raise
            try:
                (
                    media_url,
                    media_url_expires_at,
                    uploaded_object_generation,
                ) = await asyncio.to_thread(
                    _upload_to_cloud_sync,
                    output_path,
                    family_id,
                    filename,
                    content_generation,
                )
                storage_kind = "firebase"
            except Exception as error:
                LOGGER.exception("Cloud Storage upload failed for an authenticated media job")
                raise HTTPException(
                    status_code=503,
                    detail="The clean video was created but durable storage is temporarily unavailable.",
                ) from error
            try:
                await validate_family_content_state(
                    principal,
                    family_id,
                    content_generation,
                    reauthorize=True,
                )
            except HTTPException:
                await cleanup_new_output()
                raise
            if not KEEP_LOCAL_CACHE:
                output_path.unlink(missing_ok=True)
        elif not cloud_cached and request_body.upload_to_firebase and AUTH_REQUIRED:
            raise HTTPException(
                status_code=503,
                detail="Durable media storage is not configured.",
            )
        elif not cloud_cached:
            media_url, media_url_expires_at = _signed_local_url(request, family_id, filename)

    try:
        await validate_family_content_state(
            principal,
            family_id,
            content_generation,
            reauthorize=True,
        )
    except HTTPException:
        if uploaded_object_generation is not None or not cached:
            await cleanup_new_output()
        raise

    return {
        "success": True,
        "videoId": metadata.get("id") or safe_id,
        "filename": filename,
        "videoUrl": media_url,
        # Backward-compatible field while the app's Video model still uses this name.
        "localVideoUrl": media_url,
        "storage": storage_kind,
        "mediaReference": make_media_reference(family_id, filename),
        "videoUrlExpiresAt": media_url_expires_at,
        "familyId": family_id,
        "fileSize": file_size,
        "duration": int(metadata.get("duration") or 0),
        "cached": cached,
        "contentGeneration": content_generation,
    }


async def _download_durable_local(
    request: Request, principal: Principal, clean_url: str, family_id: str,
    content_generation: int, metadata: dict[str, Any], safe_id: str,
) -> dict[str, Any]:
    if AUTH_REQUIRED and len(MEDIA_SIGNING_SECRET) < 32:
        raise HTTPException(status_code=503, detail="Local media signing is not configured.")
    filename = normalize_filename(f"{safe_id[:72]}_g{content_generation}_{uuid.uuid4().hex}.mp4")
    published = None
    await _acquire_job_slot()
    try:
        with local_media.reserve_job(
            MEDIA_DIR, family_id, MAX_FILE_BYTES, LOCAL_TOTAL_BYTES,
            LOCAL_FAMILY_BYTES, LOCAL_FREE_FLOOR_BYTES,
        ):
            # The scratch directory is on the persistent volume so publishing
            # requires neither a second full-size copy nor a cross-device move.
            with tempfile.TemporaryDirectory(prefix="publish-", dir=MEDIA_DIR / ".tmp") as temporary:
                staged = Path(temporary) / filename
                await validate_family_content_state(principal, family_id, content_generation, reauthorize=True)
                await _download_to_path(clean_url, staged, int(metadata.get("duration") or 0))
                await validate_family_content_state(principal, family_id, content_generation, reauthorize=True)
                published = local_media.publish(
                    MEDIA_DIR, family_id, filename, staged, content_generation, MAX_FILE_BYTES
                )
                # If a reset happened while publishing, remove this exact unique
                # file; cleanup can never target a newer generation's filename.
                await validate_family_content_state(principal, family_id, content_generation, reauthorize=True)
                media_url, expires = _signed_local_url(
                    request, family_id, filename, principal=principal,
                    content_generation=content_generation, object_generation=published["generation"],
                )
                return {
                    "success": True, "videoId": metadata.get("id") or safe_id,
                    "filename": filename, "videoUrl": media_url, "localVideoUrl": media_url,
                    "storage": "local", "mediaReference": make_media_reference(family_id, filename),
                    "videoUrlExpiresAt": expires, "familyId": family_id,
                    "fileSize": published["size"], "duration": int(metadata.get("duration") or 0),
                    "cached": False, "contentGeneration": content_generation,
                }
    except BaseException as error:
        if published is not None:
            try:
                local_media.delete_generation(MEDIA_DIR, family_id, filename, published["generation"])
            except (OSError, local_media.LocalMediaError):
                LOGGER.exception("Could not remove an abandoned local media generation")
        if isinstance(error, local_media.LocalMediaFull):
            raise HTTPException(status_code=507, detail=str(error)) from error
        if isinstance(error, local_media.LocalMediaBusy):
            raise HTTPException(status_code=429, detail="A media job is already running. Try again shortly.", headers={"Retry-After": "20"}) from error
        if isinstance(error, local_media.LocalMediaError):
            raise HTTPException(status_code=503, detail="Durable local media storage is unavailable.") from error
        if isinstance(error, OSError):
            raise HTTPException(
                status_code=507 if error.errno == errno.ENOSPC else 503,
                detail="Durable local media storage is unavailable.",
            ) from error
        raise
    finally:
        _JOB_SEMAPHORE.release()


@app.post("/api/haevn/media-url")
async def refresh_media_url(
    request_body: MediaUrlRequest,
    request: Request,
    principal: Principal = Depends(require_principal),
) -> dict[str, Any]:
    """Exchange a non-secret media reference for a short-lived playback URL."""
    family_id, filename = parse_media_reference(request_body.media_reference)
    normalized_reference = make_media_reference(family_id, filename)
    await resolve_authorized_family(principal, family_id)
    content_generation = await validate_family_content_state(
        principal, family_id, request_body.content_generation
    )
    if not principal.authentication_disabled:
        try:
            await asyncio.to_thread(
                _authorize_video_access_sync,
                principal,
                family_id,
                request_body.video_id,
                normalized_reference,
            )
        except FamilyContentStateConflict as error:
            raise HTTPException(status_code=409, detail="Family content changed. Refresh and try again.") from error
        except FileNotFoundError as error:
            raise HTTPException(status_code=404, detail="Saved video not found.") from error
        except PermissionError as error:
            raise HTTPException(
                status_code=403,
                detail="This video is not assigned to the active profile.",
            ) from error
        except Exception as error:
            LOGGER.exception("Could not authorize saved-video media access")
            raise HTTPException(
                status_code=503,
                detail="Video authorization is temporarily unavailable.",
            ) from error

    if STORAGE_BACKEND == "local":
        file_path, local_metadata = _read_local_media(family_id, filename, content_generation)
        media_url, media_url_expires_at = _signed_local_url(
            request, family_id, filename, principal=principal,
            content_generation=content_generation, object_generation=local_metadata["generation"],
            video_id=request_body.video_id,
        )
        file_size = local_metadata["size"]
        storage_kind = "local"
    elif STORAGE_BUCKET:
        try:
            cloud_media = await asyncio.to_thread(
                _existing_cloud_media_sync,
                family_id,
                filename,
                content_generation,
            )
        except Exception as error:
            LOGGER.exception("Could not create a short-lived media URL")
            raise HTTPException(
                status_code=503,
                detail="The clean video is temporarily unavailable.",
            ) from error
        if not cloud_media:
            raise HTTPException(status_code=404, detail="Media file not found.")
        media_url, file_size, media_url_expires_at = cloud_media
        storage_kind = "firebase"
    else:
        file_path = MEDIA_DIR / family_id / filename
        if not file_path.is_file() or MEDIA_DIR not in file_path.parents:
            raise HTTPException(status_code=404, detail="Media file not found.")
        media_url, media_url_expires_at = _signed_local_url(request, family_id, filename)
        file_size = file_path.stat().st_size
        storage_kind = "local"

    await validate_family_content_state(
        principal,
        family_id,
        content_generation,
        reauthorize=True,
    )

    return {
        "success": True,
        "mediaReference": normalized_reference,
        "videoUrl": media_url,
        "videoUrlExpiresAt": media_url_expires_at,
        "storage": storage_kind,
        "fileSize": file_size,
        "contentGeneration": content_generation,
    }


@app.get("/media/{family_id}/{filename}")
async def serve_media(family_id: str, filename: str, request: Request):
    """Reauthorize every durable local playback/range request before streaming."""
    family_id = normalize_family_id(family_id)
    filename = normalize_filename(filename)

    if STORAGE_BACKEND == "local":
        file_path, local_metadata = _read_local_media(family_id, filename)
        if AUTH_REQUIRED:
            context = request.query_params.get("context", "")
            if _valid_media_signature(
                family_id, filename, request.query_params.get("expires", ""),
                request.query_params.get("token", ""), context,
            ):
                principal, playback = _decode_local_context(context)
                if (playback["generation"] != local_metadata["generation"] or
                    playback["contentGeneration"] != local_metadata["contentGeneration"]):
                    raise HTTPException(status_code=409, detail="This playback link is no longer current.")
                video_id = playback["videoId"]
            else:
                principal = await require_principal(request)
                video_id = request.query_params.get("video_id", "")
            await validate_family_content_state(
                principal, family_id, local_metadata["contentGeneration"], reauthorize=True
            )
            if principal.claims.get("role") == "child" and not video_id:
                raise HTTPException(status_code=403, detail="A saved video is required for child playback.")
            if video_id:
                try:
                    await asyncio.to_thread(
                        _authorize_video_access_sync, principal, family_id, video_id,
                        make_media_reference(family_id, filename),
                    )
                except FamilyContentStateConflict as error:
                    raise HTTPException(status_code=409, detail="Family content changed. Refresh and try again.") from error
                except FileNotFoundError as error:
                    raise HTTPException(status_code=404, detail="Saved video not found.") from error
                except PermissionError as error:
                    raise HTTPException(status_code=403, detail="This video is not assigned to the active profile.") from error
                except Exception as error:
                    LOGGER.exception("Could not authorize durable local playback")
                    raise HTTPException(status_code=503, detail="Video authorization is temporarily unavailable.") from error
    elif AUTH_REQUIRED:
        expires = request.query_params.get("expires", "")
        token = request.query_params.get("token", "")
        if not _valid_media_signature(family_id, filename, expires, token):
            principal = await require_principal(request)
            await resolve_authorized_family(principal, family_id)
            if principal.claims.get("role") == "child":
                video_id = request.query_params.get("video_id", "")
                if not video_id:
                    raise HTTPException(
                        status_code=403,
                        detail="A saved video is required for child playback.",
                    )
                try:
                    await asyncio.to_thread(
                        _authorize_video_access_sync,
                        principal,
                        family_id,
                        video_id,
                        make_media_reference(family_id, filename),
                    )
                except FileNotFoundError as error:
                    raise HTTPException(status_code=404, detail="Saved video not found.") from error
                except PermissionError as error:
                    raise HTTPException(
                        status_code=403,
                        detail="This video is not assigned to the active profile.",
                    ) from error
                except Exception as error:
                    LOGGER.exception("Could not authorize local child media access")
                    raise HTTPException(
                        status_code=503,
                        detail="Video authorization is temporarily unavailable.",
                    ) from error

    if STORAGE_BACKEND != "local":
        file_path = MEDIA_DIR / family_id / filename
    if not file_path.is_file() or MEDIA_DIR not in file_path.resolve().parents:
        raise HTTPException(status_code=404, detail="Media file not found.")
    file_size = file_path.stat().st_size
    range_header = request.headers.get("range")

    if range_header:
        range_match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
        if not range_match or not any(range_match.groups()):
            raise HTTPException(
                status_code=416,
                detail="Invalid byte range.",
                headers={"Content-Range": f"bytes */{file_size}"},
            )
        if not range_match.group(1):
            suffix_length = int(range_match.group(2))
            if suffix_length <= 0:
                raise HTTPException(
                    status_code=416,
                    detail="Invalid byte range.",
                    headers={"Content-Range": f"bytes */{file_size}"},
                )
            start = max(0, file_size - suffix_length)
            end = file_size - 1
        else:
            start = int(range_match.group(1))
            end = int(range_match.group(2)) if range_match.group(2) else file_size - 1
        if start >= file_size or start > end:
            raise HTTPException(
                status_code=416,
                detail="Requested byte range is unavailable.",
                headers={"Content-Range": f"bytes */{file_size}"},
            )
        end = min(end, file_size - 1)
        content_length = end - start + 1

        def iter_file():
            with file_path.open("rb") as file_handle:
                file_handle.seek(start)
                remaining = content_length
                while remaining:
                    chunk = file_handle.read(min(remaining, 1024 * 1024))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        return StreamingResponse(
            iter_file(),
            status_code=206,
            media_type="video/mp4",
            headers={
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Accept-Ranges": "bytes",
                "Content-Length": str(content_length),
                "Cache-Control": "private, no-store" if STORAGE_BACKEND == "local" else "private, max-age=3600",
            },
        )

    return FileResponse(
        path=str(file_path),
        media_type="video/mp4",
        headers={
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-store" if STORAGE_BACKEND == "local" else "private, max-age=3600",
        },
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host=os.getenv("HOST", "127.0.0.1"),
        port=_env_int("PORT", 9123),
        proxy_headers=True,
        # Playback query strings contain bearer signatures and limited identity
        # context. The reverse proxy may log paths without query strings.
        access_log=False,
    )
