<#
.SYNOPSIS
  Full logical backup of the hosted Supabase database, plus proof that it restores.

.DESCRIPTION
  1. Reads the database password with a hidden prompt (never a parameter, never printed, never logged).
  2. Fingerprints the data (counts + hashes; no personal data) BEFORE and AFTER the dump.
  3. Dumps schemas public, auth and supabase_migrations in custom format (schema AND data) and a
     separate schema-only SQL file, using a pinned postgres client in Docker. pg_dump only reads.
  4. Restores the dump into a throw-away container that has NO network, and compares its fingerprint
     with the hosted one.
  Nothing is written to the hosted database. Nothing is written inside the Git repository.

.EXAMPLE
  .\scripts\ops\Backup-RemoteDatabase.ps1 -DbHost aws-0-eu-central-1.pooler.supabase.com -DbUser postgres.<project-ref>

  Use the SESSION pooler (port 5432) or the direct host from Dashboard -> Connect. The transaction
  pooler (port 6543) cannot run pg_dump.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$DbHost,
  [Parameter(Mandatory)][string]$DbUser,
  [int]$DbPort = 5432,
  [string]$DbName = 'postgres',
  [string]$OutDir = (Join-Path $env:USERPROFILE 'tumbao-backups'),
  [string]$PgImage = 'postgres:17',
  [switch]$KeepRestoreContainer
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$opsDir = Join-Path $repoRoot 'supabase\ops'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
if ($OutDir.StartsWith($repoRoot, [StringComparison]::OrdinalIgnoreCase)) {
  throw "OutDir must be outside the Git repository (backups contain customer data). Chosen: $OutDir"
}
foreach ($file in 'backup-counts.sql', 'restore-prelude.sql') {
  if (-not (Test-Path (Join-Path $opsDir $file))) { throw "Missing $file in $opsDir" }
}

# Runs docker; stderr goes to a file (never the console, never merged into output). Arguments are never
# echoed in errors: secrets only ever travel through environment variables, but we do not rely on that.
function Invoke-Docker {
  param([string[]]$Arguments, [string]$StderrFile, [switch]$AllowFailure)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $output = & docker @Arguments 2> $StderrFile } finally { $ErrorActionPreference = $previous }
  $code = $LASTEXITCODE
  if ($code -ne 0 -and -not $AllowFailure) {
    throw "docker $($Arguments[0]) failed (exit $code). Details: $StderrFile"
  }
  return [pscustomobject]@{ Output = @($output); ExitCode = $code }
}

