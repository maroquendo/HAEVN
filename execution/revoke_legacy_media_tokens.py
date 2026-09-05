#!/usr/bin/env python3
"""Remove legacy permanent Firebase download tokens from HAEVN media objects.

Runs as a dry-run unless --apply is supplied. Object data is never deleted.
"""

from __future__ import annotations

import argparse
import re

from google.cloud import storage


MEDIA_OBJECT = re.compile(
    r"^families/[A-Za-z0-9_-]{1,128}/media/[A-Za-z0-9_-]{1,160}\.mp4$"
)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bucket", required=True, help="Firebase/Google Cloud Storage bucket")
    parser.add_argument("--apply", action="store_true", help="Actually revoke tokens")
    args = parser.parse_args()

    client = storage.Client()
    bucket = client.bucket(args.bucket)
    scanned = 0
    matched = 0
    changed = 0

    for blob in client.list_blobs(bucket, prefix="families/"):
        scanned += 1
        if not MEDIA_OBJECT.fullmatch(blob.name):
            continue
        matched += 1
        blob.reload()
        metadata = dict(blob.metadata or {})
        if metadata.pop("firebaseStorageDownloadTokens", None) is None:
            continue
        changed += 1
        if args.apply:
            blob.metadata = metadata or None
            blob.patch(timeout=60)

    mode = "applied" if args.apply else "dry-run"
    print(f"mode={mode} scanned={scanned} media_objects={matched} tokens_to_revoke={changed}")
    if not args.apply and changed:
        print("Run again with --apply after confirming the bucket and counts.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
