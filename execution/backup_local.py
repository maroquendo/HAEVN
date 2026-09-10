#!/usr/bin/env python3
"""Root-only Hostinger backup of local HAEVN. See deploy/hostinger/BACKUP.md.

Uses fixed, validated paths and never prints environment variables or file data.
Only the new HAEVN application containers are stopped; PostgreSQL stays running.
"""

import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tarfile


BASE = Path('/opt/haevn')
BACKUPS = BASE / 'backups/local'
SOURCES = [BASE / 'shared' / name for name in ('local-media', 'local-state', 'local-secrets')]
APPLICATIONS = ('haevn-local-media-1', 'haevn-local-api-1')
DATABASE = 'haevn-postgres-local'
KEEP = 14
BACKUP_NAME = re.compile(r'^\d{8}T\d{6}Z$')


def checked_directory(path):
    if not path.is_dir() or path.is_symlink() or path.resolve() != path:
        raise RuntimeError('Backup path is missing or contains a symbolic link')
    if path != BASE and BASE not in path.parents:
        raise RuntimeError('Backup path is outside HAEVN')
    return path


def run(args, *, stdout=subprocess.PIPE, timeout=120):
    # Do not emit subprocess stderr: it can contain private paths or connection data.
    return subprocess.run(args, check=True, stdout=stdout, stderr=subprocess.PIPE, timeout=timeout)


def inspect(name):
    data = json.loads(run(['docker', 'inspect', name]).stdout)[0]
    return {'name': name, 'image': data['Config']['Image'], 'imageId': data['Image'],
            'running': data['State']['Running'], 'paused': data['State']['Paused']}


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def archive_filter(member):
    # HAEVN stores regular media/state files. Never archive links to outside data.
    if not (member.isfile() or member.isdir()):
        raise RuntimeError('Unexpected special file in backup source')
    return member


def interrupted(_signum, _frame):
    raise InterruptedError('Backup interrupted')


def backup():
    if os.geteuid() != 0:
        raise RuntimeError('Run as root')
    os.umask(0o077)
    checked_directory(BASE)
    checked_directory(BASE / 'backups')
    if not BACKUPS.exists():
        BACKUPS.mkdir(mode=0o700)
    checked_directory(BACKUPS)
    BACKUPS.chmod(0o700)
    for source in SOURCES:
        checked_directory(source)
    lock_fd = os.open(BACKUPS / '.backup.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        now = dt.datetime.now(dt.timezone.utc)
        name = now.strftime('%Y%m%dT%H%M%SZ')
        destination = BACKUPS / (name + '.partial')
        destination.mkdir(mode=0o700)  # Refuse to overwrite an existing backup.
        containers = [inspect(name) for name in (*APPLICATIONS, DATABASE)]
        if not containers[-1]['running'] or any(item['paused'] for item in containers):
            raise RuntimeError('Database is unavailable or a container is paused')
        stopped = []
        restart_failed = False
        try:
            for item in containers[:-1]:
                if item['running']:
                    # Register first so an interrupted stop still gets a restart attempt.
                    stopped.append(item['name'])
                    run(['docker', 'stop', '--time', '60', item['name']], timeout=90)
            with (destination / 'database.dump').open('xb') as target:
                run(['docker', 'exec', DATABASE, 'sh', '-c',
                     'exec pg_dump --format=custom --no-owner --no-acl '
                     '--username="$POSTGRES_USER" --dbname="$POSTGRES_DB"'],
                    stdout=target, timeout=1800)
                target.flush()
                os.fsync(target.fileno())
            with tarfile.open(destination / 'files.tar.gz', 'x:gz') as archive:
                for source in SOURCES:
                    archive.add(source, arcname=str(source.relative_to(BASE)), filter=archive_filter)
        finally:
            # A second TERM must not bypass recovery; systemd grants time for this.
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            for container in reversed(stopped):
                try:
                    run(['docker', 'start', container], timeout=90)
                except Exception:
                    restart_failed = True
                    print('ERROR: HAEVN application restart failed: ' + container, file=sys.stderr)
        if restart_failed:
            raise RuntimeError('Application restart requires operator attention')
        manifest = {
            'format': 'haevn-local-backup-v1', 'createdAt': now.isoformat(),
            'containers': containers,
            'files': {name: {'bytes': (destination / name).stat().st_size,
                             'sha256': digest(destination / name)}
                      for name in ('database.dump', 'files.tar.gz')},
        }
        with (destination / 'manifest.json').open('x') as output:
            json.dump(manifest, output, indent=2)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
        complete = BACKUPS / name
        if complete.exists():
            raise RuntimeError('Completed backup name already exists')
        destination.rename(complete)
        # Keep failed .partial directories for investigation. Delete only completed,
        # strictly named backups in the fixed private directory, never other backups.
        completed = sorted(path for path in BACKUPS.iterdir()
                           if BACKUP_NAME.fullmatch(path.name) and path.is_dir()
                           and not path.is_symlink() and (path / 'manifest.json').is_file())
        for old in completed[:-KEEP]:
            checked_directory(old)
            if old.parent != BACKUPS or not BACKUP_NAME.fullmatch(old.name):
                raise RuntimeError('Unsafe retention target')
            shutil.rmtree(old)
        print('HAEVN backup completed: ' + str(complete))


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        backup()
    except Exception as error:
        print('HAEVN backup failed (' + type(error).__name__ + '); inspect private partial backup and container health.', file=sys.stderr)
        sys.exit(1)
