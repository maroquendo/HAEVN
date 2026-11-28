# Agent Instructions — HAEVN

> Load this file in any AI environment (Codex, Antigravity, Claude). If you add
> CLAUDE.md or GEMINI.md, mirror this content.

## Project context

HAEVN is a private family video-sharing app: parents on an Android phone curate
videos; children watch clean, privately transcoded MP4s in iPad Safari using a
parent-created name and PIN. Read [README.md](README.md) first.

- **Current runtime:** Hostinger VPS. PostgreSQL + Better Auth inside the Node
  API (`functions/`), Python media service (`execution/server.py`), static
  website behind host Nginx. Runbook:
  [docs/hostinger-local-migration.md](docs/hostinger-local-migration.md).
- **Legacy runtime (rollback only):** Firebase Hosting/Auth/Firestore project
  `gen-lang-client-0636949609`. Never delete it or its data without explicit
  approval.
- **Production domain:** `gotohaevn.com`. Preview:
  `https://haevn-preview.srv1306301.hstgr.cloud`.

## Safety rules

1. **Production is consequential.** Do not change DNS, Nginx, live containers,
   databases, OAuth clients or secrets without explicit user approval for that
   specific step. Read-only checks (`execution/cutover_preflight.py`, health
   endpoints) are fine.
2. **Never let two databases accept real family writes.** Cutover requires a
   write freeze, fresh export/import and verification (runbook step 7).
3. **Secrets:** never print, commit, or put credentials in `VITE_*` variables
   (the Vite config enforces this). Server secrets live in
   `/opt/haevn/shared/local-secrets/runtime.env`. Preserve `CHILD_LOGIN_PEPPER`
   and `MEDIA_SIGNING_SECRET` across releases; changing them breaks PINs and links.
4. **Children's data:** keep child-readable records free of adult notes and
   provider content; Strict Privacy must not fall back to provider players.
5. **Releases are immutable:** new release directory and image tag each time;
   never overwrite a used tag; never `docker compose down -v`.

## Verification before claiming done

```powershell
npm test; npx tsc --noEmit
npm --prefix functions test; npm --prefix functions run build
python -B -m unittest discover -s execution -p "test_*.py"
npm run build; npm run test:browser
```

A green CI run or a Git push does not publish the website. Confirm live state
with `python execution/cutover_preflight.py --origin <https origin>`.

## Working layout (directives → orchestration → execution)

- `directives/` — Markdown SOPs (goal, inputs, tools, outputs, edge cases).
  Improve them with what you learn, but do not create or overwrite a directive
  without asking.
- You — route work: read the directive, run the right scripts, handle errors,
  ask when a step is consequential.
- `execution/` — deterministic, tested Python tools (media service, backups,
  smoke tests, cutover preflight). Check for an existing tool before writing one.

When something breaks: read the error, fix the tool, add or update its test,
re-run verification, and record the lesson in the relevant directive or doc.
Ask before running anything that spends paid credits or touches production.

`.tmp/` holds disposable intermediates and is never committed.
