# Backup and restore proof (gate G1)

Status: **prepared, not executed.** The script has been syntax-checked only; Docker is not
available on the development machine, so the first real run happens on the operator's machine.
Run it, read the result, and report PASS/FAIL before any G2 step.

The hosted project is production-critical. The backup is **read-only** towards it
(`pg_dump` plus `SELECT` fingerprints, session forced to `default_transaction_read_only = on`).

## 1. What you need

- Docker Desktop running (Linux containers).
- The database password (Dashboard -> Project Settings -> Database). **Do not reset it** to get
  one: a reset is a remote change that needs approval. Use the existing one from your password manager.
- Connection details: Dashboard -> Connect -> *Session pooler* (works over IPv4):
  host `aws-0-<region>.pooler.supabase.com`, port `5432`, user `postgres.<project-ref>`.
  The direct host `db.<project-ref>.supabase.co` (user `postgres`) is IPv6-only on many networks.
  Do not use the transaction pooler (port 6543) for `pg_dump`.

## 2. Run

```powershell
cd <repo>
powershell -ExecutionPolicy Bypass -File .\scripts\ops\Backup-RemoteDatabase.ps1 `
  -DbHost "aws-0-<region>.pooler.supabase.com" `
  -DbUser "postgres.<project-ref>"
```

The password is requested with a hidden prompt. Defaults: port 5432, database `postgres`, output
`%USERPROFILE%\tumbao-backups\<timestamp>\` (the script refuses an output folder inside the repo),
image `postgres:17`. Add `-KeepRestoreContainer` to keep the restored throw-away database for manual inspection.

What it does:

1. Pulls `postgres:17`, probes the server (version, read-only session).
2. Fingerprints the source (`supabase/ops/backup-counts.sql`: row counts and md5 hashes, no PII).
3. `pg_dump` (custom format) of schemas `public`, `auth`, `supabase_migrations`, plus a separate schema-only SQL file.
4. Fingerprints the source again (detects writes during the dump) and writes a SHA-256 of the dump.
5. Starts an **isolated** container (`--network none`, no published ports), applies
   `supabase/ops/restore-prelude.sql` (roles + `extensions` schema + pgcrypto), runs `pg_restore`.
6. Fingerprints the restored database and compares it with the source.

Exit code 0 and the green line `RESULT: backup verified.` (every table `PASS`) mean the backup restores and matches. Anything else (`FAIL` rows, red `RESULT:` line, non-zero exit) is a failure; do not continue to G2.
If counts differ only because a customer ordered during the dump, the script says so; re-run in a quiet moment.

## 3. Credential safety

- Password only via the hidden prompt -> `$env:PGPASSWORD` for the script's lifetime, handed to Docker
  as `-e PGPASSWORD` (never on a command line), cleared in `finally`.
- Never paste connection URIs containing the password, never `echo $env:PGPASSWORD`, never start `Start-Transcript` around the run.
- The log files in the output folder contain docker stderr only (no passwords); still, keep them out of Git and chat.
- The dump **contains customer data and ticket credentials**. Store it outside the repo (`.gitignore` also excludes `backups/` and `*.dump`),
  encrypt the folder (BitLocker, or `cipher /e /s:"%USERPROFILE%\tumbao-backups"`), and delete old copies deliberately.

## 4. Manual equivalent (if the script cannot be used)

```powershell
$sec = Read-Host "DB password" -AsSecureString
$env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
$env:PGSSLMODE = "require"
$out = "$env:USERPROFILE\tumbao-backups\manual"; New-Item -ItemType Directory -Force $out | Out-Null
docker run --rm -e PGPASSWORD -e PGSSLMODE -v "${out}:/out" postgres:17 `
  pg_dump -h <host> -p 5432 -U <user> -d postgres --no-owner --no-privileges `
  --schema=public --schema=auth --schema=supabase_migrations -Fc -f /out/tumbao.dump
Remove-Item Env:PGPASSWORD, Env:PGSSLMODE
```

Restore proof by hand: start `postgres:17` with `--network none`, run `restore-prelude.sql`, then `pg_restore --no-owner --no-privileges -d postgres /out/tumbao.dump`, then run `backup-counts.sql` on both sides and compare.

## 5. What the dump does NOT cover

Record these separately before G2/G5:

- `cron` schema: job `expire-stale-ticket-orders` (every 30 s, `select public.expire_stale_orders()`).
- Auth configuration (SMTP, redirect URLs, password policy), Edge Function secrets, Vault, Storage, extension settings.
- Edge Function source as deployed (see PRODUCTION_CHECKLIST: deployed-version uncertainty).

Also check Dashboard -> Database -> Backups for the plan's own daily backups / PITR; that is an additional safety net, not a replacement for a restore-tested dump.
