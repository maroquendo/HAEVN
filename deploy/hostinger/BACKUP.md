# Hostinger local backup and restore

`execution/backup_local.py` backs up the `haevn` PostgreSQL database and
`shared/local-media`, `shared/local-state`, and `shared/local-secrets` to
`/opt/haevn/backups/local/<UTC timestamp>/`. The directory is root-only, files are
private, and a SHA-256 manifest identifies the data and container images. It keeps
the newest 14 completed backups; failed `.partial` directories require inspection.
The archive includes credentials. Do not commit, publish, or put it in a public
web directory. Keep an additional encrypted or access-controlled off-server copy.

The script gracefully stops **only** `haevn-local-media-1` and
`haevn-local-api-1` while collecting the database and files. It restarts previously
running containers in `finally`, including on ordinary termination. The site is
temporarily unavailable while copying; duration grows with the media library.
The old HAEVN containers and other applications are untouched. A host crash or
forced kill can require a manual application restart.

## Installation

Copy the reviewed script to `/opt/haevn/bin/backup-local.py` with root ownership and
mode `0700`. Copy the service/timer from this directory to
`/etc/systemd/system/` with mode `0644`, then run:

```sh
systemctl daemon-reload
systemctl start haevn-backup.service
systemctl status haevn-backup.service --no-pager
systemctl enable --now haevn-backup.timer
systemctl list-timers haevn-backup.timer
```

The scheduled time is 08:15 UTC daily (03:15 Chicago during daylight time, 02:15
in winter), with up to five minutes of jitter. Confirm backup success and perform
a restore rehearsal before treating the timer as protection. Same-server backups
do not protect against server loss; copy successful backups off server regularly.

## Restore rehearsal (leave production running)

1. Select one completed backup and recompute both file SHA-256 values against
   `manifest.json`. List the archive and reject absolute paths, `..` path parts,
   links, or any member outside `shared/local-media`, `shared/local-state`, and
   `shared/local-secrets`.
2. Create a **new, uniquely named** database in `haevn-postgres-local` using
   `createdb`. Stream `database.dump` into `docker exec -i haevn-postgres-local
   pg_restore --exit-on-error --no-owner --no-acl --username=haevn
   --dbname=<new rehearsal database>`. Do not pass `--clean` or target `haevn`.
3. Query document and account counts and compare representative records with the
   source. For application validation, launch an isolated API with the restored
   database and separate ports; do not point it at production media/state.
4. Extract the verified file archive into a **new private staging directory**,
   preserving numeric owners and permissions. Compare file counts/sizes and
   confirm media reads there. Delete only the verified rehearsal database and
   staging directory after recording the result.

## Production recovery

Stop the HAEVN API/media containers and preserve the failed database and shared
directories for rollback. Restore into a fresh database and fresh staging
directories as above. Adjust the private runtime `DATABASE_URL` to the restored
database, then exchange only the three verified shared directories while the app
is stopped. Preserve the archived numeric owner (`10001`) on media/state and the
private permissions on secrets; do not copy secret values into a terminal log.
Use the matching release/container image tags from the manifest and start the API
and media with `compose.local.yml`. Validate readiness, parent and child sign-in,
saved data, private playback, and logout before admitting traffic.

`compose.postgres.yml` reproduces the database container with its external
`haevn_postgres_local` volume. If adopting the current manually created container,
stop and rename it first, then start Compose against the existing volume. Do not
run two PostgreSQL processes against the volume and never use `down --volumes`.
For a new server, create the external network/volume first and restore the private
PostgreSQL environment file before starting the database.
