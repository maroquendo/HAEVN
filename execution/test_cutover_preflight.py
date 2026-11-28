import base64
import unittest
from unittest import mock
from urllib.parse import urlencode

import cutover_preflight as preflight


class Headers(dict):
    def get(self, key, default=None):
        for name, value in self.items():
            if name.lower() == key.lower():
                return value
        return default


def google_location(redirect_uri):
    return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode({
        "client_id": "client", "redirect_uri": redirect_uri, "response_type": "code",
    })


class CutoverPreflightTests(unittest.TestCase):
    def test_no_store_requires_both_directives(self):
        self.assertTrue(preflight.no_store(Headers({"Cache-Control": "no-cache, no-store, must-revalidate"})))
        self.assertFalse(preflight.no_store(Headers({"Cache-Control": "public, max-age=60"})))
        self.assertFalse(preflight.no_store(Headers()))

    def test_origin_must_be_bare_https(self):
        for origin in ("http://gotohaevn.com", "https://gotohaevn.com/app", "https://gotohaevn.com/?x=1"):
            with self.assertRaises(SystemExit), mock.patch("sys.stderr"):
                preflight.main(["--origin", origin])

    def run_google_check(self, google_status, google_body, redirect_uri="https://gotohaevn.com/api/auth/callback/google", google_headers=None):
        responses = [
            (303, Headers({"Location": google_location(redirect_uri)}), b""),
            (google_status, Headers(google_headers or {}), google_body),
        ]
        report = preflight.Report()
        with mock.patch.object(preflight, "fetch", side_effect=responses), mock.patch("builtins.print"):
            preflight.check_google_oauth(report, "https://gotohaevn.com", 5)
        return report.failures

    def test_google_check_detects_encoded_error_redirect(self):
        # Shape observed from Google on 2026-11-28: a 302 to /signin/oauth/error
        # whose authError is a base64 protobuf naming the reason.
        auth_error = base64.urlsafe_b64encode(b"\n\x15redirect_uri_mismatch\x12\x10register the URI").decode().rstrip("=")
        location = f"https://accounts.google.com/signin/oauth/error?authError={auth_error}&client_id=x"
        self.assertEqual(preflight.google_auth_error(location), "redirect_uri_mismatch")
        self.assertEqual(self.run_google_check(302, b"", google_headers={"Location": location}), 1)
        self.assertIsNone(preflight.google_auth_error("https://accounts.google.com/v3/signin/identifier?x=1"))

    def test_google_check_passes_when_callback_registered(self):
        self.assertEqual(self.run_google_check(200, b"<html>Sign in</html>"), 0)

    def test_google_check_detects_redirect_uri_mismatch(self):
        self.assertEqual(self.run_google_check(400, b"Error 400: redirect_uri_mismatch"), 1)

    def test_google_check_detects_wrong_callback_origin(self):
        self.assertEqual(self.run_google_check(200, b"ok", "https://preview.example.com/api/auth/callback/google"), 1)

    def test_google_check_fails_when_sign_in_unconfigured(self):
        report = preflight.Report()
        with mock.patch.object(preflight, "fetch", return_value=(503, Headers(), b"{}")), mock.patch("builtins.print"):
            preflight.check_google_oauth(report, "https://gotohaevn.com", 5)
        self.assertEqual(report.failures, 1)


if __name__ == "__main__":
    unittest.main()
