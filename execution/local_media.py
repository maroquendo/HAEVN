"""Immutable local media shared by the media worker and family API.

Only the worker publishes files. The API may delete immutable files, checking the
sidecar's generation first. This prevents old cleanup work deleting newer media.
"""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import stat
import uuid


class LocalMediaError(Exception):
    pass


class LocalMediaFull(LocalMediaError):
    pass


class LocalMediaBusy(LocalMediaError):
    pass


def safe_path(root: Path, family: str, filename: str) -> Path:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", family):
        raise LocalMediaError("Invalid family")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,160}\.mp4", filename):
        raise LocalMediaError("Invalid filename")
    path = root / family / filename
    # Reject links before resolving; resolving first could hide a linked family.
    for component in (*reversed(root.absolute().parents), root, root / family, path, Path(str(path) + ".json")):
        if component.is_symlink() or getattr(component, "is_junction", lambda: False)():
            raise LocalMediaError("Linked media paths are forbidden")
    if root.resolve() not in path.resolve().parents:
        raise LocalMediaError("Media path escapes root")
    return path


def read_media(root: Path, family: str, filename: str, content_generation=None):
    path = safe_path(root, family, filename)
    try:
        sidecar = Path(str(path) + ".json")
        sidecar_stat = sidecar.stat()
        if not stat.S_ISREG(sidecar_stat.st_mode) or sidecar_stat.st_size > 4096:
            raise LocalMediaError("Invalid media metadata")
        descriptor = os.open(sidecar, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(descriptor, "r", encoding="utf-8") as sidecar_file:
            opened_stat = os.fstat(sidecar_file.fileno())
            if not stat.S_ISREG(opened_stat.st_mode) or opened_stat.st_size > 4096:
                raise LocalMediaError("Invalid media metadata")
            metadata = json.loads(sidecar_file.read(4097))
        if not isinstance(metadata, dict):
            raise LocalMediaError("Invalid media metadata")
        generation = metadata.get("contentGeneration")
        if type(generation) is not int or generation < 0:
            raise LocalMediaError("Invalid content generation")
        if not re.fullmatch(r"[a-f0-9]{32}", str(metadata.get("generation", ""))):
            raise LocalMediaError("Invalid object generation")
        if type(metadata.get("size")) is not int or metadata["size"] <= 0:
            raise LocalMediaError("Invalid media size")
        file_stat = path.stat()
        if not stat.S_ISREG(file_stat.st_mode) or file_stat.st_size != metadata["size"]:
            raise LocalMediaError("Incomplete media")
        if content_generation is not None and generation != content_generation:
            return None
        return path, metadata
    except FileNotFoundError:
        return None
    except (ValueError, TypeError) as error:
        raise LocalMediaError("Invalid media metadata") from error


def tree_bytes(root: Path) -> int:
    total = 0
    if not root.exists():
        return total
    for directory, directories, files in os.walk(root, followlinks=False):
        for name in directories + files:
            path = Path(directory) / name
            if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
                raise LocalMediaError("Linked media paths are forbidden")
        for name in files:
            try:
                total += (Path(directory) / name).stat().st_size
            except FileNotFoundError:  # The family API may concurrently remove media.
                pass
    return total


@contextmanager
def reserve_job(root: Path, family: str, max_file_bytes: int,
                total_limit: int, family_limit: int, free_floor: int):
    """Atomically reserve capacity across worker processes, retaining the lock.

    The only disk writer holds this OS lock from capacity check through publish.
    Readers and API deletions cannot increase usage. Up to four file caps cover
    download streams, muxing and transcoding, with metadata and free-space margins.
    """
    safe_path(root, family, "reservation.mp4")
    root.mkdir(parents=True, exist_ok=True)
    lock_path = root / ".writer.lock"
    if lock_path.is_symlink():
        raise LocalMediaError("Invalid media lock")
    descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    locked = False
    try:
        if os.name == "nt":
            import msvcrt
            if os.fstat(descriptor).st_size == 0:
                os.write(descriptor, b"0")
            os.lseek(descriptor, 0, os.SEEK_SET)
            try:
                msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            except OSError as error:
                raise LocalMediaBusy("Another media job is running") from error
        else:
            import fcntl
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise LocalMediaBusy("Another media job is running") from error
        locked = True
        reservation = 4 * max_file_bytes + 1024 * 1024
        if tree_bytes(root / family) + max_file_bytes + 4096 > family_limit:
            raise LocalMediaFull("This family has reached its media storage limit")
        if tree_bytes(root) + reservation > total_limit:
            raise LocalMediaFull("The server has reached its media storage limit")
        if shutil.disk_usage(root).free < reservation + free_floor:
            raise LocalMediaFull("The server needs more free disk space")
        temporary_root = root / ".tmp"
        if temporary_root.is_symlink() or getattr(temporary_root, "is_junction", lambda: False)():
            raise LocalMediaError("Invalid media temporary directory")
        temporary_root.mkdir(exist_ok=True)
        yield reservation
    finally:
        if locked:
            if os.name == "nt":
                import msvcrt
                os.lseek(descriptor, 0, os.SEEK_SET)
                msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def publish(root: Path, family: str, filename: str, staged: Path,
            content_generation: int, max_file_bytes: int) -> dict:
    path = safe_path(root, family, filename)
    path.parent.mkdir(exist_ok=True)
    sidecar = Path(str(path) + ".json")
    size = staged.stat().st_size
    if not 10240 <= size < max_file_bytes:
        raise LocalMediaError("Invalid media output size")
    metadata = {"contentGeneration": content_generation,
                "generation": uuid.uuid4().hex, "size": size}
    # Exclusive creation + hard link are no-replace operations. Files are already
    # on the same volume. A sidecar without its media is intentionally invisible.
    created_sidecar = False
    created_media = False
    try:
        with sidecar.open("x", encoding="utf-8") as output:
            created_sidecar = True
            json.dump(metadata, output, separators=(",", ":"))
            output.flush()
            os.fsync(output.fileno())
        with staged.open("r+b") as output:
            os.fsync(output.fileno())
        os.link(staged, path)
        created_media = True
        staged.unlink()
        if os.name != "nt":
            descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        return metadata
    except BaseException:
        if created_media:
            path.unlink(missing_ok=True)
        if created_sidecar:
            sidecar.unlink(missing_ok=True)
        raise


def delete_generation(root: Path, family: str, filename: str, generation: str):
    record = read_media(root, family, filename)
    if record is None or record[1]["generation"] != generation:
        return
    record[0].unlink(missing_ok=True)
    Path(str(record[0]) + ".json").unlink(missing_ok=True)
