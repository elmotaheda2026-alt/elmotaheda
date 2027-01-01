export interface Win7MirrorScriptOptions {
  serverUrl: string;
  deviceId: string;
  deviceName: string;
  mirrorToken: string;
  destinationPath: string;
  retentionDays: number;
}

export function generateSafeDeviceId(): string {
  const c = typeof window !== 'undefined' ? window.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID();
    } catch {
      // Fallback for non-secure HTTP contexts
    }
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeServerUrl(raw: string): string | null {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function isSafeWinBackupPath(dirPath: string): boolean {
  const raw = String(dirPath || '').trim();
  if (!/^[a-zA-Z]:\\.+/.test(raw)) return false;
  if (/["'<>|?*&^%!;]/.test(raw)) return false;
  const normalized = raw.replace(/[\\/]+$/, '');
  if (/^[a-zA-Z]:$/.test(normalized)) return false;
  const lower = normalized.toLowerCase();
  const blocked = [
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    'c:\\programdata\\microsoft',
  ];
  if (blocked.some((p) => lower === p || lower.startsWith(`${p}\\`))) {
    return false;
  }
  return true;
}

function psSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function asciiToBase64(text: string): string {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i) & 0x7f;
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function wrapBase64Lines(b64: string, width = 76): string[] {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines;
}

/**
 * Generates a pure-ASCII PowerShell 2.0+ compatible mirror pull script
 * designed to run cleanly on Windows 7 SP1 through Windows 11 with zero external dependencies.
 */
export function buildWin7MirrorPowerShellScript(opts: Win7MirrorScriptOptions): string {
  const serverUrl = normalizeServerUrl(opts.serverUrl);
  if (!serverUrl) {
    throw new Error('عنوان السيرفر غير صالح.');
  }
  const destPath = String(opts.destinationPath || '').trim().replace(/[\\/]+$/, '');
  if (!isSafeWinBackupPath(destPath)) {
    throw new Error('مسار مجلد الحفظ غير صالح أو غير مسموح به.');
  }
  const retention = Math.max(1, Math.min(365, Math.floor(Number(opts.retentionDays) || 30)));
  const deviceId = String(opts.deviceId || '').trim();
  const mirrorToken = String(opts.mirrorToken || '').trim();
  if (!deviceId || !mirrorToken) {
    throw new Error('بيانات اعتماد الجهاز غير مكتملة.');
  }

  const lines = [
    '$ErrorActionPreference = "Stop"',
    `$ServerUrl = ${psSingleQuote(serverUrl)}`,
    `$DeviceId = ${psSingleQuote(deviceId)}`,
    `$MirrorToken = ${psSingleQuote(mirrorToken)}`,
    `$DestDir = ${psSingleQuote(destPath)}`,
    `$Retention = ${retention}`,
    '$BaseDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "AlMuttahidaBackupMirror" } else { Join-Path $env:USERPROFILE "AlMuttahidaBackupMirror" }',
    '$LogFile = Join-Path $BaseDir "mirror-backup.log"',
    'if (-not (Test-Path $BaseDir)) { New-Item -ItemType Directory -Path $BaseDir -Force | Out-Null }',
    '',
    'function Write-MirrorLog([string]$Level, [string]$Message) {',
    '  try {',
    '    if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 524288)) {',
    '      $OldLog = Join-Path $BaseDir "mirror-backup.old.log"',
    '      if (Test-Path $OldLog) { Remove-Item -Path $OldLog -Force }',
    '      Move-Item -Path $LogFile -Destination $OldLog -Force',
    '    }',
    '    $Stamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")',
    '    Add-Content -Path $LogFile -Value ("[" + $Stamp + "] [" + $Level + "] " + $Message) -Encoding UTF8',
    '  } catch {}',
    '}',
    '',
    'function Read-BoundaryText([string]$Path, [int]$BytesCount, [bool]$FromEnd) {',
    '  $fs = [System.IO.File]::OpenRead($Path)',
    '  try {',
    '    $len = [int][Math]::Min([long]$BytesCount, $fs.Length)',
    '    if ($len -le 0) { return "" }',
    '    $buf = New-Object byte[] $len',
    '    if ($FromEnd) { $fs.Seek(-$len, [System.IO.SeekOrigin]::End) | Out-Null }',
    '    $read = $fs.Read($buf, 0, $len)',
    '    return [System.Text.Encoding]::ASCII.GetString($buf, 0, $read)',
    '  } finally {',
    '    $fs.Close()',
    '  }',
    '}',
    '',
    'try { [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12 } catch {}',
    '',
    '$LockFile = Join-Path $BaseDir "pull.lock"',
    '$LockStream = $null',
    '$TmpFile = $null',
    'try {',
    '  $LockStream = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
    '} catch {',
    '  Write-MirrorLog "INFO" "Another mirror pull is already running. Skipping."',
    '  exit 0',
    '}',
    '',
    'try {',
    '  $DriveRoot = [System.IO.Path]::GetPathRoot($DestDir)',
    '  if (-not $DriveRoot -or -not (Test-Path $DriveRoot)) {',
    '    throw ("Destination drive not available: " + $DriveRoot)',
    '  }',
    '  if (-not (Test-Path $DestDir)) {',
    '    New-Item -ItemType Directory -Path $DestDir -Force | Out-Null',
    '  }',
    '',
    '  $Wc = New-Object System.Net.WebClient',
    '  $Wc.Encoding = [System.Text.Encoding]::UTF8',
    '  $Wc.Headers.Add("x-backup-device-id", $DeviceId)',
    '  $Wc.Headers.Add("x-backup-mirror-token", $MirrorToken)',
    '  $Wc.Headers.Add("Cache-Control", "no-cache")',
    '',
    '  $Nonce = [DateTime]::UtcNow.Ticks',
    '  $MetaUrl = $ServerUrl + "/settings/auto-backup/mirror/latest-meta?t=" + $Nonce',
    '  $MetaRaw = $Wc.DownloadString($MetaUrl)',
    '',
    '  $FileMatch = [System.Text.RegularExpressions.Regex]::Match($MetaRaw, \'"fileName"\\s*:\\s*"([^"]+)"\')',
    '  $SizeMatch = [System.Text.RegularExpressions.Regex]::Match($MetaRaw, \'"size"\\s*:\\s*(\\d+)\')',
    '  if (-not $FileMatch.Success) {',
    '    throw "Invalid metadata response from server (missing fileName)."',
    '  }',
    '  $SafeName = [System.IO.Path]::GetFileName($FileMatch.Groups[1].Value)',
    '  if ($SafeName -notmatch "^backup_[a-zA-Z0-9._-]+\\.sql$") {',
    '    throw ("Unsafe backup filename rejected: " + $SafeName)',
    '  }',
    '  $ExpectedSize = if ($SizeMatch.Success) { [long]$SizeMatch.Groups[1].Value } else { [long]0 }',
    '  $TargetFile = Join-Path $DestDir $SafeName',
    '',
    '  if ((Test-Path $TargetFile) -and ($ExpectedSize -gt 0) -and ((Get-Item $TargetFile).Length -eq $ExpectedSize)) {',
    '    Write-MirrorLog "OK" ("Already up to date: " + $SafeName + " (" + $ExpectedSize + " bytes)")',
    '    Write-Host ("[OK] Up to date: " + $SafeName)',
    '    exit 0',
    '  }',
    '',
    '  $TmpFile = $TargetFile + ".tmp"',
    '  if (Test-Path $TmpFile) { Remove-Item -Path $TmpFile -Force }',
    '',
    '  $WcDl = New-Object System.Net.WebClient',
    '  $WcDl.Headers.Add("x-backup-device-id", $DeviceId)',
    '  $WcDl.Headers.Add("x-backup-mirror-token", $MirrorToken)',
    '  $WcDl.Headers.Add("Cache-Control", "no-cache")',
    '  $SqlUrl = $ServerUrl + "/settings/auto-backup/mirror/latest.sql?t=" + [DateTime]::UtcNow.Ticks',
    '  $WcDl.DownloadFile($SqlUrl, $TmpFile)',
    '',
    '  $HeaderSizeStr = $WcDl.ResponseHeaders["X-Backup-Size"]',
    '  $HeaderNameStr = $WcDl.ResponseHeaders["X-Backup-Filename"]',
    '  $CheckSize = $ExpectedSize',
    '  if ($HeaderSizeStr) {',
    '    $ParsedSize = [long]0',
    '    if ([long]::TryParse($HeaderSizeStr, [ref]$ParsedSize) -and ($ParsedSize -gt 0)) {',
    '      $CheckSize = $ParsedSize',
    '    }',
    '  }',
    '',
    '  $ActualSize = (Get-Item $TmpFile).Length',
    '  if ($ActualSize -le 0) { throw "Downloaded backup file is empty." }',
    '  if (($CheckSize -gt 0) -and ($ActualSize -ne $CheckSize)) {',
    '    throw ("Downloaded size mismatch: expected " + $CheckSize + ", got " + $ActualSize)',
    '  }',
    '',
    '  $HeadText = Read-BoundaryText $TmpFile 1024 $false',
    '  $TailText = Read-BoundaryText $TmpFile 2048 $true',
    '  if (($HeadText -notlike "*Al-Muttahida ERP Database Backup*") -or ($TailText -notlike "*AL_MUTTAHIDA_SQL_BACKUP_PAYLOAD_END*")) {',
    '    throw "Downloaded file failed backup integrity markers."',
    '  }',
    '',
    '  $FinalName = $SafeName',
    '  if ($HeaderNameStr) {',
    '    $Cand = [System.IO.Path]::GetFileName($HeaderNameStr.Trim())',
    '    if ($Cand -match "^backup_[a-zA-Z0-9._-]+\\.sql$") { $FinalName = $Cand }',
    '  }',
    '  $FinalFile = Join-Path $DestDir $FinalName',
    '  if (Test-Path $FinalFile) { Remove-Item -Path $FinalFile -Force }',
    '  Move-Item -Path $TmpFile -Destination $FinalFile -Force',
    '  $TmpFile = $null',
    '',
    '  $AllBackups = Get-ChildItem -Path $DestDir -Filter "backup_*.sql" | Sort-Object LastWriteTime -Descending',
    '  if ($AllBackups -and ($AllBackups.Count -gt $Retention)) {',
    '    $AllBackups | Select-Object -Skip $Retention | ForEach-Object {',
    '      try { Remove-Item -Path $_.FullName -Force; Write-MirrorLog "INFO" ("Retention removed: " + $_.Name) } catch {}',
    '    }',
    '  }',
    '',
    '  Write-MirrorLog "OK" ("Downloaded " + $FinalName + " (" + $ActualSize + " bytes) to " + $DestDir)',
    '  Write-Host ("[OK] Downloaded: " + $FinalName + " (" + $ActualSize + " bytes)")',
    '  exit 0',
    '} catch {',
    '  $Msg = $_.Exception.Message',
    '  $WebEx = $_.Exception',
    '  if (-not $WebEx.Response -and $WebEx.InnerException -and $WebEx.InnerException.Response) { $WebEx = $WebEx.InnerException }',
    '  if ($WebEx.Response) {',
    '    try {',
    '      $Code = [int]$WebEx.Response.StatusCode',
    '      if ($Code -eq 403) { $Msg = "HTTP 403: Device authorization was revoked on the server." }',
    '      else { $Msg = ("HTTP " + $Code + ": " + $Msg) }',
    '    } catch {}',
    '  }',
    '  if ($TmpFile -and (Test-Path $TmpFile)) { try { Remove-Item -Path $TmpFile -Force } catch {} }',
    '  Write-MirrorLog "ERROR" $Msg',
    '  Write-Host ("[ERROR] " + $Msg)',
    '  exit 1',
    '} finally {',
    '  if ($LockStream) { try { $LockStream.Close() } catch {} }',
    '}',
    '',
  ];

  return lines.join('\r\n');
}

export function buildWin7MirrorSetupBat(opts: Win7MirrorScriptOptions): { fileName: string; content: string } {
  const psScript = buildWin7MirrorPowerShellScript(opts);
  const b64Lines = wrapBase64Lines(asciiToBase64(psScript), 76);
  const destPath = String(opts.destinationPath || '').trim().replace(/[\\/]+$/, '');
  const safeDeviceLabel = String(opts.deviceName || 'Win7-Client').replace(/[^\x20-\x7E]/g, '').replace(/[&|<>^"%]/g, '').trim() || 'Win7-Client';

  const batLines: string[] = [
    '@echo off',
    'setlocal EnableExtensions',
    'title Al-Muttahida ERP - Windows 7 Backup Mirror Setup',
    'echo ================================================================',
    'echo  Al-Muttahida ERP - Trusted Client Backup Mirror Setup (Win7+)',
    `echo  Device: ${safeDeviceLabel}`,
    `echo  Target Folder: ${destPath}`,
    'echo ================================================================',
    'echo.',
    '',
    'set "APP_DIR=%LOCALAPPDATA%\\AlMuttahidaBackupMirror"',
    'if "%LOCALAPPDATA%"=="" set "APP_DIR=%USERPROFILE%\\AlMuttahidaBackupMirror"',
    'if not exist "%APP_DIR%" mkdir "%APP_DIR%"',
    'if not exist "%APP_DIR%" (',
    '  echo [ERROR] Could not create local config directory: %APP_DIR%',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    `set "DEST_DIR=${destPath}"`,
    'if not exist "%DEST_DIR%\\." mkdir "%DEST_DIR%" 2>nul',
    'if not exist "%DEST_DIR%\\." (',
    '  echo [ERROR] Target folder could not be created or drive is missing: %DEST_DIR%',
    '  echo Make sure the drive letter exists on this PC and run this script again.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'set "B64_FILE=%APP_DIR%\\pull-backup.ps1.b64"',
    'set "PS_SCRIPT=%APP_DIR%\\pull-backup.ps1"',
    'set "RUN_NOW=%APP_DIR%\\run-now.bat"',
    'del /f /q "%B64_FILE%" >nul 2>&1',
    '',
    '(',
    ...b64Lines.map((line) => `echo ${line}`),
    ') > "%B64_FILE%"',
    '',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$b=[IO.File]::ReadAllText($env:B64_FILE) -replace \'\\s\',\'\'; [IO.File]::WriteAllBytes($env:PS_SCRIPT,[Convert]::FromBase64String($b))"',
    'if errorlevel 1 (',
    '  del /f /q "%B64_FILE%" >nul 2>&1',
    '  echo [ERROR] Failed to write pull-backup.ps1 - PowerShell is required.',
    '  pause',
    '  exit /b 1',
    ')',
    'del /f /q "%B64_FILE%" >nul 2>&1',
    '',
    '(',
    '  echo @echo off',
    '  echo powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%%~dp0pull-backup.ps1"',
    '  echo echo.',
    '  echo pause',
    ') > "%RUN_NOW%"',
    '',
    'echo [1/2] Registering background Task Scheduler job (every 30 minutes)...',
    'schtasks /Create /F /SC MINUTE /MO 30 /TN "AlMuttahidaBackupMirror" /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \\"%PS_SCRIPT%\\"" >nul',
    'if errorlevel 1 (',
    '  echo [WARNING] Could not create scheduled task automatically.',
    '  echo You can still test manually using: %RUN_NOW%',
    ') else (',
    '  echo [OK] Scheduled task "AlMuttahidaBackupMirror" registered - every 30 min.',
    ')',
    '',
    'echo.',
    'echo [2/2] Running initial backup pull test now...',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%"',
    'set "PULL_EC=%ERRORLEVEL%"',
    'echo.',
    'if "%PULL_EC%"=="0" (',
    '  echo ================================================================',
    '  echo  SUCCESS! Mirror backup is active on this Windows 7 PC.',
    '  echo  Log file: %APP_DIR%\\mirror-backup.log',
    '  echo  Manual run: %RUN_NOW%',
    '  echo  IMPORTANT: Delete this setup .bat file from Downloads now!',
    '  echo ================================================================',
    ') else (',
    '  echo ================================================================',
    '  echo  Pull test returned an error. Check the message above and:',
    '  echo  %APP_DIR%\\mirror-backup.log',
    '  echo ================================================================',
    ')',
    'echo.',
    'pause',
    'exit /b %PULL_EC%',
    '',
  ];

  return {
    fileName: 'setup-win7-backup-mirror.bat',
    content: batLines.join('\r\n'),
  };
}
