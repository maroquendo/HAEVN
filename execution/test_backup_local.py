"""Backup failure/recovery checks use temporary files and fake Docker commands."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location('haevn_backup_under_test', Path(__file__).with_name('backup_local.py'))
backup = importlib.util.module_from_spec(spec)
if sys.platform == 'win32':
    # Production is Linux. Do not leak this Windows lock shim into other tests.
    with mock.patch.dict(sys.modules, {'fcntl': types.SimpleNamespace(LOCK_EX=1, LOCK_NB=4, flock=lambda *_: None)}):
        spec.loader.exec_module(backup)
else:
    spec.loader.exec_module(backup)


class BackupRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        (self.base / 'backups').mkdir()
        self.sources = [self.base / 'shared' / name for name in ('local-media', 'local-state', 'local-secrets')]
        for source in self.sources:
            source.mkdir(parents=True)
            (source / 'fixture').write_text('synthetic fixture', encoding='utf-8')
        self.calls = []
        self.fail_stop = False
        self.fail_dump = False
        for patcher in (
            mock.patch.object(backup, 'BASE', self.base),
            mock.patch.object(backup, 'BACKUPS', self.base / 'backups/local'),
            mock.patch.object(backup, 'SOURCES', self.sources),
            mock.patch.object(backup, 'run', side_effect=self.fake_run),
            mock.patch.object(backup.os, 'geteuid', return_value=0, create=True),
            mock.patch.object(backup.os, 'O_NOFOLLOW', getattr(os, 'O_NOFOLLOW', 0), create=True),
            mock.patch.object(backup.os, 'umask'),
            mock.patch.object(backup.signal, 'signal'),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def fake_run(self, args, *, stdout=subprocess.PIPE, timeout=120):
        self.calls.append(args)
        if args[1] == 'inspect':
            item = {'Config': {'Image': 'test:fixture'}, 'Image': 'sha256:fixture',
                    'State': {'Running': True, 'Paused': False}}
            return types.SimpleNamespace(stdout=json.dumps([item]).encode())
        if args[1] == 'stop' and self.fail_stop and args[-1] == 'haevn-local-api-1':
            raise subprocess.TimeoutExpired(args, timeout)
        if args[1] == 'exec':
            if self.fail_dump:
                raise subprocess.CalledProcessError(1, args)
            stdout.write(b'PGDMP synthetic fixture')
        return types.SimpleNamespace(stdout=b'')

    def test_complete_backup_has_verified_hashes_and_resumes_apps(self):
        backup.backup()
        completed = [p for p in backup.BACKUPS.iterdir() if backup.BACKUP_NAME.fullmatch(p.name)]
        self.assertEqual(len(completed), 1)
        manifest = json.loads((completed[0] / 'manifest.json').read_text())
        for name, metadata in manifest['files'].items():
            self.assertEqual(backup.digest(completed[0] / name), metadata['sha256'])
        self.assertEqual([call[-1] for call in self.calls if call[1] == 'start'],
                         ['haevn-local-api-1', 'haevn-local-media-1'])

    def test_failed_dump_resumes_apps_and_does_not_mark_complete(self):
        self.fail_dump = True
        with self.assertRaises(subprocess.CalledProcessError):
            backup.backup()
        self.assertEqual(len([c for c in self.calls if c[1] == 'start']), 2)
        self.assertEqual(len(list(backup.BACKUPS.glob('*.partial'))), 1)
        self.assertFalse(any(backup.BACKUP_NAME.fullmatch(p.name) for p in backup.BACKUPS.iterdir()))

    def test_interrupted_stop_still_attempts_both_restarts(self):
        self.fail_stop = True
        with self.assertRaises(subprocess.TimeoutExpired):
            backup.backup()
        self.assertEqual([call[-1] for call in self.calls if call[1] == 'start'],
                         ['haevn-local-api-1', 'haevn-local-media-1'])

    def test_retention_only_removes_completed_strictly_named_backups(self):
        backup.BACKUPS.mkdir()
        for number in range(15):
            item = backup.BACKUPS / ('20200101T%06dZ' % number)
            item.mkdir()
            (item / 'manifest.json').write_text('{}')
        untouched = backup.BACKUPS / 'manual-important-backup'
        untouched.mkdir()
        partial = backup.BACKUPS / '20200101T000000Z.partial'
        partial.mkdir()
        backup.backup()
        self.assertTrue(untouched.exists())
        self.assertTrue(partial.exists())
        self.assertEqual(sum(bool(backup.BACKUP_NAME.fullmatch(p.name)) for p in backup.BACKUPS.iterdir()), 14)


if __name__ == '__main__':
    unittest.main()
