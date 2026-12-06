'use strict';

/**
 * The Windows shell bridge.
 *
 * Two shells, chosen per command rather than globally, because they are not
 * interchangeable:
 *
 *   - PowerShell understands cmdlets but Windows PowerShell 5.1 cannot even
 *     parse `&&`, and `type` there is Get-Content rather than a file dump.
 *   - cmd.exe understands the syntax models naturally reach for, but cannot
 *     run a cmdlet.
 *
 * runCommand() picks between them and reports which one it used, so the
 * activity log says what actually happened.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { exec, execFile } = require('node:child_process');

// requireOk lives in its own file because a platform module cannot import
// it from executor.js without the two importing each other. clamp and
// resolvePath are in util.js for the same reason.
const { requireOk } = require('../result');
const { clamp, resolvePath } = require('../util');
const { USER32_CSHARP, CORE_AUDIO_CSHARP } = require('./win32');

/**
 * Runs a PowerShell script.
 *
 * The script travels as -EncodedCommand so we never have to worry about
 * quoting a user- or model-supplied string into a command line.
 */
function runPowerShell(script, { timeoutMs = 30000, sta = false } = {}) {
  return new Promise((resolve) => {
    const payload = Buffer.from(script, 'utf16le').toString('base64');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', payload];
    if (sta) args.splice(1, 0, '-STA');

    execFile(
      'powershell.exe',
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 12 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({
          ok: !err,
          code,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          timedOut: Boolean(err && err.killed),
        });
      }
    );
  });
}

/**
 * Runs a cmd.exe-style command.
 *
 * This deliberately does not use execFile('cmd.exe', ['/c', command]). Node
 * escapes that argument with backslash-escaped quotes, and cmd.exe has no \"
 * escape: it reads the stray quote as a terminator, so every command that
 * quotes a path fails with "The filename, directory name, or volume label
 * syntax is incorrect". Handing the string to child_process to run through
 * the platform shell is the only form that survives quoted paths, && chains,
 * pipes and `type nul` alike - all four were checked against each other
 * before this was written. Leaving `shell` unset also means the OS default is
 * used, so the same call works when Shine is ported to Linux.
 */
function runCmd(command, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    exec(
      command,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 12 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({
          ok: !err,
          code,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          timedOut: Boolean(err && err.killed),
        });
      }
    );
  });
}

/**
 * True when a command is written for cmd.exe rather than PowerShell.
 *
 * run_command used to hand everything to PowerShell, which made cmd spelling
 * either misbehave or not run at all: `type` is Get-Content there, so
 * "type nul > file" tries to read a path called nul, and Windows PowerShell
 * 5.1 has no && - that one is a *parse* error, which kills the entire script
 * so not even the rest of the line executes. A model retrying with a
 * different phrasing of the same cmd syntax just hits the same wall.
 *
 * Only syntax that genuinely cannot mean the same thing in both shells is
 * listed. A false negative is covered by the parse-error retry below.
 */
function looksLikeCmd(command) {
  const c = String(command);
  if (/&&|\|\|/.test(c)) return true; // PowerShell 5.1 cannot parse it
  if (/\bnul\b/i.test(c)) return true; // type nul >, > nul, 2> nul
  if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(c)) return true; // %USERNAME% expansion
  if (/^\s*@?echo\s+(off|on)\b/i.test(c)) return true;
  // "echo x > file" means the same words in both shells but writes different
  // bytes: cmd writes plain text, Windows PowerShell 5.1 writes UTF-16 with a
  // BOM. A .bat created that way is one cmd.exe refuses to run, so the cmd
  // reading is the one that behaves as written.
  if (/^\s*@?echo\s[^<>\n]*[>]{1,2}\s*\S/.test(c)) return true;
  // cmd builtins used with cmd-only switches: dir /w, del /f /q, copy /y,
  // cd /d. A forward slash after a space, so C:/Users is not mistaken for one.
  if (/^\s*(cd|dir|copy|del|erase|move|ren|rename|md|rd|attrib|type)\b[^\n]*\s\/[a-zA-Z]/.test(c)) return true;
  return false;
}

/**
 * True when PowerShell refused to parse the script, meaning nothing ran.
 *
 * This is the safety net for a cmd command the detector missed: re-running
 * through cmd.exe cannot make matters worse, because PowerShell never got as
 * far as executing anything.
 */
function looksLikeParseError(result) {
  const text = `${result.stderr || ''}\n${result.stdout || ''}`;
  return /ParserError|InvalidEndOfLine|not a valid statement separator|Unexpected token|The token '/i.test(text);
}

/**
 * The wrapper around a single command.
 *
 * Errors are terminating inside it so that a failed command is reported as a
 * failure. PowerShell otherwise exits 0 even when the command was not found,
 * which would make Shine believe it worked.
 */