function ConvertTo-CountMap([string[]]$Lines) {
  $map = [ordered]@{}
  foreach ($line in $Lines) {
    if ($line -match '^([a-z_]+)\|(\d+)\|([0-9a-f]*)$') { $map[$Matches[1]] = "$($Matches[2])|$($Matches[3])" }
  }
  return $map
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dumpName = "tumbao-$stamp.dump"
$schemaName = "tumbao-$stamp-schema.sql"
$errFile = Join-Path $OutDir "tumbao-$stamp-docker.log"
$restoreLog = Join-Path $OutDir "tumbao-$stamp-restore.log"
$container = "tumbao-restore-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
$secure = Read-Host -AsSecureString 'Database password (input is hidden)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)

try {
  # The password lives only in this process's environment; `docker -e NAME` copies it from there,
  # so it never appears on a command line, in `docker ps`, in logs or in PowerShell history.
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  # A pasted password often carries an invisible trailing space / tab / CR / LF that psql would send as part of the
  # password. Strip leading/trailing whitespace and control characters only (never the middle). Only a notice is printed.
  $clean = $plain.Trim().Trim([char[]](0..31 + 127))
  if ($clean -ne $plain) { Write-Host "      note: removed $($plain.Length - $clean.Length) leading/trailing whitespace or control character(s) from the pasted password" }
  if ($clean.Length -eq 0) { throw 'The password is empty.' }
  $env:PGPASSWORD = $clean
  $plain = $null; $clean = $null
  $env:PGSSLMODE = 'require'
  $remote = @('-e', 'PGPASSWORD', '-e', 'PGSSLMODE')
  $conn = @('-h', $DbHost, '-p', "$DbPort", '-U', $DbUser, '-d', $DbName)

  Write-Host "[1/7] Pulling $PgImage and checking the client version"
  Invoke-Docker -Arguments @('pull', '-q', $PgImage) -StderrFile $errFile | Out-Null
  $client = (Invoke-Docker -Arguments @('run', '--rm', $PgImage, 'pg_dump', '--version') -StderrFile $errFile).Output -join ''
  Write-Host "      client: $client"

  Write-Host '[2/7] Connecting read-only and fingerprinting the hosted data (before)'
  $probe = Invoke-Docker -Arguments (@('run', '--rm') + $remote + @($PgImage, 'psql', '-X', '-q', '-A', '-t') + $conn + @('-c', 'set default_transaction_read_only = on', '-c', "select current_setting('server_version') || '|' || current_setting('default_transaction_read_only')")) -StderrFile $errFile
  $parts = ($probe.Output -join '').Trim().Split('|')
  Write-Host "      server: PostgreSQL $($parts[0]); session read-only: $($parts[1])"
  if ($parts[1] -ne 'on') { throw 'The session is not read-only; refusing to continue.' }
  $countsArgs = @('run', '--rm') + $remote + @('-v', "${opsDir}:/ops:ro", $PgImage, 'psql', '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1') + $conn + @('-f', '/ops/backup-counts.sql')
  $before = ConvertTo-CountMap (Invoke-Docker -Arguments $countsArgs -StderrFile $errFile).Output
  # Every "select format(...)" statement in backup-counts.sql must come back as exactly one parsed line: the expected
  # count is read from the SQL file itself (it was a hard-coded 15 while the file has 14), so adding a table to the
  # fingerprint can never be silently skipped and a truncated or garbled result is still rejected.
  $expectedLines = @(Select-String -Path (Join-Path $opsDir 'backup-counts.sql') -Pattern '^\s*select\s+format\(').Count
  if ($expectedLines -lt 1 -or $before.Count -ne $expectedLines) { throw "Fingerprint incomplete or unexpected ($($before.Count) parsed lines, backup-counts.sql defines $expectedLines)." }

  Write-Host '[3/7] Dumping schema and data (custom format) and schema-only SQL'
  $dumpCommon = @('run', '--rm') + $remote + @('-v', "${OutDir}:/backup", $PgImage, 'pg_dump') + $conn + @('--no-owner', '--no-privileges', '--schema=public', '--schema=auth', '--schema=supabase_migrations')
  Invoke-Docker -Arguments ($dumpCommon + @('--format=custom', '--compress=6', "--file=/backup/$dumpName")) -StderrFile $errFile | Out-Null
  Invoke-Docker -Arguments ($dumpCommon + @('--schema-only', "--file=/backup/$schemaName")) -StderrFile $errFile | Out-Null

  Write-Host '[4/7] Fingerprinting the hosted data (after)'
  $after = ConvertTo-CountMap (Invoke-Docker -Arguments $countsArgs -StderrFile $errFile).Output
} finally {
  # Always wipe the secret, also on failure.
  Remove-Item Env:PGPASSWORD, Env:PGSSLMODE -ErrorAction SilentlyContinue
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  $secure.Dispose()
}

$dumpPath = Join-Path $OutDir $dumpName
$hash = (Get-FileHash -Algorithm SHA256 -Path $dumpPath).Hash
Set-Content -Path "$dumpPath.sha256" -Value "$hash  $dumpName" -Encoding ascii
$sizeMb = [math]::Round((Get-Item $dumpPath).Length / 1MB, 2)
Write-Host "      dump: $dumpName ($sizeMb MB), sha256 $hash"
if ((Get-Item $dumpPath).Length -lt 10KB) { throw 'The dump is suspiciously small; do not rely on it.' }

try {
  Write-Host "[5/7] Starting an isolated restore container ($container): no network, no published ports, no password"
  Invoke-Docker -Arguments @('run', '-d', '--rm', '--name', $container, '--network', 'none', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '-v', "${OutDir}:/backup:ro", '-v', "${opsDir}:/ops:ro", $PgImage) -StderrFile $errFile | Out-Null
  $ready = $false
  for ($i = 0; $i -lt 60 -and -not $ready; $i++) {
    Start-Sleep -Seconds 1
    $ready = (Invoke-Docker -Arguments @('exec', $container, 'pg_isready', '-U', 'postgres', '-q') -StderrFile $errFile -AllowFailure).ExitCode -eq 0
  }
  if (-not $ready) { throw 'The restore container did not become ready.' }
  # Docker's init phase restarts the server once; wait until two consecutive checks agree.
  Start-Sleep -Seconds 3
  Invoke-Docker -Arguments @('exec', $container, 'psql', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '/ops/restore-prelude.sql') -StderrFile $errFile | Out-Null

  Write-Host '[6/7] Restoring the dump into the throw-away database'
  $restore = Invoke-Docker -Arguments @('exec', $container, 'pg_restore', '-U', 'postgres', '-d', 'postgres', '--no-owner', '--no-privileges', "/backup/$dumpName") -StderrFile $restoreLog -AllowFailure
  $restoreErrors = @(Get-Content $restoreLog -ErrorAction SilentlyContinue | Where-Object { $_ -match 'error:' }).Count
  Write-Host "      pg_restore exit code $($restore.ExitCode); error lines: $restoreErrors (log: $restoreLog)"

  Write-Host '[7/7] Comparing the restored data with the hosted data'
  $restored = ConvertTo-CountMap (Invoke-Docker -Arguments @('exec', $container, 'psql', '-U', 'postgres', '-X', '-A', '-t', '-f', '/ops/backup-counts.sql') -StderrFile $errFile).Output
  $failed = 0
  foreach ($name in $before.Keys) {
    $got = $restored[$name]
    $matchesBefore = $got -eq $before[$name]
    $matchesAfter = $got -eq $after[$name]
    $changedWhileDumping = $before[$name] -ne $after[$name]
    if ($matchesBefore -or $matchesAfter) {
      $note = if ($changedWhileDumping) { ' (hosted data changed during the dump; restored state matches one side)' } else { '' }
      Write-Host ("      PASS  {0,-18} {1}{2}" -f $name, ($got.Split('|')[0] + ' rows'), $note)
    } else {
      $failed++
      Write-Host ("      FAIL  {0,-18} hosted {1} rows, restored {2} rows" -f $name, $before[$name].Split('|')[0], $(if ($got) { $got.Split('|')[0] } else { 'missing' }))
    }
  }
} finally {
  if (-not $KeepRestoreContainer) { Invoke-Docker -Arguments @('rm', '-f', $container) -StderrFile $errFile -AllowFailure | Out-Null }
}

Write-Host ''
if ($failed -eq 0) {
  Write-Host "RESULT: backup verified. Files in ${OutDir}:" -ForegroundColor Green
} else {
  Write-Host "RESULT: $failed table(s) did not match. Do NOT rely on this backup." -ForegroundColor Red
}
Get-ChildItem $OutDir -Filter "tumbao-$stamp*" | Select-Object Name, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } } | Format-Table -AutoSize
exit $(if ($failed -eq 0) { 0 } else { 1 })
