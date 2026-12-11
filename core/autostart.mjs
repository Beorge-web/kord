import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { dirname, normalize } from "node:path";

const execFileAsync = promisify(execFile);
export const TASK_NAME = "ProxyRouterStudio_AutoStart";

function normalizeWinPath(p) {
  const s = String(p || "").trim().replace(/^"(.*)"$/, "$1");
  return s ? normalize(s).toLowerCase() : "";
}

export async function getWindowsAutostartStatus(expectedExePath = "") {
  let installed = false;
  let elevated = false;
  let command = "";
  let exePath = "";
  let minimized = false;

  try {
    const ps = `
      $t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue
      if ($null -ne $t) {
        $act = $t.Actions | Select-Object -First 1
        [PSCustomObject]@{
          installed = $true
          elevated = ($t.Principal.RunLevel -eq 'Highest')
          execute = [string]$act.Execute
          args = [string]$act.Arguments
        } | ConvertTo-Json -Compress
      }
    `;
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps
    ], { timeout: 5000 });
    const raw = stdout.trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      installed = Boolean(parsed.installed);
      elevated = Boolean(parsed.elevated);
      exePath = String(parsed.execute || "").trim().replace(/^"(.*)"$/, "$1");
      command = `${parsed.execute || ""} ${parsed.args || ""}`.trim();
      minimized = /--minimized/i.test(parsed.args || "");
    }
  } catch { /* ignore */ }

  const normActual = normalizeWinPath(exePath);
  const normExpected = normalizeWinPath(expectedExePath);
  const existsOnDisk = Boolean(exePath && existsSync(exePath));
  const pathMismatch = Boolean(
    installed && ((normExpected && normActual !== normExpected) || !existsOnDisk)
  );

  return {
    installed,
    elevated,
    minimized,
    exePath,
    expectedExePath: expectedExePath || "",
    existsOnDisk,
    pathMismatch,
    command,
    taskName: TASK_NAME
  };
}

function buildInstallTaskScript(exePath, args) {
  const esc = (s) => String(s).replace(/'/g, "''");
  const workDir = dirname(exePath);
  return `
    $ErrorActionPreference = 'Stop'
    $action = New-ScheduledTaskAction -Execute '${esc(exePath)}' -Argument '${esc(args)}' -WorkingDirectory '${esc(workDir)}'
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'KORD — autostart with Game TUN privileges (no UAC)' -Force | Out-Null
  `;
}

export async function installWindowsAutostart({ exePath, startMinimized = true, isAdmin = false }) {
  if (!exePath || !existsSync(exePath)) {
    return { ok: false, error: `Не найден исполняемый файл: ${exePath}` };
  }
  const args = startMinimized ? "--autostart --minimized" : "--autostart";
  const script = buildInstallTaskScript(exePath, args);

  try {
    if (isAdmin) {
      await execFileAsync("powershell.exe", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script
      ], { timeout: 8000 });
    } else {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      await execFileAsync("powershell.exe", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
        `Start-Process powershell.exe -ArgumentList '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}' -Verb RunAs -Wait`
      ], { timeout: 25000 });
    }
    const status = await getWindowsAutostartStatus(exePath);
    if (!status.installed) {
      return { ok: false, error: "Задача Планировщика не была создана (возможно, отменён запрос UAC)." };
    }
    return { ok: true, status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function removeWindowsAutostart({ isAdmin = false } = {}) {
  const script = `Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue`;
  try {
    if (isAdmin) {
      await execFileAsync("powershell.exe", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script
      ], { timeout: 8000 });
    } else {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      await execFileAsync("powershell.exe", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
        `Start-Process powershell.exe -ArgumentList '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}' -Verb RunAs -Wait`
      ], { timeout: 25000 });
    }
    return { ok: true, status: await getWindowsAutostartStatus() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