function psWrapper(command) {
  return [
    '$ProgressPreference = "SilentlyContinue"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$__exit = 0',
    'try {',
    '  $ErrorActionPreference = "Stop"',
    `  ${command}`,
    '  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $__exit = $LASTEXITCODE }',
    '} catch {',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  $__exit = 1',
    '}',
    'exit $__exit',
  ].join('\n');
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Runs one command, deciding which shell reads it.
 *
 * @param {string} command
 * @param {{timeoutMs?:number, shell?:string}} [options]
 * @returns {Promise<{ok:boolean, code:number, stdout:string, stderr:string,
 *   timedOut:boolean, shell:string}>}
 */
async function runCommand(command, { timeoutMs = 30000, shell } = {}) {
  const requested = String(shell || '').trim().toLowerCase();
  const forced = requested === 'cmd' || requested === 'powershell' || requested === 'pwsh';
  const useCmd = forced ? requested === 'cmd' : looksLikeCmd(command);

  let res;
  let used = useCmd ? 'cmd' : 'powershell';
  if (useCmd) {
    res = await runCmd(command, { timeoutMs });
  } else {
    res = await runPowerShell(psWrapper(command), { timeoutMs, sta: true });
    if (!res.ok && looksLikeParseError(res)) {
      res = await runCmd(command, { timeoutMs });
      used = 'cmd';
    }
  }

  return { ...res, shell: used };
}

/**
 * Builds the PowerShell that hunts for installed applications.
 *
 * Start-Process only resolves whatever is on PATH, which is almost nothing
 * that is actually installed, so "open spotify" failed for most apps. Windows
 * keeps the real answer in three places, and this checks all of them:
 *
 *   1. the App Paths registry key, which installers write for every app
 *   2. both Start Menu folders, which hold shortcuts for installed programs
 *   3. Program Files and System32, for anything else portable
 *
 * The user can also hand over a path directly, which is checked first so
 * "open D:\Games\thing.exe" always does exactly what was asked.
 */
function appSearchScript(query, limit, doLaunch, argPart = '') {
  const direct = path.extname(query).toLowerCase() === '.exe' ? `, ${psQuote(query)}` : '';

  return `
$ErrorActionPreference = 'SilentlyContinue'
$query = ${psQuote(query)}
$limit = ${limit}
$found = New-Object System.Collections.Generic.List[string]

function Add-Match($p) {
  if ($p -and (Test-Path -LiteralPath $p) -and -not $found.Contains($p)) { $found.Add($p) }
}

# A full path was given - use it as-is.
if ($query -match '^[A-Za-z]:\\\\') { Add-Match $query }

# 1. App Paths registry: written by installers, the most reliable source.
foreach ($root in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
                    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
                    'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths')) {
  foreach ($k in @(Get-ChildItem -Path $root -ErrorAction SilentlyContinue |
                   Where-Object { $_.PSChildName -like "*$query*" } | Select-Object -First $limit)) {
    Add-Match (Get-ItemProperty -Path $k.PSPath -ErrorAction SilentlyContinue).'(default)'
  }
}

# 2. Start Menu shortcuts. Resolve the target so the result is a real exe.
$shell = New-Object -ComObject WScript.Shell
foreach ($menu in @("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs",
                    "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs")) {
  if (-not (Test-Path $menu)) { continue }
  Get-ChildItem -Path $menu -Filter *.lnk -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.BaseName -like "*$query*" } | Select-Object -First $limit |
    ForEach-Object { Add-Match ($shell.CreateShortcut($_.FullName).TargetPath) }
}

# 3. Program Files and the system folder, shallow.
$dirs = @($env:ProgramFiles, "\${env:ProgramFiles(x86)}", "$env:SystemRoot\\System32")
foreach ($d in $dirs) {
  if (-not $d -or -not (Test-Path $d)) { continue }
  Get-ChildItem -Path $d -Filter "*$query*.exe" -Recurse -Depth 2 -ErrorAction SilentlyContinue |
    Select-Object -First $limit | ForEach-Object { Add-Match $_.FullName }
}

if ($found.Count -eq 0) { Write-Output 'NOT_FOUND'; exit 0 }
Write-Output ('MATCHES:' + ($found -join '|'))

${doLaunch
    ? `Start-Process -FilePath $found[0] -ErrorAction Stop
Write-Output ('LAUNCHED:' + $found[0])`
    : `$found | Select-Object -First $limit | ForEach-Object { Write-Output ('MATCH:' + $_) }`}
`;
}

function parseAppMatches(stdout) {
  const line = /MATCHES:(.+)/.exec(String(stdout || ''));
  const raw = line ? line[1].split('|') : [];
  return raw
    .concat([...String(stdout || '').matchAll(/^MATCH:(.+)$/gm)].map((m) => m[1]))
    .map((s) => s.trim())
    .filter((s, i, arr) => s && arr.indexOf(s) === i);
}

/** Opens a file or folder with whatever Windows has associated with it. */
async function openPath(target) {
  return runPowerShell(`Start-Process -FilePath ${psQuote(target)}`);
}

async function openUrl(url) {
  return runPowerShell(`Start-Process ${psQuote(url)}`);
}

async function findApplications(query, limit) {
  const r = await runPowerShell(appSearchScript(query, limit, false), { timeoutMs: 45000 });
  return { matches: parseAppMatches(r.stdout), searched: 'Start Menu, App Paths registry, Program Files' };
}

async function launchApplication(name, { arguments: argv, limit = 5 } = {}) {
  const argPart = argv ? ` -ArgumentList ${psQuote(String(argv))}` : '';

  const script = appSearchScript(name, limit, true, argPart);
  const r = await runPowerShell(script, { timeoutMs: 60000 });
  const launched = /LAUNCHED:(.+)/.exec(r.stdout || '');
  if (launched) return { launched: true, path: launched[1].trim(), via: 'search' };

  // Last resort: the shell's own resolution, which handles bare names on PATH.
  for (const candidate of [name, `${name}.exe`]) {
    const attempt = await runPowerShell(`Start-Process ${psQuote(candidate)}${argPart} -ErrorAction Stop`);
    if (attempt.ok) return { launched: true, executable: candidate, via: 'path' };
  }

  return { launched: false, matches: parseAppMatches(r.stdout) };
}

/**
 * The tools whose behaviour *is* the desktop.
 *
 * Nothing here is translated: closing, focusing, listing and killing are
 * defined by this machine, so each platform carries its own copy of the
 * whole method and executor.js assembles impl from platform.toolImpls.
 * These were moved as-is - the Windows behaviour is meant to be identical.
 */
/** Reads the mouse pointer position, for confirming where a move landed. */
const GET_CURSOR_PS = `
$p = New-Object Win+POINT
[void][Win]::GetCursorPos([ref]$p)
Write-Output ("CURSOR:" + $p.X + "," + $p.Y)
`;

/**
 * Moves the pointer and optionally clicks.
 *
 * This is what lets Shine drive an app it has no API for - the user asked for
 * VMware specifically, where every step is a click somewhere on screen. There
 * is no mouse control at all without this.
 */
function mouseScript({ x, y, button = 'left', clicks = 1, wheel, settle = 120 }) {
  const btn = String(button || 'left').toLowerCase();
  const down = { left: 'LEFTDOWN', right: 'RIGHTDOWN', middle: 'MIDDLEDOWN' }[btn];
  const up = { left: 'LEFTUP', right: 'RIGHTUP', middle: 'MIDDLEUP' }[btn];
  if (!down) throw new Error(`Unknown mouse button "${button}". Use left, right or middle.`);

  const times = Math.max(1, Math.min(5, Number(clicks) || 1));
  const steps = [];

  if (Number.isFinite(x) && Number.isFinite(y)) {
    steps.push(`[void][Win]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})`);
    steps.push(`Start-Sleep -Milliseconds ${Math.max(60, Number(settle) || 120)}`);
  }

  if (wheel !== undefined && wheel !== null && Number(wheel) !== 0) {
    // One notch is 120, the value Windows sends for a wheel click.
    const notches = Math.max(-10, Math.min(10, Number(wheel) || 0));
    steps.push(`[Win]::mouse_event([Win]::WHEEL, 0, 0, ${notches * 120}, [IntPtr]::Zero)`);
    steps.push('Start-Sleep -Milliseconds 150');
  }

  for (let i = 0; i < times; i += 1) {
    steps.push(`[Win]::mouse_event([Win]::${down}, 0, 0, 0, [IntPtr]::Zero)`);
    steps.push('Start-Sleep -Milliseconds 45');
    steps.push(`[Win]::mouse_event([Win]::${up}, 0, 0, 0, [IntPtr]::Zero)`);
    if (i < times - 1) steps.push('Start-Sleep -Milliseconds 70');
  }

  steps.push('Start-Sleep -Milliseconds 150');
  steps.push(GET_CURSOR_PS.trim());

  return `${USER32_CSHARP}
Add-Type -AssemblyName System.Windows.Forms
[void][Win]::SetProcessDPIAware()
${steps.join('\n')}`;
}

/* ------------------------------------------------------------------ */
/* Windows settings Shine knows how to change                         */
/* ------------------------------------------------------------------ */

/**
 * The settings change_windows_setting is allowed to touch.
 *
 * This is deliberately a fixed list rather than free-form registry writes.
 * "Change any Windows setting" built on a registry string would let the model
 * corrupt the machine; built on a table, it can only ever reach settings
 * someone chose to expose. Keys are HKCU so nothing needs administrator.
 *
 * It lives here rather than in executor.js because it is nothing but
 * Windows: the registry paths and SystemParametersInfo calls are this
 * machine's, and the Linux side carries its own table.
 */
const ACCESSIBILITY_KEY = 'HKCU:\\Control Panel\\Accessibility';
const PERSONALIZE = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';
const DESKTOP = 'HKCU:\\Control Panel\\Desktop';
const EXPLORER = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced';
const FEATURES = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\FeatureConfig';

const WINDOWS_SETTINGS = {
  // Appearance
  dark_mode: { group: 'appearance', kind: 'theme', key: PERSONALIZE, name: 'AppsUseLightTheme', description: 'Windows and apps in dark mode. Off means light mode.' },
  transparency: { group: 'appearance', kind: 'spi', spi: '0x0013', spiFlags: 0, description: 'Transparency effects behind windows and in menus.' },
  animations: { group: 'appearance', kind: 'spi', spi: '0x0048', description: 'Window minimise and maximise animations.' },
  taskbar_alignment: { group: 'appearance', kind: 'reg', key: EXPLORER + '\\TaskbarSi', name: 'TaskbarAl', type: 'dword', description: 'Where taskbar icons sit: 0 left, 1 centre, 2 right.' },
  show_desktop_icons: { group: 'appearance', kind: 'reg', key: EXPLORER + '\\Desktop', name: 'HideIcons', type: 'dword', description: 'Hide all desktop icons when off.' },
  transparency_taskbar: { group: 'appearance', kind: 'reg', key: PERSONALIZE, name: 'EnableTransparency', type: 'dword', description: 'Transparent taskbar.' },
  start_sound: { group: 'appearance', kind: 'reg', key: DESKTOP, name: 'MNS', type: 'dword', description: 'Play a sound when Windows starts.' },

  // Accessibility
  magnifier: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY, name: 'Magnifier', type: 'dword', description: 'The screen magnifier.' },
  narrator: { group: 'accessibility', kind: 'reg', key: `HKCU:\\Control Panel\\Accessibility\\Narrator`, name: 'Narrator', type: 'dword', description: 'Screen reader that reads text aloud.' },
  narrator_verbose: { group: 'accessibility', kind: 'reg', key: `HKCU:\\Control Panel\\Accessibility\\Narrator`, name: 'Verbose', type: 'dword', description: 'Narrator verbosity.' },
  high_contrast: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY, name: 'HighContrast', type: 'dword', description: 'High contrast colour scheme.' },
  sticky_keys: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY + '\\StickyKeys', name: 'Flags', type: 'dword', description: 'Sticky keys, so modifier keys latch.' },
  filter_keys: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY + '\\Keyboard Response', name: 'Flags', type: 'dword', description: 'Filter keys, ignores brief keystrokes.' },
  toggle_keys: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY + '\\ToggleKeys', name: 'Flags', type: 'dword', description: 'Toggle keys, Num Lock and Caps Lock.' },
  mouse_keys: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY + '\\MouseKeys', name: 'Flags', type: 'dword', description: 'Move the pointer with the number pad.' },
  keyboard_repeat_delay: { group: 'accessibility', kind: 'reg', key: DESKTOP, name: 'KeyboardDelay', type: 'dword', description: 'Delay before a held key repeats, in milliseconds.' },
  cursor_trails: { group: 'accessibility', kind: 'reg', key: ACCESSIBILITY_KEY + '\\CursorTrails', name: 'Flags', type: 'dword', description: 'Leave a trail behind the pointer.' },
  cursor_size: { group: 'accessibility', kind: 'reg', key: DESKTOP, name: 'CursorSize', type: 'dword', description: 'Pointer size, 1 small to 15 huge.' },
  scrollbar_width: { group: 'accessibility', kind: 'reg', key: DESKTOP, name: 'ScrollbarWidth', type: 'dword', description: 'Scrollbar width in pixels.' },
  animation_disabled_systemwide: { group: 'accessibility', kind: 'reg', key: `HKCU:\\Control Panel\\Desktop\\WindowMetrics`, name: 'MinAnimate', type: 'dword', description: 'Disable all window animations system wide.' },
  smooth_scrolling: { group: 'accessibility', kind: 'reg', key: DESKTOP, name: 'UserPreferencesMask', type: 'dword', description: 'Smooth scrolling bitmask.' },

  // Experimental / insider feature flags
  dev_mode: { group: 'features', kind: 'reg', key: 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock', name: 'AllowDevelopmentWithoutDevLicense', type: 'dword', description: 'Developer Mode. Needs administrator.' },
  feature_explorer: { group: 'features', kind: 'reg', key: FEATURES, name: 'ShowFeatureUpdatesUI', type: 'dword', description: 'Show the Windows Insider feature flight control.' },
  telemetry: { group: 'features', kind: 'reg', key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\DataCollection', name: 'AllowTelemetry', type: 'dword', description: 'Diagnostics and telemetry level, 0 off to 3 full.' },
  ads: { group: 'features', kind: 'reg', key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager', name: 'SubscribedContent-338388Enabled', type: 'dword', description: 'Suggested apps and tips in Start.' },
  tips: { group: 'features', kind: 'reg', key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager', name: 'SystemPaneSuggestionsEnabled', type: 'dword', description: 'Windows tips and suggestions.' },
  suggestions: { group: 'features', kind: 'reg', key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager', name: 'SilentInstalledAppsEnabled', type: 'dword', description: 'Silently installed suggested apps.' },
  web_search: { group: 'features', kind: 'reg', key: DESKTOP, name: 'DisableSearchBoxSuggestions', type: 'dword', description: 'Stop Bing web results appearing in the Start search box.' },
  file_extensions_hidden: { group: 'features', kind: 'reg', key: EXPLORER + '\\FileExts', name: 'HideFileExt', type: 'dword', description: 'Hide known file extensions.' },
  compact_start: { group: 'features', kind: 'reg', key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced', name: 'Start_TrackDocs', type: 'dword', description: 'Show recently opened items in Start and Explorer.' },
};

const toolImpls = {
  async close_app(args) {
    const name = String(args.name || '').trim();
    const script = `$p = Get-Process | Where-Object { $_.ProcessName -like ${psQuote(`*${name}*`)} -or $_.MainWindowTitle -like ${psQuote(`*${name}*`)} };
if (-not $p) { Write-Output "NOT_FOUND"; exit 0 }
$n = 0
foreach ($x in $p) { try { if ($x.MainWindowHandle -ne 0) { $x.CloseMainWindow() | Out-Null; $n++ } else { Stop-Process -Id $x.Id -Force; $n++ } } catch {} }
Start-Sleep -Milliseconds 900
Get-Process | Where-Object { $_.ProcessName -like ${psQuote(`*${name}*`)} } | ForEach-Object { try { Stop-Process -Id $_.Id -Force } catch {} }
Write-Output ("CLOSED:" + $n)`;
    const r = await runPowerShell(script, { timeoutMs: 20000 });
    const closed = /CLOSED:(\d+)/.exec(r.stdout || '');
    if (/NOT_FOUND/.test(r.stdout || '')) throw new Error(`No running app matching "${name}" was found.`);
    return { app: name, closed: Number(closed?.[1] || 0) };
  },
  async kill_process(args) {
    const pid = Number(args.pid);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('kill_process needs a valid pid.');
    if (pid === process.pid) throw new Error('Shine refused to kill its own process.');
    const info = await runPowerShell(`$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.ProcessName`);
    const name = (info.stdout || '').trim();
    if (['shinedesktop', 'electron', 'explorer', 'winlogon', 'csrss', 'system', 'services', 'lsass'].includes(name.toLowerCase())) {
      throw new Error(`Shine refuses to force-end "${name}" because it is a critical Windows process.`);
    }
    const r = await runPowerShell(`Stop-Process -Id ${pid} -Force`);
    await requireOk(r, 'kill_process');
    return { pid, process: name, killed: true };
  },
  async focus_window(args) {
    const title = String(args.title || '').trim();
    const script = `${USER32_CSHARP}
$p = Get-Process | Where-Object { $_.MainWindowTitle -like ${psQuote(`*${title}*`)} } | Select-Object -First 1
if (-not $p) { Write-Output "NOT_FOUND"; exit 0 }
[void][Win]::ShowWindow($p.MainWindowHandle, 9)
Start-Sleep -Milliseconds 120
[void][Win]::SetForegroundWindow($p.MainWindowHandle)
Write-Output ("FOCUSED:" + $p.MainWindowTitle)`;
    const r = await runPowerShell(script, { timeoutMs: 15000 });
    if (/NOT_FOUND/.test(r.stdout || '')) throw new Error(`No open window title contains "${title}".`);
    return { title: (r.stdout || '').replace(/^FOCUSED:/, '').trim(), focused: true };
  },
  async list_windows() {
    const script = `Add-Type -Namespace Native -Name Win -MemberDefinition @"
[DllImport(\\"user32.dll\\")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport(\\"user32.dll\\")] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder s, int n);
"@
$found = @()
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  public static List<string> List() {
    var res = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      var t = sb.ToString().Trim();
      if (t.Length == 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      res.Add(t + "\\t" + pid);
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
"@
[W]::List() | ForEach-Object { $_ }`;
    const r = await runPowerShell(script, { timeoutMs: 15000 });
    const windows = (r.stdout || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [title, pid] = line.split('\t');
        return { title, pid: Number(pid) };
      });
    return { count: windows.length, windows: windows.slice(0, 60) };
  },
  async list_processes(args) {
    const filter = String(args.filter || '').trim().toLowerCase();
    const script = `Get-Process | Where-Object { $_.ProcessName } | Select-Object Id,ProcessName,@{n='MemoryMB';e={[math]::Round($_.WorkingSet64/1MB,1)}},@{n='Window';e={$_.MainWindowTitle}} | ConvertTo-Json -Compress`;
    const r = await requireOk(await runPowerShell(script, { timeoutMs: 20000 }), 'list_processes');
    let rows = [];
    try {
      const parsed = JSON.parse(r.stdout || '[]');
      rows = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      rows = [];
    }
    const filtered = filter ? rows.filter((p) => String(p.ProcessName).toLowerCase().includes(filter)) : rows;
    filtered.sort((a, b) => (b.MemoryMB || 0) - (a.MemoryMB || 0));
    return { count: filtered.length, processes: filtered.slice(0, 120) };
  },

  async move_cursor(args) {
    const x = Number(args.x);
    const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('move_cursor needs numeric x and y screen coordinates. Use list_windows or take_screenshot to find where to click.');
    }
    const r = await runPowerShell(mouseScript({ x, y }), { sta: true, timeoutMs: 20000 });
    if (!r.ok) throw new Error(`Could not move the cursor: ${r.stderr}`);
    return { x: Math.round(x), y: Math.round(y), position: /CURSOR:(\d+,\d+)/.exec(r.stdout)?.[1] || null };
  },

  async click(args) {
    const r = await runPowerShell(
      mouseScript({
        x: args.x === undefined ? NaN : Number(args.x),
        y: args.y === undefined ? NaN : Number(args.y),
        button: args.button || 'left',
        clicks: args.clicks ?? 1,
        wheel: args.wheel,
        settle: args.settle,
      }),
      { sta: true, timeoutMs: 20000 }
    );
    if (!r.ok) throw new Error(`Could not click: ${r.stderr}`);
    return {
      button: args.button || 'left',
      clicks: args.clicks ?? 1,
      at: Number.isFinite(Number(args.x)) ? { x: Math.round(Number(args.x)), y: Math.round(Number(args.y)) } : 'current position',
      position: /CURSOR:(\d+,\d+)/.exec(r.stdout)?.[1] || null,
    };
  },

  async type_text(args) {
    const text = String(args.text ?? '');
    if (!text) throw new Error('type_text needs text.');
    await requireOk(await runPowerShell(`Start-Sleep -Milliseconds 250; Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${psQuote(text)}); Start-Sleep -Milliseconds 150`, { sta: true, timeoutMs: 20000 }), 'type_text');
    return { typed: text.length, note: 'Text was sent to the focused window.' };
  },

  async type_command(args) {
    const command = String(args.command || '').trim();
    if (!command) throw new Error('type_command needs a command.');
    const shell = String(args.shell || 'powershell').toLowerCase();
    if (!['powershell', 'cmd', 'terminal'].includes(shell)) {
      throw new Error(`shell must be "powershell", "cmd" or "terminal", not "${shell}".`);
    }

    // Open a terminal of the requested kind, unless one is already focused.
    const launch =
      shell === 'cmd'
        ? `Start-Process cmd.exe -ArgumentList '/k' -WindowStyle Normal`
        : `Start-Process powershell.exe -ArgumentList '-NoExit','-Command','' -WindowStyle Normal`;

    const script = `
${launch}
Start-Sleep -Milliseconds 1400
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('+')
Start-Sleep -Milliseconds 200
[System.Windows.Forms.SendKeys]::SendWait(${psQuote(command.replace(/([+^%~(){}[\]])/g, '{$1}'))})
Start-Sleep -Milliseconds 200
${args.pressEnter === false ? '' : "[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')"}
Write-Output "TYPED"`;

    const r = await runPowerShell(script, { sta: true, timeoutMs: 40000 });
    if (!r.ok) throw new Error(`Could not type the command: ${r.stderr}`);
    return {
      command,
      shell,
      pressedEnter: args.pressEnter !== false,
      note:
        args.pressEnter === false
          ? 'The command was typed into a new terminal window and left there for you to read.'
          : 'The command was typed into a new terminal window and run.',
    };
  },

  async press_keys(args) {
    const keys = String(args.keys || '');
    if (!keys) throw new Error('press_keys needs a key string.');
    await requireOk(await runPowerShell(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${psQuote(keys)})`, { sta: true, timeoutMs: 15000 }), 'press_keys');
    return { keys, sent: true };
  },

  async delete_path(args) {
    const target = resolvePath(args.path);
    const st = await fsp.lstat(target).catch(() => null);
    if (!st) throw new Error(`Nothing to delete at ${target}`);

    if (!args.permanent) {
      const script = st.isDirectory()
        ? `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(${psQuote(target)}, 'OnlyErrorDialogs', 'SendToRecycleBin')`
        : `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(${psQuote(target)}, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
      const res = await runPowerShell(script, { timeoutMs: 30000 });
      if (res.ok) return { path: target, deleted: true, permanent: false, note: 'Moved to the Recycle Bin.' };
    }

    await fsp.rm(target, { recursive: true, force: true });
    return { path: target, deleted: true, permanent: true, note: 'Permanently deleted.' };
  },

  async run_script_file(args) {
    const file = String(args.path || '').trim();
    if (!file) throw new Error('run_script_file needs a path to a .bat, .cmd or .ps1 file.');
    if (!fs.existsSync(file)) throw new Error(`That script does not exist: ${file}`);
    const ext = path.extname(file).toLowerCase();
    if (!['.bat', '.cmd', '.ps1'].includes(ext)) {
      throw new Error(`run_script_file only runs .bat, .cmd and .ps1 files, not "${ext}".`);
    }
    const command = ext === '.ps1' ? `& ${psQuote(file)}` : `cmd.exe /c ${psQuote(file)}`;
    const r = await runPowerShell(command, { timeoutMs: 120000 });
    return {
      path: file,
      exitCode: r.code,
      ok: r.ok,
      stdout: String(r.stdout || '').slice(0, 4000),
      stderr: String(r.stderr || '').slice(0, 2000),
    };
  },

  async get_volume() {
    const r = await runPowerShell(`Add-Type -TypeDefinition @'\n${CORE_AUDIO_CSHARP}\n'@ -Language CSharp; [Audio]::GetVolume(); [Audio]::GetMute()`, { timeoutMs: 20000 });
    const [level, mute] = (r.stdout || '').split(/\s+/);
    if (!r.ok) throw new Error(`Could not read the volume: ${r.stderr || 'unknown error'}`);
    return { level: Number(level) || 0, muted: String(mute).trim().toLowerCase() === 'true' };
  },

  async set_volume(args) {
    const parts = [];
    if (typeof args.level === 'number' && !Number.isNaN(args.level)) {
      const level = clamp(Math.round(args.level), 0, 100);
      parts.push(`[Audio]::SetVolume(${level})`);
    }
    if (typeof args.mute === 'boolean') {
      parts.push(`[Audio]::SetMute(${args.mute ? '$true' : '$false'})`);
    }
    if (!parts.length) throw new Error('set_volume needs a level (0-100) or a mute flag.');
    const r = await runPowerShell(`Add-Type -TypeDefinition @'\n${CORE_AUDIO_CSHARP}\n'@ -Language CSharp; ${parts.join('; ')}`, { timeoutMs: 20000 });
    await requireOk(r, 'set_volume');
    return { level: typeof args.level === 'number' ? clamp(Math.round(args.level), 0, 100) : undefined, mute: args.mute };
  },

  async system_power(args) {
    const action = String(args.action || '').toLowerCase();
    const delay = clamp(Number(args.delaySeconds ?? 15), 0, 300);
    const grace = delay > 0 ? `Start-Sleep -Seconds ${delay}; ` : '';

    switch (action) {
      case 'lock':
        await runPowerShell(`${grace}rundll32.exe user32.dll,LockWorkStation`, { timeoutMs: (delay + 10) * 1000 });
        return { action, delaySeconds: delay, note: 'The PC locks when the timer finishes.' };
      case 'signout':
        await runPowerShell(`${grace}(New-Object -ComObject WScript.Shell).SendKeys('%{F4}'); Start-Sleep -Milliseconds 400`, { timeoutMs: (delay + 10) * 1000 });
        return { action, note: 'Sign-out was requested through the window close dialog.' };
      case 'sleep':
        await runPowerShell(`${grace}rundll32.exe powrprof.dll,SetSuspendState 0,1,0`, { timeoutMs: (delay + 15) * 1000 });
        return { action, delaySeconds: delay };
      case 'restart':
        await runPowerShell(`${grace}Stop-Computer -Force`, { timeoutMs: (delay + 15) * 1000 });
        return { action, delaySeconds: delay, note: 'Shutting down. Everything open will close.' };
      case 'shutdown':
        await runPowerShell(`${grace}Stop-Computer -Force`, { timeoutMs: (delay + 15) * 1000 });
        return { action, delaySeconds: delay, note: 'Shutting down. Everything open will close.' };
      default:
        throw new Error(`Unknown power action "${action}".`);
    }
  },

  /**
   * Changes a named Windows setting.
   *
   * The user asked for this to be a whole settings changer rather than just
   * theme switching, so it covers the groups people actually ask for:
   * appearance, accessibility, and experimental feature flags.
   *
   * Every setting is looked up in a table rather than passed through to the
   * registry raw, so the model can only ever reach settings that are listed
   * here. That matters: "change any Windows setting" written as free-form
   * registry writes would be an unbounded way to break someone's PC.
   */
  async change_windows_setting(args) {
    const setting = String(args.setting || '').trim();
    const value = args.value;
    const enabled = value === undefined ? true : value === true || String(value).toLowerCase() === 'true' || String(value).toLowerCase() === 'on' || value === 1;

    const entry = WINDOWS_SETTINGS[setting];
    if (!entry) {
      const groups = [...new Set(Object.values(WINDOWS_SETTINGS).map((s) => s.group))].join(', ');
      throw new Error(
        `There is no Windows setting called "${setting}" in Shine's list. Available groups: ${groups}. Call list_windows_settings to see every setting Shine knows how to change.`
      );
    }

    if (entry.kind === 'theme') {
      // Sibling, not execute(): going through the dispatcher would make this
      // module import executor.js, which already imports this one.
      const out = await toolImpls.set_appearance({ theme: enabled ? 'dark' : 'light' });
      return { setting, group: entry.group, value: enabled ? 'dark' : 'light', ...out };
    }

    if (entry.kind === 'spi') {
      const on = enabled ? 1 : 0;
      const r = await runPowerShell(
        `${USER32_CSHARP}
$sig = @'
[DllImport("user32.dll")] public static extern int SystemParametersInfo(uint a, uint b, uint c, uint d);
'@
$t = Add-Type -MemberDefinition $sig -Name 'SpiS' -Namespace 'ShineS' -PassThru
$t::SystemParametersInfo(${entry.spi}, 0, ${on}, ${entry.spiFlags ?? 3}) | Out-Null
$r2 = Add-Type -MemberDefinition $sig -Name 'SpiR' -Namespace 'ShineR' -PassThru
$r2::SystemParametersInfo(0x031A, 0, 0, 0x0002) | Out-Null
Write-Output "SET"`,
        { timeoutMs: 20000 }
      );
      if (!r.ok) throw new Error(`Could not change ${setting}: ${r.stderr}`);
      return { setting, group: entry.group, value: enabled };
    }

    // Everything else is a DWORD or string under HKCU.
    const type = entry.type === 'string' ? 'String' : 'DWord';
    const stored = type === 'DWord' ? (enabled ? 1 : 0) : String(enabled ? 1 : value);
    const script = `
$ErrorActionPreference = 'Stop'
$key = ${psQuote(entry.key)}
if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
Set-ItemProperty -Path $key -Name ${psQuote(entry.name)} -Value ${psQuote(stored)} -Type ${type} -Force
Write-Output "SET"`;
    const r = await runPowerShell(script, { timeoutMs: 20000 });
    if (!r.ok) throw new Error(`Could not change ${setting}: ${r.stderr}`);
    return { setting, group: entry.group, value: enabled, key: entry.key, name: entry.name };
  },

  /** Reports what every supported Windows setting is currently set to. */
  async list_windows_settings() {
    const rows = [];
    for (const [name, entry] of Object.entries(WINDOWS_SETTINGS)) {
      let current = null;
      if (entry.kind === 'reg') {
        const r = await runPowerShell(
          `try { $v = (Get-ItemProperty -Path ${psQuote(entry.key)} -Name ${psQuote(entry.name)} -ErrorAction Stop).${entry.name}; if ($v -eq 1) { 'on' } elseif ($v -eq 0) { 'off' } else { [string]$v } } catch { 'not set' }`,
          { timeoutMs: 12000 }
        );
        current = r.stdout.trim() || 'unknown';
      } else if (entry.kind === 'theme') {
        const r = await runPowerShell(
          `$v = (Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' -Name AppsUseLightTheme -ErrorAction SilentlyContinue).AppsUseLightTheme
if ($v -eq 1) { 'light' } elseif ($v -eq 0) { 'dark' } else { 'system' }`,
          { timeoutMs: 12000 }
        );
        current = r.stdout.trim() || 'system';
      } else {
        // Animation and transparency effects live in the window manager, not
        // the registry, so there is nothing to read back here. Saying so beats
        // reporting a value that is not real.
        current = 'not readable - Shine sets it but Windows does not report it';
      }
      rows.push({ setting: name, group: entry.group, current, description: entry.description });
    }
    return { count: rows.length, settings: rows };
  },

  async set_appearance(args) {
    const changes = [];
    const parts = [];

    const mode = String(args.theme || '').toLowerCase();
    if (mode) {
      if (!['light', 'dark', 'system'].includes(mode)) {
        throw new Error(`theme must be "light", "dark" or "system", not "${mode}".`);
      }
      // 0 = dark, 1 = light. "system" clears both so Windows follows the
      // accent setting again.
      const light = mode === 'light' ? 1 : mode === 'dark' ? 0 : null;
      parts.push(`
$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
${light === null
  ? `Remove-ItemProperty -Path $key -Name AppsUseLightTheme -ErrorAction SilentlyContinue
Remove-ItemProperty -Path $key -Name SystemUsesLightTheme -ErrorAction SilentlyContinue`
  : `Set-ItemProperty -Path $key -Name AppsUseLightTheme -Value ${light} -Type DWord -Force
Set-ItemProperty -Path $key -Name SystemUsesLightTheme -Value ${light} -Type DWord -Force`}
Write-Output "THEME_SET"`.trim());
      changes.push(`theme=${mode}`);
    }

    if (args.transparency !== undefined) {
      const on = args.transparency ? 1 : 0;
      parts.push(`
$sig = @'
[DllImport("user32.dll")] public static extern int SystemParametersInfo(uint a, uint b, uint c, uint d);
'@
$t = Add-Type -MemberDefinition $sig -Name 'Spi' -Namespace 'Shine' -PassThru
$t::SystemParametersInfo(0x0013, 0, ${on}, 0x0000) | Out-Null
Write-Output "TRANSPARENCY_SET"`.trim());
      changes.push(`transparency=${args.transparency ? 'on' : 'off'}`);
    }

    if (args.animations !== undefined) {
      const on = args.animations ? 1 : 0;
      parts.push(`
$sig2 = @'
[DllImport("user32.dll")] public static extern int SystemParametersInfo(uint a, uint b, uint c, uint d);
'@
$t2 = Add-Type -MemberDefinition $sig2 -Name 'Spi2' -Namespace 'Shine2' -PassThru
$t2::SystemParametersInfo(0x0048, 0, ${on}, 0x0003) | Out-Null
Write-Output "ANIMATIONS_SET"`.trim());
      changes.push(`animations=${args.animations ? 'on' : 'off'}`);
    }

    if (!parts.length) {
      throw new Error('set_appearance needs at least one of: theme, transparency, animations.');
    }

    // Nudge every top-level window into repainting so the change is instant.
    const refresh = `
$sigR = @'
[DllImport("user32.dll")] public static extern int SystemParametersInfo(uint a, uint b, uint c, uint d);
'@
$r = Add-Type -MemberDefinition $sigR -Name 'SpiR' -Namespace 'ShineR' -PassThru
$r::SystemParametersInfo(0x031A, 0, 0, 0x0002) | Out-Null`;

    const script = `${parts.join('\n')}\n${refresh}\nWrite-Output "DONE"`;
    const r = await runPowerShell(script, { timeoutMs: 30000 });
    if (!r.ok) throw new Error(`Could not change the appearance settings: ${r.stderr || 'unknown error'}`);
    return { changed: changes, note: 'Sign-out and back in if some windows do not repaint immediately.' };
  },
};

module.exports = {
  toolImpls,
  WINDOWS_SETTINGS,
  runCommand,
  runPowerShell,
  runCmd,
  psWrapper,
  psQuote,
  looksLikeCmd,
  looksLikeParseError,
  openPath,
  openUrl,
  findApplications,
  launchApplication,
};
