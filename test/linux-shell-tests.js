'use strict';

/**
 * The Linux shell bridge.
 *
 * These run on a Windows machine, where none of the code under test will
 * actually execute - which is the point. Everything asserted here is either a
 * pure function (the wrapper text, the quoting, the shell choice) or a value
 * runCommand() reports identically whether or not a POSIX shell exists. That
 * keeps the suite meaningful without a Linux box; the real thing gets
 * exercised when the app is dual-booted, and until then this is what pins the
 * contract.
 *
 * Run with: node test/linux-shell-tests.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const linux = require('../src/main/agent/platform/linux');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

section('Linux: the script wrapper');

{
  const plain = linux.shWrapper('echo hi');
  check('failure is made terminating', plain.includes('set -e'), JSON.stringify(plain));
  check('the command runs last', plain.trim().endsWith('echo hi'), JSON.stringify(plain));
  check('pipefail stays out by default', !plain.includes('pipefail'), JSON.stringify(plain));

  const piped = linux.shWrapper('a | b', { pipefail: true });
  check('pipefail is opted into when asked', piped.includes('set -o pipefail'), JSON.stringify(piped));
  check('the command still runs last under pipefail', piped.trim().endsWith('a | b'), JSON.stringify(piped));

  // dash is /bin/sh on Debian and Ubuntu, and it rejects pipefail outright
  // with "Illegal option -o pipefail" - which would kill every command
  // before it ran. This is the assertion that keeps that mistake out.
  const sh = linux.shWrapper('echo hi', { pipefail: false });
  check('the sh wrapper never carries pipefail', !sh.includes('pipefail'), JSON.stringify(sh));

  const multi = linux.shWrapper('false; echo ok');
  check('a multi-line command is passed through untouched', multi.endsWith('false; echo ok'), JSON.stringify(multi));
}

section('Linux: quoting');

{
  check('a plain word is quoted', linux.shellQuote('hello') === "'hello'", linux.shellQuote('hello'));
  check('spaces stay inside the quotes', linux.shellQuote('a b') === "'a b'", linux.shellQuote('a b'));

  // The POSIX way to put an apostrophe inside single quotes is to close the
  // quote, escape it, and reopen: 'it'\''s'. Getting this wrong silently
  // truncates the argument at the first quote, which is how a path like
  // C:\Users\O'Brien would turn into a wrong-path error.
  const escaped = linux.shellQuote("it's");
  check("a single quote is escaped the POSIX way", escaped === "'it'\\''s'", escaped);

  check('a dollar sign cannot expand', linux.shellQuote('$HOME') === "'$HOME'", linux.shellQuote('$HOME'));
  check('a backtick cannot run a command', linux.shellQuote('`id`') === "'`id`'", linux.shellQuote('`id`'));
  check('an empty value still quotes', linux.shellQuote('') === "''", JSON.stringify(linux.shellQuote('')));
}

section('Linux: shell choice');

{
  const sh = linux.pickShell('sh');
  check('sh is honoured', sh.name === 'sh' && sh.pipefail === false, JSON.stringify(sh));

  const bash = linux.pickShell('bash');
  check('bash is honoured', bash.name === 'bash' && bash.pipefail === true, JSON.stringify(bash));

  check('nothing asked for means bash', linux.pickShell().name === 'bash', JSON.stringify(linux.pickShell()));
  check('an empty shell means bash', linux.pickShell('').name === 'bash');
  check('a Windows shell name falls back instead of failing', linux.pickShell('powershell').name === 'bash');
  check('an unrecognised shell falls back instead of failing', linux.pickShell('fish').name === 'bash');
}

(async () => {
  section('Linux: finding applications');

  // A menu directory built here rather than the real one. .desktop entries are
  // plain text, so the whole search can be pinned without a desktop installed
  // and without hoping the machine under the test has Firefox on it.
  const menu = fs.mkdtempSync(path.join(os.tmpdir(), 'shine-menu-'));
  const write = (name, body) => fs.writeFileSync(path.join(menu, name), body);
  write('firefox.desktop', ['[Desktop Entry]', 'Type=Application', 'Name=Firefox', 'Exec=firefox %u', ''].join('\n'));
  write(
    'org.gnome.TextEditor.desktop',
    ['[Desktop Entry]', 'Type=Application', 'Name=Text Editor', 'Exec=gnome-text-editor %F', ''].join('\n')
  );
  write('x-hidden.desktop', ['[Desktop Entry]', 'Type=Application', 'Name=Hidden App', 'Exec=hidden', 'Hidden=true', ''].join('\n'));
  // Type=Link with an Exec present, so only the Type rule can reject it.
  write('x-link.desktop', ['[Desktop Entry]', 'Type=Link', 'Name=A Link', 'Exec=should-not-run', 'URL=https://example.com', ''].join('\n'));

  const byName = await linux.findApplications('firefox', { dirs: [menu] });
  check('a name is found', byName.matches.length === 1, JSON.stringify(byName));
  check('the Exec line is what comes back', byName.matches[0] === 'firefox %u', byName.matches[0]);

  const byLabel = await linux.findApplications('text editor', { dirs: [menu] });
  check('the label inside the file matches', byLabel.matches.length === 1, JSON.stringify(byLabel));

  const byFile = await linux.findApplications('org.gnome', { dirs: [menu] });
  check('the file name matches too', byFile.matches.length === 1, JSON.stringify(byFile));

  const hidden = await linux.findApplications('hidden', { dirs: [menu] });
  check('a hidden entry is not offered', hidden.matches.length === 0, JSON.stringify(hidden));

  const link = await linux.findApplications('a link', { dirs: [menu] });
  check('a non-application entry is not offered', link.matches.length === 0, JSON.stringify(link));

  const cased = await linux.findApplications('FIREFOX', { dirs: [menu] });
  check('the match ignores case', cased.matches.length === 1, JSON.stringify(cased));

  const limited = await linux.findApplications('e', { dirs: [menu], limit: 1 });
  check('the limit is respected', limited.matches.length === 1, JSON.stringify(limited));

  const nowhere = await linux.findApplications('nothing here', { dirs: [menu] });
  check('no match comes back empty rather than throwing', nowhere.matches.length === 0, JSON.stringify(nowhere));
  check(
    'the search says where it looked',
    typeof nowhere.searched === 'string' && nowhere.searched.length > 0,
    nowhere.searched
  );
  check(
    'the usual menu directories are the default',
    linux.APP_DIRS.length >= 2 && linux.APP_DIRS.some((d) => d.includes('applications')),
    JSON.stringify(linux.APP_DIRS)
  );

  section('Linux: starting a program');

  check('%f is dropped', linux.stripFieldCodes('/usr/bin/app %f') === '/usr/bin/app', linux.stripFieldCodes('/usr/bin/app %f'));
  check('%u is dropped', linux.stripFieldCodes('app %u') === 'app', linux.stripFieldCodes('app %u'));
  check(
    'several field codes go at once',
    linux.stripFieldCodes('app %f %F %u') === 'app',
    linux.stripFieldCodes('app %f %F %u')
  );
  check(
    'real arguments are left alone',
    linux.stripFieldCodes('app --new-window') === 'app --new-window',
    linux.stripFieldCodes('app --new-window')
  );

  check('the first word is taken bare', linux.firstToken('/usr/bin/app --flag') === '/usr/bin/app', linux.firstToken('/usr/bin/app --flag'));
  check('quotes are resolved rather than kept', linux.firstToken("'my app' --flag") === 'my app', linux.firstToken("'my app' --flag"));
  check('a bare name still yields', linux.firstToken('htop') === 'htop');

  const miss = await linux.launchApplication('shine-no-such-app-anywhere', { dirs: [menu] });
  check('a launch with nothing to find reports failure', miss.launched === false, JSON.stringify(miss));
  check('the failed launch still lists what it found', Array.isArray(miss.matches), JSON.stringify(miss));

  fs.rmSync(menu, { recursive: true, force: true });

  section('Linux: the desktop tools');

  check(
    'all five desktop tools are provided',
    ['close_app', 'kill_process', 'focus_window', 'list_windows', 'list_processes'].every(
      (k) => typeof linux.toolImpls[k] === 'function'
    ),
    Object.keys(linux.toolImpls).join(',')
  );

  section('Linux: reading the process table');

  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'shine-proc-'));
  fs.mkdirSync(path.join(proc, '101'));
  fs.writeFileSync(path.join(proc, '101', 'comm'), 'mytool');
  fs.writeFileSync(path.join(proc, '101', 'cmdline'), 'mytool\0--flag');
  // Symlink creation needs privileges on Windows, and procName falls back to
  // comm when it is refused - so both paths end at the same name and the
  // assertion holds either way.
  try {
    fs.symlinkSync('/usr/bin/mytool', path.join(proc, '101', 'exe'));
  } catch {
    /* no symlinks here; comm answers instead */
  }

  fs.mkdirSync(path.join(proc, '102'));
  fs.writeFileSync(path.join(proc, '102', 'comm'), 'kthreadd');
  fs.writeFileSync(path.join(proc, '102', 'cmdline'), ''); // a kernel thread says nothing

  check('a process name is read', linux.procName(101, proc) === 'mytool', linux.procName(101, proc));
  check('a process with no exe link still names itself', linux.procName(102, proc) === 'kthreadd', linux.procName(102, proc));
  check('a process that is gone has no name', linux.procName(999999, proc) === '');

  const table = linux
    .processNames(proc)
    .map((p) => p.pid)
    .sort((a, b) => a - b);
  check('every process in the table is listed', JSON.stringify(table) === '[101,102]', JSON.stringify(table));

  check('a named critical process is protected', linux.isProtected(101, 'systemd', proc) === true);
  check('a kernel thread is protected by its empty cmdline', linux.isProtected(102, 'kthreadd', proc) === true);
  check('an ordinary process is not protected', linux.isProtected(101, 'mytool', proc) === false);
  check('an unreadable process is left for the kill to reject', linux.isProtected(999999, '', proc) === false);
  fs.rmSync(proc, { recursive: true, force: true });

  const psRows = linux.parsePsRss('  123     45678\n   456\t900\nnot a row\n\n');
  check('a pid and its kilobytes are read', JSON.stringify(psRows) === '[{"pid":123,"kb":45678},{"pid":456,"kb":900}]', JSON.stringify(psRows));
  check('junk rows are skipped', psRows.length === 2, JSON.stringify(psRows));
  check('no output parses to no rows', linux.parsePsRss('').length === 0);

  section('Linux: why a window listing failed');

  const savedWayland = process.env.WAYLAND_DISPLAY;
  const savedType = process.env.XDG_SESSION_TYPE;
  delete process.env.WAYLAND_DISPLAY;
  delete process.env.XDG_SESSION_TYPE;
  check('an ordinary session is not read as Wayland', linux.isWayland() === false);
  process.env.XDG_SESSION_TYPE = 'wayland';
  check('a Wayland session is recognised', linux.isWayland() === true);
  delete process.env.XDG_SESSION_TYPE;
  process.env.WAYLAND_DISPLAY = 'wayland-0';
  check('a Wayland display is recognised', linux.isWayland() === true);
  if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY;
  else process.env.WAYLAND_DISPLAY = savedWayland;
  if (savedType === undefined) delete process.env.XDG_SESSION_TYPE;
  else process.env.XDG_SESSION_TYPE = savedType;

  const missingTool = linux.windowsUnavailable({ reason: 'xdotool' });
  check('a missing xdotool says how to install it', /apt install xdotool|dnf install xdotool/.test(missingTool), missingTool);

  const onWayland = linux.windowsUnavailable({ reason: 'wayland' });
  check('a Wayland session explains it and offers a way out', /Wayland/.test(onWayland) && /Xorg/.test(onWayland), onWayland);

  const failDetail = linux.windowsUnavailable({ reason: 'failed', detail: 'Error: no display' });
  check('a failure carries the detail through', failDetail.includes('no display'), failDetail);

  section('Linux: the pointer and keyboard');

  check(
    'all five input tools are provided',
    ['move_cursor', 'click', 'type_text', 'type_command', 'press_keys'].every(
      (k) => typeof linux.toolImpls[k] === 'function'
    ),
    Object.keys(linux.toolImpls).join(',')
  );

  check('Enter is translated', JSON.stringify(linux.toXdotoolKeys('{ENTER}')) === '["Return"]', JSON.stringify(linux.toXdotoolKeys('{ENTER}')));
  check('a chord is translated', JSON.stringify(linux.toXdotoolKeys('^c')) === '["ctrl+c"]', JSON.stringify(linux.toXdotoolKeys('^c')));
  check('two modifiers are translated', JSON.stringify(linux.toXdotoolKeys('^+a')) === '["ctrl+shift+a"]', JSON.stringify(linux.toXdotoolKeys('^+a')));
  check('an xdotool spelling passes through', JSON.stringify(linux.toXdotoolKeys('ctrl+shift+t')) === '["ctrl+shift+t"]', JSON.stringify(linux.toXdotoolKeys('ctrl+shift+t')));
  check('a function key is translated', JSON.stringify(linux.toXdotoolKeys('{F5}')) === '["F5"]', JSON.stringify(linux.toXdotoolKeys('{F5}')));
  check('a literal plus survives', JSON.stringify(linux.toXdotoolKeys('{+}')) === '["+"]', JSON.stringify(linux.toXdotoolKeys('{+}')));
  // A space between them is the space key, not a separator - which is what
  // it means in SendKeys, and why {ENTER}{TAB} (no space) is how the model
  // asks for two keys with nothing between them.
  check('several keys become several keysyms', JSON.stringify(linux.toXdotoolKeys('{ENTER} {TAB}')) === '["Return","space","Tab"]', JSON.stringify(linux.toXdotoolKeys('{ENTER} {TAB}')));
  check('a space is a key rather than a separator', JSON.stringify(linux.toXdotoolKeys('a b')) === '["a","space","b"]', JSON.stringify(linux.toXdotoolKeys('a b')));
  check('nothing yields no keysyms', linux.toXdotoolKeys('').length === 0);

  check('a pointer position is read back', linux.parseMouseLocation('x=123\ny=456\nscreen=0\nwindow=1\n') === '123,456', String(linux.parseMouseLocation('x=123\ny=456\nscreen=0\nwindow=1\n')));
  check('a negative coordinate is read', linux.parseMouseLocation('x=-4\ny=7\n') === '-4,7', String(linux.parseMouseLocation('x=-4\ny=7\n')));
  check('no position reads as null', linux.parseMouseLocation('nothing here') === null);

  // These three all reject before anything is spawned, so they hold on a
  // machine with neither xdotool nor a display.
  const badMove = await linux.toolImpls.move_cursor({ x: 'left', y: 2 }).catch((e) => e);
  check('move_cursor refuses non-numeric coordinates', badMove instanceof Error && /numeric x and y/.test(badMove.message), String(badMove));

  const badClick = await linux.toolImpls.click({ button: 'weird' }).catch((e) => e);
  check('click refuses an unknown button', badClick instanceof Error && /left, right or middle/.test(badClick.message), String(badClick));

  const badShell = await linux.toolImpls.type_command({ command: 'ls', shell: 'cmd' }).catch((e) => e);
  check('type_command refuses a Windows shell name', badShell instanceof Error && /bash/.test(badShell.message), String(badShell));

  section('Linux: files, scripts, audio and power');

  check(
    'the five system tools are provided',
    ['delete_path', 'run_script_file', 'get_volume', 'set_volume', 'system_power'].every(
      (k) => typeof linux.toolImpls[k] === 'function'
    ),
    Object.keys(linux.toolImpls).join(',')
  );

  check(
    'wpctl volume and mute are read',
    JSON.stringify(linux.parseWpctlVolume('Volume: 0.70 [MUTED]\n')) === '{"level":70,"muted":true}',
    JSON.stringify(linux.parseWpctlVolume('Volume: 0.70 [MUTED]\n'))
  );
  check(
    'a boosted wpctl level still caps at 100',
    linux.parseWpctlVolume('Volume: 1.50').level === 100,
    String(linux.parseWpctlVolume('Volume: 1.50').level)
  );
  check('wpctl without a mute flag is unmuted', linux.parseWpctlVolume('Volume: 0.25').muted === false);
  check('wpctl output that is not a volume reads as null', linux.parseWpctlVolume('nope') === null);
  check(
    'pactl takes the first channel percentage',
    JSON.stringify(linux.parsePactlVolume('Volume: front-left: 45875 / 70% / -9.50 dB, front-right: 45875 / 70% / -9.50 dB')) ===
      '{"level":70,"muted":false}',
    JSON.stringify(linux.parsePactlVolume('Volume: front-left: 45875 / 70% / -9.50 dB'))
  );
  check('pactl output that is not a volume reads as null', linux.parsePactlVolume('') === null);

  // Each of these rejects before a single process is spawned, which is what
  // lets them run on a machine with neither xdotool nor a sound card.
  const gone = await linux.toolImpls
    .delete_path({ path: path.join(os.tmpdir(), 'shine-no-such-file-' + Date.now()) })
    .catch((e) => e);
  check('delete_path refuses a path that is not there', gone instanceof Error && /Nothing to delete/.test(gone.message), String(gone));

  const wrongExtPath = path.join(os.tmpdir(), 'shine-wrong-ext.txt');
  fs.writeFileSync(wrongExtPath, 'not a script');
  const wrongExt = await linux.toolImpls.run_script_file({ path: wrongExtPath }).catch((e) => e);
  fs.rmSync(wrongExtPath, { force: true });
  check('run_script_file refuses another extension', wrongExt instanceof Error && /\.sh/.test(wrongExt.message), String(wrongExt));

  const noVolumeArg = await linux.toolImpls.set_volume({}).catch((e) => e);
  check('set_volume needs a level or a mute flag', noVolumeArg instanceof Error && /level \(0-100\)/.test(noVolumeArg.message), String(noVolumeArg));

  const badPower = await linux.toolImpls.system_power({ action: 'hibernate-ish' }).catch((e) => e);
  check('system_power refuses an unknown action', badPower instanceof Error && /Unknown power action/.test(badPower.message), String(badPower));

  const missingScript = await linux.toolImpls.run_script_file({ path: path.join(os.tmpdir(), 'nope.sh') }).catch((e) => e);
  check('run_script_file refuses a missing script', missingScript instanceof Error && /does not exist/.test(missingScript.message), String(missingScript));

  section('Linux: what runCommand reports');

  // Only what runCommand() *reports* is asserted. Whether sh actually exists
  // differs between this machine and the one the code is written for, and
  // asserting on ok would make the suite pass for the wrong reason on one of
  // them.
  const res = await linux.runCommand('echo hi', { shell: 'sh' });
  check('runCommand reports the shell it used', res.shell === 'sh', res.shell);
  check('runCommand always returns an exit code', typeof res.code === 'number', JSON.stringify(res));
  check('runCommand always returns strings', typeof res.stdout === 'string' && typeof res.stderr === 'string');
  check('runCommand always reports ok as a boolean', typeof res.ok === 'boolean', JSON.stringify(res));
  check('runCommand always reports timedOut', typeof res.timedOut === 'boolean', JSON.stringify(res));

  // cmd/PowerShell classification does not exist on Linux: an && chain is
  // simply a command there, and must not be routed or retried anywhere.
  const chained = await linux.runCommand('true && echo ok', { shell: 'sh' });
  check('an && chain is simply a command', chained.shell === 'sh', chained.shell);

  section('Linux: the settings table');

  // The whole point of the table is that it is closed: a name that is not in
  // it cannot reach a schema, so "change any setting" never becomes an
  // arbitrary write. These pin the shape that property depends on.
  const settingsTable = linux.LINUX_SETTINGS;
  const rows = linux.settingRows();

  check('the table is a real list of settings', rows.length >= 24, `${rows.length} settings`);
  check('every setting has a group', rows.every((r) => Boolean(r.group)), rows.filter((r) => !r.group).map((r) => r.name).join(','));
  check('every setting has a description', rows.every((r) => (r.description || '').length > 10), rows.filter((r) => (r.description || '').length <= 10).map((r) => r.name).join(','));
  check('appearance, accessibility and desktop behaviour are all covered', ['appearance', 'accessibility', 'desktop'].every((g) => rows.some((r) => r.group === g)));
  check('names are unique', new Set(rows.map((r) => r.name)).size === rows.length);
  check('every setting points at a real schema and key', rows.every((r) => /^org\./.test(r.schema) && /^[a-z0-9-]+$/.test(r.key)), rows.filter((r) => !/^org\./.test(r.schema || '')).map((r) => r.name).join(','));
  check('only known value types', rows.every((r) => ['bool', 'enum', 'num'].includes(r.type)), [...new Set(rows.map((r) => r.type))].join(','));
  check('no setting is a free-form write', !rows.some((r) => r.type === 'string'));
  check('the settings tools are implemented on this platform', ['change_windows_setting', 'list_windows_settings', 'set_appearance'].every((n) => typeof linux.toolImpls[n] === 'function'));

  section('Linux: gsettings spelling');

  check('a boolean travels bare', linux.gsettingsLiteral({ type: 'bool' }, true) === 'true');
  check('off is bare false too', linux.gsettingsLiteral({ type: 'bool' }, false) === 'false');
  check('a boolean is never quoted, which would make it a string', !/^'/.test(linux.gsettingsLiteral({ type: 'bool' }, true)));
  check('an enum is quoted as GVariant', linux.gsettingsLiteral({ type: 'enum', on: 'prefer-dark', off: 'prefer-light' }, true) === "'prefer-dark'");
  check('a number is bare', linux.gsettingsLiteral({ type: 'num', on: 48, off: 32 }, true) === '48');
  check('switching off a resettable setting resets it', linux.gsettingsLiteral({ type: 'num', on: 48, off: 32, resetOnOff: true }, false) === null);

  const darkOn = linux.gsettingsWriteCommand([linux.writesFor(settingsTable.dark_mode, true)]);
  check('dark mode writes the modern key first', darkOn.startsWith("gsettings set 'org.gnome.desktop.interface' 'color-scheme' 'prefer-dark'"), darkOn);
  check('dark mode falls back to the older GTK theme', /2>\/dev\/null \|\|\ngsettings set 'org\.gnome\.desktop\.interface' 'gtk-theme' 'Adwaita-dark'/.test(darkOn), darkOn);
  check('the fallback only runs when the first is refused', darkOn.includes('2>/dev/null ||'), darkOn);

  const contrastOff = linux.gsettingsWriteCommand([linux.writesFor(settingsTable.high_contrast, false)]);
  check('switching high contrast off resets the key', contrastOff === "gsettings reset 'org.gnome.desktop.interface' 'gtk-theme'", contrastOff);

  const single = linux.gsettingsWriteCommand([[{ schema: 'a.b', key: 'k', literal: 'true' }]]);
  check('a single write has no fallback operator', !single.includes('||'), single);

  const sequential = linux.gsettingsWriteCommand([
    [{ schema: 'a.b', key: 'k1', literal: 'true' }],
    [{ schema: 'a.b', key: 'k2', literal: 'false' }],
  ]);
  check('independent writes run in turn rather than as alternatives', sequential.split('\n').length === 2 && !sequential.includes('||'), JSON.stringify(sequential));

  section('Linux: reading the settings back');

  const readScript = linux.gsettingsReadCommand(rows);
  const probes = rows.length + rows.filter((r) => r.alt).length;
  check('one probe per setting, plus one per fallback', readScript.split('\n').length === probes, `${readScript.split('\n').length} vs ${probes}`);
  check('dark mode is read from both spellings', readScript.includes("'dark_mode~alt'"), 'no alt probe');
  check('a key this desktop lacks reports unavailable instead of failing', readScript.includes('|| printf unavailable'));
  check('schemas and keys are quoted on the way in', readScript.includes("gsettings get 'org.gnome.desktop.interface' 'color-scheme'"));
  check('no unquoted schema reaches the shell', !/gsettings get org\./.test(readScript));

  const parsed = linux.parseGsettingsRead("dark_mode\t'prefer-dark'\nanimations\ttrue\nmalformed");
  check('a value comes back', parsed.get('dark_mode') === "'prefer-dark'", JSON.stringify([...parsed]));
  check('a line without a tab is ignored', !parsed.has('malformed'));

  check('boolean true reads as on', linux.gsettingsDisplay({ name: 'animations', type: 'bool' }, 'true') === 'on');
  check('boolean false reads as off', linux.gsettingsDisplay({ name: 'animations', type: 'bool' }, 'false') === 'off');
  check('dark mode reads as dark', linux.gsettingsDisplay({ name: 'dark_mode', type: 'enum' }, "'prefer-dark'") === 'dark');
  check('the older spelling reads as dark too', linux.gsettingsDisplay({ name: 'dark_mode', type: 'enum' }, "'Adwaita-dark'") === 'dark');
  check('following the desktop reads as system', linux.gsettingsDisplay({ name: 'dark_mode', type: 'enum' }, "'default'") === 'system');
  check('high contrast reads as on', linux.gsettingsDisplay({ name: 'high_contrast', type: 'enum' }, "'HighContrast'") === 'on');
  check('a key this desktop does not have says so', linux.gsettingsDisplay({ name: 'x', type: 'bool' }, 'unavailable') === 'not available on this desktop');
  check('an unreadable setting says so', linux.gsettingsDisplay({ name: 'x', type: 'bool' }, undefined) === 'not available on this desktop');
  check('a number reads back as itself', linux.gsettingsDisplay({ name: 'large_text', type: 'num' }, '1.25') === '1.25');

  section('Linux: the settings tools refuse before they run');

  // These all throw before a process is spawned, so they are honest on a
  // machine with no gsettings - which is the only kind this suite runs on.
  const unknownSetting = await linux.toolImpls.change_windows_setting({ setting: 'delete_everything', value: true }).catch((e) => e);
  check('an unknown setting is refused', unknownSetting instanceof Error && /no system setting called/i.test(unknownSetting.message), String(unknownSetting));

  const injection = await linux.toolImpls.change_windows_setting({ setting: '/etc/passwd', value: true }).catch((e) => e);
  check('a path is not accepted as a setting name', injection instanceof Error && /no system setting called/i.test(injection.message), String(injection));

  const noArgs = await linux.toolImpls.set_appearance({}).catch((e) => e);
  check('set_appearance requires at least one option', noArgs instanceof Error && /needs at least one of/.test(noArgs.message), String(noArgs));

  const badTheme = await linux.toolImpls.set_appearance({ theme: 'purple' }).catch((e) => e);
  check('set_appearance rejects a nonsense theme', badTheme instanceof Error && /light.*dark.*system/i.test(badTheme.message), String(badTheme));

  const onlyTransparency = await linux.toolImpls.set_appearance({ transparency: true }).catch((e) => e);
  check('transparency is reported as unavailable rather than pretended', onlyTransparency instanceof Error && /cannot change transparency/.test(onlyTransparency.message), String(onlyTransparency));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log(`failures:\n  - ${failures.join('\n  - ')}`);
    process.exit(1);
  }
})();
