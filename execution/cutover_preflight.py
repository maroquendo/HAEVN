#!/usr/bin/env python3
"""Read-only go/no-go checks for a HAEVN Hostinger origin or domain cutover.

Examples:
  python execution/cutover_preflight.py --origin https://haevn-preview.srv1306301.hstgr.cloud
  python execution/cutover_preflight.py --origin https://gotohaevn.com \
      --hostnames gotohaevn.com www.gotohaevn.com \
      --expected-host srv1306301.hstgr.cloud --check-google-oauth

Checks (no accounts, family data, email, push or provider downloads are touched):
  * DNS for each hostname, optionally compared with the VPS address.
  * TLS certificate validity, hostname coverage and days to expiry.
  * /api/ready and /api/haevn/health readiness payloads.
  * /internal/ is hidden (404) at the public edge.
  * Entry HTML and service worker use no-store; hashed assets are immutable.
  * Optional: Google sign-in start reaches Google without redirect_uri_mismatch.
    This creates one short-lived, unused OAuth state record on the server.

Exit status is 0 only when every selected check passes. No secrets are printed.
"""

import argparse
import base64
import binascii
from datetime import datetime, timezone
import json
import re
import socket
import ssl
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

USER_AGENT = "haevn-cutover-preflight/1"
MIN_CERT_DAYS = 14


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None


def fetch(url, timeout):
    """GET without following redirects. Returns (status, headers, body bytes)."""
    opener = build_opener(ProxyHandler({}), NoRedirect())
    request = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.headers, response.read(512 * 1024)
    except HTTPError as error:
        try:
            return error.code, error.headers, error.read(512 * 1024)
        finally:
            error.close()


class Report:
    def __init__(self):
        self.failures = 0

    def result(self, ok, label, detail=""):
        if not ok:
            self.failures += 1
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {label}" + (f" - {detail}" if detail else ""))

    def info(self, label, detail):
        print(f"[INFO] {label} - {detail}")


def resolve(hostname):
    try:
        return sorted({item[4][0] for item in socket.getaddrinfo(hostname, 443, proto=socket.IPPROTO_TCP)})
    except socket.gaierror:
        return []


def check_dns(report, hostnames, expected_host):
    expected = set(resolve(expected_host)) if expected_host else set()
    if expected_host and not expected:
        report.result(False, f"DNS {expected_host}", "expected VPS hostname does not resolve")
    for hostname in hostnames:
        addresses = resolve(hostname)
        if not addresses:
            report.result(False, f"DNS {hostname}", "no addresses")
        elif expected:
            report.result(set(addresses) <= expected, f"DNS {hostname}",
                          f"{', '.join(addresses)} (VPS: {', '.join(sorted(expected))})")
        else:
            report.info(f"DNS {hostname}", ", ".join(addresses))


def check_tls(report, hostnames, timeout):
    context = ssl.create_default_context()
    for hostname in hostnames:
        try:
            with socket.create_connection((hostname, 443), timeout=timeout) as raw:
                with context.wrap_socket(raw, server_hostname=hostname) as tls:
                    cert = tls.getpeercert()
        except (ssl.SSLError, ssl.CertificateError) as error:
            report.result(False, f"TLS {hostname}", f"verification failed: {error.__class__.__name__}")
            continue
        except OSError as error:
            report.result(False, f"TLS {hostname}", f"connection failed: {error.__class__.__name__}")
            continue
        expires = datetime.fromtimestamp(ssl.cert_time_to_seconds(cert["notAfter"]), timezone.utc)
        days = (expires - datetime.now(timezone.utc)).days
        issuer = dict(item[0] for item in cert.get("issuer", ())).get("organizationName", "unknown")
        report.result(days >= MIN_CERT_DAYS, f"TLS {hostname}", f"valid, {days} days left, issuer {issuer}")


def expect_json(report, label, url, timeout, required):
    try:
        status, _headers, body = fetch(url, timeout)
    except (URLError, OSError) as error:
        report.result(False, label, f"request failed: {error.__class__.__name__}")
        return
    if status != 200:
        report.result(False, label, f"HTTP {status}")
        return
    try:
        payload = json.loads(body)
    except ValueError:
        report.result(False, label, "response is not JSON")
        return
    wrong = [key for key, value in required.items() if payload.get(key) != value]
    report.result(not wrong, label, "ok" if not wrong else f"unexpected fields: {', '.join(wrong)}")


def check_service(report, origin, timeout):
    expect_json(report, "API readiness /api/ready", f"{origin}/api/ready", timeout, {"ok": True, "service": "haevn-api"})
    expect_json(report, "Media health /api/haevn/health", f"{origin}/api/haevn/health", timeout, {
        "status": "ok", "authenticationRequired": True, "storageBackend": "local",
        "localStorageConfigured": True, "ffmpegAvailable": True, "ytDlpAvailable": True,
    })
    try:
        status, _headers, _body = fetch(f"{origin}/internal/media/health", timeout)
        report.result(status == 404, "Internal routes hidden /internal/", f"HTTP {status}")
    except (URLError, OSError) as error:
        report.result(False, "Internal routes hidden /internal/", f"request failed: {error.__class__.__name__}")


