import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { DATA_DIR, normalizeAppPathFilter, normalizeAppProcessKey } from "./store.mjs";

const execFileAsync = promisify(execFile);

export const ICON_CACHE_FILE = join(DATA_DIR, "app-icons-cache.json");

const NEGATIVE_TTL_MS = 60_000;
const RUNNING_PS_TIMEOUT_MS = 6000;
const INSTALLED_PS_TIMEOUT_MS = 10_000;
const EXTRACT_PS_TIMEOUT_MS = 12_000;
const ICON_CACHE_VERSION = 2;

export const GENERIC_HELPER_EXES = new Set([
  "node.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "conhost.exe",
  "rundll32.exe",
  "svchost.exe",
  "python.exe",
  "pythonw.exe",
  "java.exe",
  "javaw.exe",
  "electron.exe"
]);

const SECONDARY_SUFFIX_RE = /(crashhandler|crashpad|updater|update|helper|webhelper|service|daemon|agent|reporter|broker|elevation)$/i;

function normalizeAlphaNum(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function tokenizeAlphaNum(value) {
  return String(value || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function stripExeExtension(procKey) {
  return String(procKey || "").toLowerCase().replace(/\.exe$/i, "");
}

function normalizePathForCompare(p) {
  return String(p || "")
    .trim()
    .replace(/\//g, "\\")
    .replace(/\\+/g, "\\")
    .toLowerCase();
}

export function pathMatchesApp(exePath, app) {
  if (!exePath || typeof exePath !== "string") return false;
  const norm = normalizePathForCompare(exePath);
  if (!norm) return false;
  const inc = normalizeAppPathFilter(app?.pathIncludes);
  const exc = normalizeAppPathFilter(app?.pathExcludes);
  if (inc && !norm.includes(inc)) return false;
  if (exc && norm.includes(exc)) return false;
  return true;
}

function scoreProcessForApp(procKey, app, index) {
  const base = normalizeAlphaNum(stripExeExtension(procKey));
  const nameNorm = normalizeAlphaNum(app?.name);
  const idNorm = normalizeAlphaNum(app?.id);

  let score = 0;
  if (base && nameNorm) {
    if (base === nameNorm) {
      score += 100;
    } else if (base.startsWith(nameNorm) || (base.length >= 3 && nameNorm.startsWith(base))) {
      score += 75;
    } else if (base.includes(nameNorm) || (base.length >= 3 && nameNorm.includes(base))) {
      score += 55;
    } else {
      const tokens = tokenizeAlphaNum(app?.name);
      let matchedChars = 0;
      for (const tok of tokens) {
        if (base.includes(tok)) matchedChars += tok.length;
      }
      if (matchedChars > 0) {
        score += Math.min(45, 15 + matchedChars * 4);
      }
    }
  }

  if (base && idNorm) {
    if (base === idNorm) score += 25;
    else if (base.includes(idNorm) || (base.length >= 3 && idNorm.includes(base))) score += 12;
  }

  if (SECONDARY_SUFFIX_RE.test(stripExeExtension(procKey))) {
    score -= 8;
  }

  // Gentle preference for earlier entries in app.processes on ties
  score -= index * 0.01;
  return score;
}

/**
 * Return ranked lowercase process keys (e.g. ["chrome.exe"]) for icon resolution.
 * Excludes generic helper executables when at least one non-helper executable is present.
 * Falls back to the helper list (first process prioritized) if all processes are helpers.
 */
export function rankAppProcesses(app) {
  const raw = Array.isArray(app?.processes) ? app.processes : [];
  const seen = new Set();
  const normalized = [];
  for (const proc of raw) {
    const key = normalizeAppProcessKey(proc);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  if (normalized.length === 0) return [];

  const nonHelpers = normalized.filter((k) => !GENERIC_HELPER_EXES.has(k));
  const pool = nonHelpers.length > 0 ? nonHelpers : normalized;

  if (nonHelpers.length === 0) {
    // All processes are generic helpers — fall back to the first process first
    return pool;
  }

  return pool
    .map((key, idx) => ({ key, idx, score: scoreProcessForApp(key, app, idx) }))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
    .map((item) => item.key);
}

export function selectPrimaryExecutable(app) {
  const ranked = rankAppProcesses(app);
  return ranked[0] || "";
}

function sanitizeWqlValue(procKey) {
  // Windows filenames cannot contain quotes, backslashes, or control characters
  const cleaned = String(procKey || "").trim();
  if (!cleaned || /["'\\\r\n\0]/.test(cleaned)) return "";
  return cleaned;
}

async function queryRunningProcessPaths(procKeys) {
  const result = new Map(); // lowerProcKey -> string[]
  if (process.platform !== "win32") return result;

  const unique = [...new Set(procKeys.map((k) => sanitizeWqlValue(k.toLowerCase())).filter(Boolean))];
  if (unique.length === 0) return result;

  // Chunk filter clauses to keep WQL filters well within limits
  const chunkSize = 30;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const filter = chunk.map((name) => `Name='${name}'`).join(" OR ");
    const psCmd =
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
      `Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | ` +
      `Where-Object { $_.ExecutablePath } | ` +
      `ForEach-Object { "$($_.Name)|$($_.ExecutablePath)" }`;
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCmd],
        {
          timeout: RUNNING_PS_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true
        }
      );
      for (const line of String(stdout || "").split(/\r?\n/)) {
        const sep = line.indexOf("|");
        if (sep <= 0) continue;
        const name = line.slice(0, sep).trim().toLowerCase();
        const exePath = line.slice(sep + 1).trim();
        if (!name || !exePath) continue;
        if (!result.has(name)) result.set(name, []);
        const list = result.get(name);
        if (!list.some((p) => p.toLowerCase() === exePath.toLowerCase())) {
          list.push(exePath);
        }
      }
    } catch {
      // Ignore PowerShell errors or timeouts gracefully
    }
  }

  return result;
}

const INSTALLED_LOOKUP_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$raw = $env:KORD_ICON_LOOKUP_JSON
if (-not $raw) { exit 0 }
$req = $raw | ConvertFrom-Json
$exes = @($req.exes | Where-Object { $_ } | ForEach-Object { ([string]$_).ToLowerInvariant() } | Select-Object -Unique)
if ($exes.Count -eq 0) { exit 0 }
$pathHints = @($req.pathHints | Where-Object { $_ } | ForEach-Object { [string]$_ } | Select-Object -Unique)

$wanted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($e in $exes) { [void]$wanted.Add($e) }

$found = @{}
function Add-Found([string]$exeName, [string]$candidate) {
  if (-not $exeName -or -not $candidate) { return }
  $p = $candidate.Trim().Trim('"')
  if (-not $p) { return }
  $p = [Environment]::ExpandEnvironmentVariables($p)
  if (-not [System.IO.File]::Exists($p)) { return }
  $key = $exeName.ToLowerInvariant()
  if (-not $found.ContainsKey($key)) {
    $found[$key] = [System.Collections.Generic.List[string]]::new()
  }
  foreach ($existing in $found[$key]) {
    if ($existing.Equals($p, [System.StringComparison]::OrdinalIgnoreCase)) { return }
  }
  $found[$key].Add($p)
}

# 1. Registry App Paths (HKLM, HKCU, WOW6432Node)
$appPathRoots = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths'
)
foreach ($exe in $exes) {
  foreach ($root in $appPathRoots) {
    $regKey = Join-Path $root $exe
    if (Test-Path -LiteralPath $regKey) {
      $val = (Get-ItemProperty -LiteralPath $regKey -ErrorAction SilentlyContinue).'(default)'
      if ($val) { Add-Found $exe ([string]$val) }
    }
  }
}

# 2. Start Menu .lnk shortcuts (scan once if any exe is still unresolved or pathHints exist)
$needsMore = ($pathHints.Count -gt 0) -or (@($exes | Where-Object { -not $found.ContainsKey($_) })).Count -gt 0
if ($needsMore) {
  $startMenuDirs = @(
    (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
    (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs')
  ) | Where-Object { $_ -and [System.IO.Directory]::Exists($_) }

  if ($startMenuDirs.Count -gt 0) {
    $wsh = New-Object -ComObject WScript.Shell
    foreach ($dir in $startMenuDirs) {
      $links = Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -File -ErrorAction SilentlyContinue
      foreach ($lnk in $links) {
        try {
          $sc = $wsh.CreateShortcut($lnk.FullName)
          $target = [string]$sc.TargetPath
          if (-not $target) { continue }
          $targetName = [System.IO.Path]::GetFileName($target)
          if ($targetName -and $wanted.Contains($targetName)) {
            Add-Found $targetName $target
          } elseif ($targetName -ieq 'Update.exe' -and $sc.Arguments) {
            if ($sc.Arguments -match '--processStart\\s+"?([^"\\s]+)"?') {
              $argExe = [System.IO.Path]::GetFileName($Matches[1])
              if ($argExe -and $wanted.Contains($argExe)) {
                $baseDir = Split-Path -Path $target -Parent
                if ($baseDir -and [System.IO.Directory]::Exists($baseDir)) {
                  $direct = Join-Path $baseDir $argExe
                  if ([System.IO.File]::Exists($direct)) {
                    Add-Found $argExe $direct
                  } else {
                    $appDirs = Get-ChildItem -LiteralPath $baseDir -Directory -Filter 'app-*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending
                    foreach ($ad in $appDirs) {
                      $cand = Join-Path $ad.FullName $argExe
                      if ([System.IO.File]::Exists($cand)) {
                        Add-Found $argExe $cand
                        break
                      }
                    }
                  }
                }
              }
            }
          }
        } catch { }
      }
    }
  }
}

# 3. Path hints & common install roots
if ($pathHints.Count -gt 0) {
  $commonRoots = @(
    $env:ProgramFiles,
    \${env:ProgramFiles(x86)},
    $env:LOCALAPPDATA,
    (Join-Path $env:LOCALAPPDATA 'Programs'),
    $env:APPDATA,
    (Join-Path \${env:ProgramFiles(x86)} 'Steam\\steamapps\\common')
  ) | Where-Object { $_ -and [System.IO.Directory]::Exists($_) }

  foreach ($hint in $pathHints) {
    $normHint = $hint.Trim().Replace('/', '\\')
    if (-not $normHint) { continue }
    $dirsToCheck = [System.Collections.Generic.List[string]]::new()
    if ([System.IO.Directory]::Exists($normHint)) {
      $dirsToCheck.Add($normHint)
    } else {
      foreach ($r in $commonRoots) {
        $joined = Join-Path $r $normHint
        if ([System.IO.Directory]::Exists($joined)) {
          $dirsToCheck.Add($joined)
        }
      }
    }
    foreach ($d in $dirsToCheck) {
      foreach ($exe in $exes) {
        $cand = Join-Path $d $exe
        if ([System.IO.File]::Exists($cand)) {
          Add-Found $exe $cand
        }
      }
    }
  }
}

# 4. Get-Command fallback for any still-unresolved exe
foreach ($exe in $exes) {
  if ($found.ContainsKey($exe)) { continue }
  $cmds = Get-Command -Name $exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 3
  foreach ($cmd in $cmds) {
    if ($cmd.Source) { Add-Found $exe ([string]$cmd.Source) }
  }
}

foreach ($k in $found.Keys) {
  foreach ($p in $found[$k]) {
    Write-Output "$k|$p"
  }
}
`.trim();

async function queryInstalledExePaths(procKeys, pathHints = []) {
  const result = new Map(); // lowerProcKey -> string[]
  if (process.platform !== "win32") return result;

  const uniqueExes = [...new Set(procKeys.map((k) => String(k || "").trim().toLowerCase()).filter(Boolean))];
  if (uniqueExes.length === 0) return result;

  const uniqueHints = [...new Set(pathHints.map((h) => String(h || "").trim()).filter(Boolean))];
  const payload = JSON.stringify({ exes: uniqueExes, pathHints: uniqueHints });

  try {
    const { stdout } = await runPowerShellEncoded(INSTALLED_LOOKUP_PS, {
      timeout: INSTALLED_PS_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { KORD_ICON_LOOKUP_JSON: payload }
    });
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const sep = line.indexOf("|");
      if (sep <= 0) continue;
      const name = line.slice(0, sep).trim().toLowerCase();
      const exePath = line.slice(sep + 1).trim();
      if (!name || !exePath) continue;
      if (!result.has(name)) result.set(name, []);
      const list = result.get(name);
      if (!list.some((p) => p.toLowerCase() === exePath.toLowerCase())) {
        list.push(exePath);
      }
    }
  } catch {
    // Ignore PowerShell errors or timeouts gracefully
  }

  return result;
}

function runPowerShellEncoded(script, { timeout, maxBuffer = 4 * 1024 * 1024, env = {} } = {}) {
  const encoded = Buffer.from(String(script || ""), "utf16le").toString("base64");
  return execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    {
      timeout,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, ...env }
    }
  );
}

const WIN_EXTRACT_ICONS_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$raw = $env:KORD_ICON_EXTRACT_JSON
if (-not $raw) { exit 0 }
$req = $raw | ConvertFrom-Json
$paths = @($req.paths | Where-Object { $_ })
if (-not $paths -or $paths.Count -eq 0) { exit 0 }

Add-Type -AssemblyName System.Drawing
$code = @'
using System;
using System.Runtime.InteropServices;
public static class KordIconNative {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern uint ExtractIconEx(string lpszFile, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, uint nIcons);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern uint PrivateExtractIcons(string szFileName, int nIconIndex, int cxIcon, int cyIcon, IntPtr[] phicon, uint[] piconid, uint nIcons, uint flags);
  [DllImport("user32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
'@
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue

foreach ($item in $paths) {
  $p = [string]$item
  if (-not $p -or -not [System.IO.File]::Exists($p)) { continue }
  $ext = [System.IO.Path]::GetExtension($p).ToLowerInvariant()
  $bmp = $null
  try {
    if ($ext -eq '.ico') {
      $ico = $null
      try {
        $ico = New-Object System.Drawing.Icon($p, 48, 48)
      } catch {
        $ico = New-Object System.Drawing.Icon($p)
      }
      if ($ico) {
        try {
          $bmp = $ico.ToBitmap()
        } finally {
          $ico.Dispose()
        }
      }
    } elseif ($ext -eq '.png') {
      $bytes = [System.IO.File]::ReadAllBytes($p)
      if ($bytes -and $bytes.Length -gt 32) {
        $b64 = [Convert]::ToBase64String($bytes)
        Write-Output "$p|data:image/png;base64,$b64"
      }
      continue
    } else {
      $count = [KordIconNative]::ExtractIconEx($p, -1, $null, $null, 0)
      if ($count -le 0) { continue }
      $hIcons = [IntPtr[]]::new(1)
      $ids = [uint32[]]::new(1)
      $got = [KordIconNative]::PrivateExtractIcons($p, 0, 48, 48, $hIcons, $ids, 1, 0)
      if ($got -le 0 -or $hIcons[0] -eq [IntPtr]::Zero) {
        $got = [KordIconNative]::ExtractIconEx($p, 0, $hIcons, $null, 1)
      }
      if ($got -le 0 -or $hIcons[0] -eq [IntPtr]::Zero) { continue }
      try {
        $ico = [System.Drawing.Icon]::FromHandle($hIcons[0])
        try {
          $bmp = $ico.ToBitmap()
        } finally {
          $ico.Dispose()
        }
      } finally {
        [void][KordIconNative]::DestroyIcon($hIcons[0])
      }
    }

    if ($bmp) {
      try {
        $ms = New-Object System.IO.MemoryStream
        try {
          $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $b64 = [Convert]::ToBase64String($ms.ToArray())
          if ($b64.Length -gt 40) {
            Write-Output "$p|data:image/png;base64,$b64"
          }
        } finally {
          $ms.Dispose()
        }
      } finally {
        $bmp.Dispose()
      }
    }
  } catch { }
}
`.trim();

async function extractWindowsIconsBatch(filePaths) {
  const result = new Map(); // lowerPath -> dataUrl
  if (process.platform !== "win32") return result;

  const unique = [];
  const seen = new Set();
  for (const p of filePaths || []) {
    const clean = String(p || "").trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    unique.push(clean);
  }
  if (unique.length === 0) return result;

  try {
    const { stdout } = await runPowerShellEncoded(WIN_EXTRACT_ICONS_PS, {
      timeout: EXTRACT_PS_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: { KORD_ICON_EXTRACT_JSON: JSON.stringify({ paths: unique }) }
    });
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const sep = line.indexOf("|");
      if (sep <= 0) continue;
      const p = line.slice(0, sep).trim();
      const dataUrl = line.slice(sep + 1).trim();
      if (p && isValidDataUrl(dataUrl)) {
        result.set(p.toLowerCase(), dataUrl);
      }
    }
  } catch {
    // Ignore PowerShell errors gracefully
  }

  return result;
}

const APP_METADATA_LOOKUP_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$raw = $env:KORD_ICON_APPS_JSON
if (-not $raw) { exit 0 }
$req = $raw | ConvertFrom-Json
$apps = @($req.apps | Where-Object { $_ })
if (-not $apps -or $apps.Count -eq 0) { exit 0 }

function Norm-Str([string]$s) {
  if (-not $s) { return '' }
  return ([regex]::Replace($s.ToLowerInvariant(), '[^a-z0-9\\u0400-\\u04ff]+', ''))
}

function Clean-IconSpec([string]$spec) {
  if (-not $spec) { return '' }
  $v = $spec.Trim()
  if ($v.StartsWith('"')) {
    $q = $v.IndexOf('"', 1)
    if ($q -gt 1) { $v = $v.Substring(1, $q - 1) } else { $v = $v.Trim('"') }
  } else {
    $comma = $v.LastIndexOf(',')
    if ($comma -gt 0 -and $v.Substring($comma + 1).Trim() -match '^-?\\d+$') {
      $v = $v.Substring(0, $comma).Trim()
    }
  }
  $v = [Environment]::ExpandEnvironmentVariables($v.Trim().Trim('"'))
  return $v
}

$steamPath = ''
try {
  $sp = (Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Valve\\Steam' -ErrorAction SilentlyContinue).SteamPath
  if ($sp) { $steamPath = [string]$sp.Replace('/', '\\') }
} catch { }

function Resolve-ExistingPath([string]$p) {
  if (-not $p) { return '' }
  if ([System.IO.File]::Exists($p)) { return $p }
  # Handle relocated Steam installs (e.g. old drive letter steam\games\<hash>.ico -> current SteamPath)
  if ($steamPath -and $p -match '(?i)\\\\steam\\\\games\\\\([^\\\\]+\\.ico)$') {
    $cand = Join-Path (Join-Path (Join-Path $steamPath 'steam') 'games') $Matches[1]
    if ([System.IO.File]::Exists($cand)) { return $cand }
  }
  return ''
}

$found = @{}
function Add-AppCand([string]$appId, [string]$path, [int]$prio) {
  if (-not $appId -or -not $path) { return }
  $real = Resolve-ExistingPath $path
  if (-not $real) { return }
  $adjPrio = $prio
  $ext = [System.IO.Path]::GetExtension($real).ToLowerInvariant()
  $lowReal = $real.ToLowerInvariant()
  if ($ext -eq '.ico' -or $ext -eq '.png') {
    $adjPrio += 20
  }
  if ($lowReal.Contains('\\package cache\\') -or $lowReal -match '(installer|setup|unins[0-9]*|uninstall)[^\\\\]*\\.exe$') {
    $adjPrio -= 45
  }
  if (-not $found.ContainsKey($appId)) {
    $found[$appId] = [System.Collections.Generic.List[object]]::new()
  }
  foreach ($x in $found[$appId]) {
    if ($x.Path -ieq $real) {
      if ($adjPrio -gt $x.Prio) { $x.Prio = $adjPrio }
      return
    }
  }
  $found[$appId].Add([PSCustomObject]@{ Path = $real; Prio = $adjPrio })
}

# Precompute normalized names & process sets for requested apps
$appMeta = @()
foreach ($a in $apps) {
  $pSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $pBases = @()
  foreach ($pr in @($a.procs)) {
    if ($pr) {
      [void]$pSet.Add([string]$pr)
      $b = Norm-Str ([System.IO.Path]::GetFileNameWithoutExtension([string]$pr))
      if ($b.Length -ge 3) { $pBases += $b }
    }
  }
  $nFull = Norm-Str ([string]$a.name)
  $nClean = Norm-Str ([regex]::Replace([string]$a.name, '\\([^)]*\\)', ''))
  $appMeta += [PSCustomObject]@{
    Id = [string]$a.id
    NameNorm = $nFull
    NameClean = $nClean
    ProcSet = $pSet
    ProcBases = $pBases
    PathInc = ([string]$a.pathIncludes).ToLowerInvariant().Replace('/', '\\')
    PathExc = ([string]$a.pathExcludes).ToLowerInvariant().Replace('/', '\\')
  }
}

function Path-Allowed([string]$p, $m) {
  $low = $p.ToLowerInvariant().Replace('/', '\\')
  if ($m.PathInc -and -not $low.Contains($m.PathInc)) { return $false }
  if ($m.PathExc -and $low.Contains($m.PathExc)) { return $false }
  return $true
}

function Prefix-Safe([string]$cn, [string]$prefix) {
  if (-not $prefix -or $prefix.Length -lt 5) { return $false }
  if (-not $cn.StartsWith($prefix)) { return $false }
  if ($cn.Length -eq $prefix.Length) { return $true }
  $nextCh = $cn.Substring($prefix.Length, 1)
  # Avoid matching sequels like "pathofexile2" to "pathofexile"
  if ($nextCh -match '^[0-9]$') { return $false }
  return $true
}

function Name-Matches([string]$candName, $m) {
  $cn = Norm-Str $candName
  if (-not $cn -or $cn.Length -lt 3) { return 0 }
  if ($m.NameNorm -and $cn -eq $m.NameNorm) { return 100 }
  if ($m.NameClean -and $m.NameClean.Length -ge 4 -and $cn -eq $m.NameClean) { return 95 }
  if (Prefix-Safe $cn $m.NameNorm) { return 80 }
  if (Prefix-Safe $cn $m.NameClean) { return 75 }
  foreach ($pb in $m.ProcBases) {
    if ($pb.Length -ge 5 -and $cn -eq $pb) { return 70 }
  }
  return 0
}

# 1. Windows Uninstall Registry (DisplayName / DisplayIcon / InstallLocation)
$uninstRoots = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
$uninstItems = Get-ItemProperty -Path $uninstRoots -ErrorAction SilentlyContinue
foreach ($u in $uninstItems) {
  $dName = [string]$u.DisplayName
  $dIcon = Clean-IconSpec ([string]$u.DisplayIcon)
  $instLoc = ([string]$u.InstallLocation).Trim().Trim('"')
  if (-not $dName -and -not $dIcon) { continue }
  $dIconName = if ($dIcon) { [System.IO.Path]::GetFileName($dIcon) } else { '' }

  foreach ($m in $appMeta) {
    $matched = $false
    $prio = 0
    if ($dIconName -and $m.ProcSet.Contains($dIconName) -and (Path-Allowed $dIcon $m)) {
      $matched = $true; $prio = 100
    } else {
      $score = Name-Matches $dName $m
      if ($score -gt 0) {
        $matched = $true; $prio = $score
      }
    }
    if (-not $matched) { continue }

    if ($dIcon) {
      Add-AppCand $m.Id $dIcon ($prio + 10)
    }
    if ($instLoc -and [System.IO.Directory]::Exists($instLoc)) {
      foreach ($pr in $m.ProcSet) {
        $cand = Join-Path $instLoc $pr
        if ([System.IO.File]::Exists($cand) -and (Path-Allowed $cand $m)) {
          Add-AppCand $m.Id $cand $prio
        }
      }
    }
  }
}

# 2. Start Menu + Desktop shortcuts (.lnk) — check BOTH TargetPath and IconLocation!
$lnkDirs = @(
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:USERPROFILE 'Desktop'),
  (Join-Path $env:PUBLIC 'Desktop')
) | Where-Object { $_ -and [System.IO.Directory]::Exists($_) }

if ($lnkDirs.Count -gt 0) {
  $wsh = New-Object -ComObject WScript.Shell
  foreach ($dir in $lnkDirs) {
    $links = Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -File -ErrorAction SilentlyContinue
    foreach ($lnk in $links) {
      try {
        $sc = $wsh.CreateShortcut($lnk.FullName)
        $target = [string]$sc.TargetPath
        $iconLoc = Clean-IconSpec ([string]$sc.IconLocation)
        $lnkBase = [System.IO.Path]::GetFileNameWithoutExtension($lnk.Name)
        $targetName = if ($target) { [System.IO.Path]::GetFileName($target) } else { '' }

        foreach ($m in $appMeta) {
          $procMatch = ($targetName -and $m.ProcSet.Contains($targetName) -and (Path-Allowed $target $m))
          $nameScore = Name-Matches $lnkBase $m
          if (-not $procMatch -and $nameScore -le 0) { continue }
          $prio = if ($procMatch) { 100 } else { $nameScore }
          if ($iconLoc) { Add-AppCand $m.Id $iconLoc ($prio + 15) }
          if ($target -and (Path-Allowed $target $m)) { Add-AppCand $m.Id $target $prio }
        }
      } catch { }
    }
  }
}

foreach ($k in $found.Keys) {
  $sorted = $found[$k] | Sort-Object -Property Prio -Descending
  foreach ($item in $sorted) {
    Write-Output "$k|$($item.Path)"
  }
}
`.trim();

async function queryAppIconSourcesByMetadata(items) {
  const result = new Map(); // appId -> string[]
  if (process.platform !== "win32" || !Array.isArray(items) || items.length === 0) return result;

  const payload = items.map((it) => ({
    id: it.app.id,
    name: it.app.name || "",
    procs: it.rankedProcs,
    pathIncludes: it.app.pathIncludes || "",
    pathExcludes: it.app.pathExcludes || ""
  }));

  try {
    const { stdout } = await runPowerShellEncoded(APP_METADATA_LOOKUP_PS, {
      timeout: INSTALLED_PS_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { KORD_ICON_APPS_JSON: JSON.stringify({ apps: payload }) }
    });
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const sep = line.indexOf("|");
      if (sep <= 0) continue;
      const appId = line.slice(0, sep).trim();
      const iconPath = line.slice(sep + 1).trim();
      if (!appId || !iconPath) continue;
      if (!result.has(appId)) result.set(appId, []);
      const list = result.get(appId);
      if (!list.some((p) => p.toLowerCase() === iconPath.toLowerCase())) {
        list.push(iconPath);
      }
    }
  } catch {
    // Ignore PowerShell errors gracefully
  }

  return result;
}

function isValidDataUrl(dataUrl) {
  return typeof dataUrl === "string" && dataUrl.startsWith("data:image/") && dataUrl.length > 32;
}

function isValidCacheEntry(entry) {
  return Boolean(
    entry &&
    typeof entry === "object" &&
    typeof entry.exePath === "string" &&
    entry.exePath.trim() &&
    isValidDataUrl(entry.dataUrl)
  );
}

function iconMapsEqual(a, b) {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function makeAppSignature(app, rankedProcs) {
  const inc = normalizeAppPathFilter(app?.pathIncludes);
  const exc = normalizeAppPathFilter(app?.pathExcludes);
  return `${app?.id || ""}\0${rankedProcs.join(",")}\0${inc}\0${exc}`;
}

function normalizeRunningNames(runningNames) {
  if (!runningNames) return null;
  const set = new Set();
  for (const item of runningNames) {
    const key = normalizeAppProcessKey(item);
    if (key) set.add(key);
  }
  return set;
}

export function createAppIconManager({
  getFileIcon,
  onUpdated,
  cacheFile = ICON_CACHE_FILE,
  negativeTtlMs = NEGATIVE_TTL_MS
} = {}) {
  let cacheLoaded = false;
  let cacheData = {
    version: ICON_CACHE_VERSION,
    byProcess: {},
    byAppId: {}
  };
  let saveChain = Promise.resolve();

  // appSignature -> { expiresAt: number, wasRunning: boolean }
  const negativeCache = new Map();

  // Concurrency coalescing state
  let activeRun = null;
  let pendingState = null;
  let pendingPromise = null;

  function ensureCacheLoadedSync() {
    if (cacheLoaded) return;
    cacheLoaded = true;
    try {
      if (!existsSync(cacheFile)) return;
      const raw = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (!raw || typeof raw !== "object") return;
      // Invalidate old v1 caches that may contain generic Windows blank-window fallback icons
      if (Number(raw.version) !== ICON_CACHE_VERSION) {
        cacheData = { version: ICON_CACHE_VERSION, byProcess: {}, byAppId: {} };
        return;
      }

      const byProcess = {};
      const byAppId = {};

      if (raw.byProcess && typeof raw.byProcess === "object") {
        for (const [k, v] of Object.entries(raw.byProcess)) {
          const key = normalizeAppProcessKey(k);
          if (key && isValidCacheEntry(v)) byProcess[key] = v;
        }
      }

      if (raw.byAppId && typeof raw.byAppId === "object") {
        for (const [appId, v] of Object.entries(raw.byAppId)) {
          if (appId && isValidCacheEntry(v)) byAppId[appId] = v;
        }
      }

      cacheData = { version: ICON_CACHE_VERSION, byProcess, byAppId };
    } catch {
      // Silently ignore unreadable/corrupt disk cache
    }
  }

  function scheduleSaveCache() {
    const snapshotJson = JSON.stringify(cacheData, null, 2) + "\n";
    saveChain = saveChain
      .then(async () => {
        try {
          await mkdir(dirname(cacheFile), { recursive: true });
          const tmpFile = `${cacheFile}.tmp.${process.pid}.${Date.now()}`;
          await writeFile(tmpFile, snapshotJson, "utf8");
          try {
            await rename(tmpFile, cacheFile);
          } catch {
            try {
              await writeFile(cacheFile, snapshotJson, "utf8");
            } catch {
              // ignore
            }
            try {
              await unlink(tmpFile);
            } catch {
              // ignore
            }
          }
        } catch {
          // Silently ignore FS errors
        }
      })
      .catch(() => {});
    return saveChain;
  }

  function findCachedEntryForApp(app, rankedProcs) {
    if (!app?.id || rankedProcs.length === 0) return null;
    const procSet = new Set(rankedProcs);
    const inc = normalizeAppPathFilter(app.pathIncludes);
    const exc = normalizeAppPathFilter(app.pathExcludes);

    const byApp = cacheData.byAppId[app.id];
    if (isValidCacheEntry(byApp)) {
      const sameFilters =
        normalizeAppPathFilter(byApp.pathIncludes) === inc &&
        normalizeAppPathFilter(byApp.pathExcludes) === exc;
      if (sameFilters) {
        if (byApp.isMetadataIcon) {
          return { source: "appId", processKey: byApp.processKey || rankedProcs[0], entry: byApp };
        }
        const entryProc = normalizeAppProcessKey(byApp.processKey || basename(byApp.exePath));
        if (procSet.has(entryProc) && pathMatchesApp(byApp.exePath, app)) {
          return { source: "appId", processKey: entryProc, entry: byApp };
        }
      }
    }

    for (const procKey of rankedProcs) {
      const byProc = cacheData.byProcess[procKey];
      if (isValidCacheEntry(byProc) && pathMatchesApp(byProc.exePath, app)) {
        return { source: "process", processKey: procKey, entry: byProc };
      }
    }

    return null;
  }

  function storeCacheEntry(app, processKey, exePath, dataUrl, mtimeMs, { isMetadataIcon = false } = {}) {
    const now = Date.now();
    const baseEntry = {
      exePath,
      dataUrl,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
      updatedAt: now
    };
    cacheData.byAppId[app.id] = {
      ...baseEntry,
      processKey,
      isMetadataIcon: Boolean(isMetadataIcon),
      pathIncludes: app.pathIncludes || "",
      pathExcludes: app.pathExcludes || ""
    };

    const hasPathFilter = Boolean(normalizeAppPathFilter(app.pathIncludes) || normalizeAppPathFilter(app.pathExcludes));
    if (!isMetadataIcon && processKey && (!hasPathFilter || !cacheData.byProcess[processKey])) {
      cacheData.byProcess[processKey] = baseEntry;
    }
  }

  function evictStaleCacheEntry(app, hit) {
    if (!hit) return false;
    let changed = false;
    if (hit.source === "appId" && cacheData.byAppId[app.id]?.exePath === hit.entry.exePath) {
      delete cacheData.byAppId[app.id];
      changed = true;
    }
    if (hit.processKey && cacheData.byProcess[hit.processKey]?.exePath === hit.entry.exePath) {
      delete cacheData.byProcess[hit.processKey];
      changed = true;
    }
    return changed;
  }

  async function extractIconDataUrl(exePath, preExtractedMap = null) {
    if (!exePath) return null;
    if (preExtractedMap && preExtractedMap.has(exePath.toLowerCase())) {
      return preExtractedMap.get(exePath.toLowerCase());
    }
    if (process.platform === "win32") {
      const batch = await extractWindowsIconsBatch([exePath]);
      const direct = batch.get(exePath.toLowerCase()) || null;
      return direct;
    }
    if (typeof getFileIcon !== "function") return null;
    try {
      const icon = await getFileIcon(exePath, { size: "normal" });
      if (!icon) return null;
      if (typeof icon === "string") {
        return isValidDataUrl(icon) ? icon : null;
      }
      if (typeof icon.isEmpty === "function" && icon.isEmpty()) return null;
      if (typeof icon.toDataURL !== "function") return null;
      const dataUrl = icon.toDataURL();
      return isValidDataUrl(dataUrl) ? dataUrl : null;
    } catch {
      return null;
    }
  }

  async function statExeSafe(exePath) {
    if (!exePath || typeof exePath !== "string") return null;
    try {
      const st = await stat(exePath);
      return st.isFile() ? st : null;
    } catch {
      return null;
    }
  }

  function getCachedIcons(apps) {
    ensureCacheLoadedSync();
    const out = {};
    if (!Array.isArray(apps)) return out;
    for (const app of apps) {
      if (!app?.id) continue;
      const rankedProcs = rankAppProcesses(app);
      const hit = findCachedEntryForApp(app, rankedProcs);
      if (hit && isValidDataUrl(hit.entry.dataUrl)) {
        out[app.id] = hit.entry.dataUrl;
      }
    }
    return out;
  }

  function isNegativeCached(sig, isNowRunning, now) {
    const neg = negativeCache.get(sig);
    if (!neg) return false;
    // Clear negative cache immediately if an app transitions from not-running to running
    if (!neg.wasRunning && isNowRunning) {
      negativeCache.delete(sig);
      return false;
    }
    if (now >= neg.expiresAt) {
      negativeCache.delete(sig);
      return false;
    }
    return true;
  }

  function hasUncachedRunningApps(snapshotApps) {
    ensureCacheLoadedSync();
    if (!Array.isArray(snapshotApps) || snapshotApps.length === 0) return false;
    const now = Date.now();
    for (const app of snapshotApps) {
      if (!app?.id || !app.running) continue;
      const rankedProcs = rankAppProcesses(app);
      if (rankedProcs.length === 0) continue;
      const hit = findCachedEntryForApp(app, rankedProcs);
      if (hit) continue;
      const sig = makeAppSignature(app, rankedProcs);
      if (!isNegativeCached(sig, true, now)) {
        return true;
      }
    }
    return false;
  }

  async function runEnsurePass(apps, { runningNames = null, snapshotApps = null } = {}) {
    ensureCacheLoadedSync();
    const appList = Array.isArray(apps) ? apps.filter((a) => a && a.id) : [];
    const beforeIcons = getCachedIcons(appList);
    if (appList.length === 0) return beforeIcons;

    const runningSet = normalizeRunningNames(runningNames);
    const snapshotById = new Map(
      Array.isArray(snapshotApps) ? snapshotApps.filter((a) => a && a.id).map((a) => [a.id, a]) : []
    );

    const now = Date.now();
    let cacheDirty = false;
    const unresolved = [];

    // Tier 1: Validate existing cached paths & optional snapshot matchedPaths (zero shell calls)
    for (const app of appList) {
      const rankedProcs = rankAppProcesses(app);
      if (rankedProcs.length === 0) continue;

      const sig = makeAppSignature(app, rankedProcs);
      const snapApp = snapshotById.get(app.id);
      const isNowRunning = Boolean(
        snapApp?.running ||
        (runningSet && rankedProcs.some((p) => runningSet.has(p)))
      );

      const hit = findCachedEntryForApp(app, rankedProcs);
      if (hit) {
        const st = await statExeSafe(hit.entry.exePath);
        if (st) {
          const cachedMtime = Number(hit.entry.mtimeMs) || 0;
          if (Math.abs(st.mtimeMs - cachedMtime) < 1 && isValidDataUrl(hit.entry.dataUrl)) {
            if (hit.source === "process") {
              storeCacheEntry(app, hit.processKey, hit.entry.exePath, hit.entry.dataUrl, st.mtimeMs);
              cacheDirty = true;
            }
            negativeCache.delete(sig);
            continue;
          }
          // File still exists but mtime changed — re-extract directly without PowerShell
          const refreshed = await extractIconDataUrl(hit.entry.exePath);
          if (refreshed) {
            storeCacheEntry(app, hit.processKey, hit.entry.exePath, refreshed, st.mtimeMs, {
              isMetadataIcon: Boolean(hit.entry.isMetadataIcon)
            });
            cacheDirty = true;
            negativeCache.delete(sig);
            continue;
          }
        } else {
          if (evictStaleCacheEntry(app, hit)) cacheDirty = true;
        }
      }

      // Check matchedPaths already collected by telemetry (when pathIncludes/pathExcludes is used)
      if (Array.isArray(snapApp?.matchedPaths) && snapApp.matchedPaths.length > 0) {
        let resolvedFromSnap = false;
        for (const procKey of rankedProcs) {
          const matchPath = snapApp.matchedPaths.find(
            (p) => basename(p).toLowerCase() === procKey && pathMatchesApp(p, app)
          );
          if (!matchPath) continue;
          const st = await statExeSafe(matchPath);
          if (!st) continue;
          const dataUrl = await extractIconDataUrl(matchPath);
          if (dataUrl) {
            storeCacheEntry(app, procKey, matchPath, dataUrl, st.mtimeMs);
            cacheDirty = true;
            negativeCache.delete(sig);
            resolvedFromSnap = true;
            break;
          }
        }
        if (resolvedFromSnap) continue;
      }

      if (isNegativeCached(sig, isNowRunning, now)) {
        continue;
      }

      unresolved.push({ app, rankedProcs, sig, isNowRunning });
    }

    // Helper to resolve an unresolved item from a Map<lowerProcKey, string[]>
    async function tryResolveFromMap(items, pathsByProc) {
      const candidatePaths = [];
      for (const item of items) {
        for (const procKey of item.rankedProcs) {
          const candidates = pathsByProc.get(procKey);
          if (!candidates) continue;
          for (const exePath of candidates) {
            if (pathMatchesApp(exePath, item.app)) candidatePaths.push(exePath);
          }
        }
      }
      const extractedBatch = process.platform === "win32" && candidatePaths.length > 0
        ? await extractWindowsIconsBatch(candidatePaths)
        : null;

      const remaining = [];
      for (const item of items) {
        let resolved = false;
        for (const procKey of item.rankedProcs) {
          const candidates = pathsByProc.get(procKey);
          if (!candidates || candidates.length === 0) continue;
          for (const exePath of candidates) {
            if (!pathMatchesApp(exePath, item.app)) continue;
            const st = await statExeSafe(exePath);
            if (!st) continue;
            const dataUrl = extractedBatch
              ? (extractedBatch.get(exePath.toLowerCase()) || null)
              : await extractIconDataUrl(exePath);
            if (dataUrl) {
              storeCacheEntry(item.app, procKey, exePath, dataUrl, st.mtimeMs);
              cacheDirty = true;
              negativeCache.delete(item.sig);
              resolved = true;
              break;
            }
          }
          if (resolved) break;
        }
        if (!resolved) remaining.push(item);
      }
      return remaining;
    }

    let stillUnresolved = unresolved;

    // Tier 2: Running processes (single batched Win32_Process PowerShell query)
    if (stillUnresolved.length > 0 && process.platform === "win32") {
      const runningQueryProcs = [];
      for (const item of stillUnresolved) {
        for (const procKey of item.rankedProcs) {
          if (!runningSet || runningSet.has(procKey)) {
            runningQueryProcs.push(procKey);
          }
        }
      }
      if (runningQueryProcs.length > 0) {
        const runningPaths = await queryRunningProcessPaths(runningQueryProcs);
        if (runningPaths.size > 0) {
          stillUnresolved = await tryResolveFromMap(stillUnresolved, runningPaths);
        }
      }
    }

    // Tier 3: Installed Windows apps (single batched PowerShell lookup: App Paths + Start Menu .lnk + pathHints + Get-Command)
    if (stillUnresolved.length > 0 && process.platform === "win32") {
      const installedQueryProcs = [];
      const pathHints = [];
      for (const item of stillUnresolved) {
        for (const procKey of item.rankedProcs) {
          installedQueryProcs.push(procKey);
        }
        if (item.app.pathIncludes) {
          pathHints.push(item.app.pathIncludes);
        }
      }
      const installedPaths = await queryInstalledExePaths(installedQueryProcs, pathHints);
      if (installedPaths.size > 0) {
        stillUnresolved = await tryResolveFromMap(stillUnresolved, installedPaths);
      }
    }

    // Tier 4: Windows Uninstall Registry (DisplayIcon/InstallLocation + relocated Steam .ico) & Start Menu/Desktop .lnk IconLocation
    // Covers anti-cheat games (e.g. LOST ARK), Steam games on moved drives (e.g. PoE/PoE2), and custom shortcuts!
    if (stillUnresolved.length > 0 && process.platform === "win32") {
      const metaSources = await queryAppIconSourcesByMetadata(stillUnresolved);
      if (metaSources.size > 0) {
        const allCandPaths = [];
        for (const paths of metaSources.values()) {
          for (const p of paths) allCandPaths.push(p);
        }
        const extractedBatch = await extractWindowsIconsBatch(allCandPaths);
        const nextRemaining = [];
        for (const item of stillUnresolved) {
          const candidates = metaSources.get(item.app.id) || [];
          let resolved = false;
          for (const iconPath of candidates) {
            const st = await statExeSafe(iconPath);
            if (!st) continue;
            const dataUrl = extractedBatch.get(iconPath.toLowerCase()) || null;
            if (dataUrl) {
              storeCacheEntry(item.app, item.rankedProcs[0] || "", iconPath, dataUrl, st.mtimeMs, { isMetadataIcon: true });
              cacheDirty = true;
              negativeCache.delete(item.sig);
              resolved = true;
              break;
            }
          }
          if (!resolved) nextRemaining.push(item);
        }
        stillUnresolved = nextRemaining;
      }
    }

    // Record negative lookups with TTL to avoid repeated PowerShell spawns
    const expireAt = Date.now() + negativeTtlMs;
    for (const item of stillUnresolved) {
      negativeCache.set(item.sig, {
        expiresAt: expireAt,
        wasRunning: item.isNowRunning
      });
    }

    if (cacheDirty) {
      await scheduleSaveCache();
    }

    const afterIcons = getCachedIcons(appList);
    if (!iconMapsEqual(beforeIcons, afterIcons) && typeof onUpdated === "function") {
      try {
        onUpdated(afterIcons);
      } catch {
        // Ignore callback errors
      }
    }

    return afterIcons;
  }

  function mergeRunningNames(a, b) {
    if (!a && !b) return null;
    const merged = new Set();
    if (a) for (const x of a) merged.add(x);
    if (b) for (const x of b) merged.add(x);
    return merged;
  }

  function ensureIcons(apps, opts = {}) {
    if (activeRun) {
      pendingState = {
        apps,
        opts: {
          runningNames: mergeRunningNames(pendingState?.opts?.runningNames, opts?.runningNames),
          snapshotApps: opts?.snapshotApps || pendingState?.opts?.snapshotApps || null
        }
      };
      if (!pendingPromise) {
        pendingPromise = activeRun.then(() => {
          const next = pendingState;
          pendingState = null;
          pendingPromise = null;
          if (!next) return getCachedIcons(apps);
          return ensureIcons(next.apps, next.opts);
        });
      }
      return pendingPromise;
    }

    const run = (async () => {
      try {
        return await runEnsurePass(apps, opts);
      } catch {
        return getCachedIcons(apps);
      } finally {
        if (activeRun === run) {
          activeRun = null;
        }
      }
    })();

    activeRun = run;
    return run;
  }

  async function resolveAppsIcons(apps, opts = {}) {
    return ensureIcons(apps, opts);
  }

  return {
    getCachedIcons,
    ensureIcons,
    resolveAppsIcons,
    hasUncachedRunningApps
  };
}