def no_store(headers):
    value = (headers.get("Cache-Control") or "").lower()
    return "no-store" in value and "no-cache" in value


def check_web(report, origin, timeout):
    try:
        status, headers, body = fetch(f"{origin}/", timeout)
    except (URLError, OSError) as error:
        report.result(False, "Website entry HTML", f"request failed: {error.__class__.__name__}")
        return
    report.result(status == 200 and no_store(headers), "Website entry HTML",
                  f"HTTP {status}, Cache-Control: {headers.get('Cache-Control')}")
    assets = re.findall(rb'(?:\./|/)?(assets/[A-Za-z0-9._-]+\.js)', body)
    if assets:
        asset = assets[0].decode()
        report.info("Website release asset", asset)
        status, headers, _ = fetch(f"{origin}/{asset}", timeout)
        immutable = "immutable" in (headers.get("Cache-Control") or "")
        report.result(status == 200 and immutable, "Hashed asset caching",
                      f"HTTP {status}, Cache-Control: {headers.get('Cache-Control')}")
    else:
        report.result(False, "Website release asset", "no hashed script found in entry HTML")
    status, headers, _ = fetch(f"{origin}/sw.js", timeout)
    report.result(status == 200 and no_store(headers), "Service worker caching",
                  f"HTTP {status}, Cache-Control: {headers.get('Cache-Control')}")


def google_auth_error(location):
    """Google reports OAuth client errors by redirecting to /signin/oauth/error
    with a base64 protobuf `authError`; return its readable reason, if any."""
    parsed = urlparse(location)
    if parsed.hostname != "accounts.google.com" or "/signin/oauth/error" not in parsed.path:
        return None
    raw = parse_qs(parsed.query).get("authError", [""])[0]
    try:
        decoded = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8", "replace")
    except (ValueError, binascii.Error):
        decoded = ""
    match = re.search(r"[a-z_]{6,}", decoded)
    return match.group(0) if match else "oauth_error"


def check_google_oauth(report, origin, timeout):
    start = f"{origin}/api/auth/google/start?{urlencode({'origin': origin})}"
    try:
        status, headers, _ = fetch(start, timeout)
    except (URLError, OSError) as error:
        report.result(False, "Google sign-in start", f"request failed: {error.__class__.__name__}")
        return
    location = headers.get("Location") or ""
    if status != 303 or urlparse(location).hostname != "accounts.google.com":
        report.result(False, "Google sign-in start", f"HTTP {status}; Google sign-in may be unconfigured")
        return
    redirect_uri = parse_qs(urlparse(location).query).get("redirect_uri", [""])[0]
    expected = f"{origin}/api/auth/callback/google"
    report.result(redirect_uri == expected, "Google callback address", redirect_uri or "missing")
    status, headers, body = fetch(location, timeout)
    text = body.decode("utf-8", "replace")
    error = google_auth_error(headers.get("Location") or "")
    if not error and "redirect_uri_mismatch" in text:
        error = "redirect_uri_mismatch"
    if not error and ("invalid_client" in text or "deleted_client" in text):
        error = "invalid_client"
    if error == "redirect_uri_mismatch":
        detail = f"redirect_uri_mismatch: add {redirect_uri} to the OAuth client's authorized redirect URIs"
    elif error:
        detail = f"Google rejected the request: {error}"
    else:
        detail = "registered"
    report.result(not error and status < 500, "Google OAuth client accepts callback", detail)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--origin", required=True, help="HTTPS origin to verify, e.g. https://gotohaevn.com")
    parser.add_argument("--hostnames", nargs="*", help="Hostnames for DNS/TLS checks (default: origin host)")
    parser.add_argument("--expected-host", help="VPS hostname whose addresses the hostnames must match")
    parser.add_argument("--check-google-oauth", action="store_true", help="Verify Google accepts the callback")
    parser.add_argument("--timeout", type=float, default=45.0)
    args = parser.parse_args(argv)

    parsed = urlparse(args.origin)
    if parsed.scheme != "https" or not parsed.hostname or parsed.path not in ("", "/") or parsed.query:
        parser.error("--origin must be an HTTPS origin without a path")
    origin = f"https://{parsed.netloc}"
    hostnames = args.hostnames or [parsed.hostname]

    report = Report()
    print(f"HAEVN cutover preflight for {origin} at {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    check_dns(report, hostnames, args.expected_host)
    check_tls(report, hostnames, args.timeout)
    check_service(report, origin, args.timeout)
    check_web(report, origin, args.timeout)
    if args.check_google_oauth:
        check_google_oauth(report, origin, args.timeout)
    print("GO" if report.failures == 0 else f"NO-GO: {report.failures} check(s) failed")
    return 0 if report.failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
