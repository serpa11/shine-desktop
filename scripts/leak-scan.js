'use strict';

/**
 * Re-requires the tool registry and the system prompt under both platform
 * values and reports any wording that belongs to the other machine.
 *
 *   node scripts/leak-scan.js
 *
 * A description is an instruction: one that promises PowerShell on a box with
 * none sends the model hunting for a shell that is not there, and the system
 * prompt is the same problem in a larger font. process.platform is the only
 * switch in the tree, so flipping it and re-requiring is the whole trick.
 */

const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const AGENT_DIR = path.join(ROOT, 'src', 'main', 'agent');

// Wording that only makes sense on the other machine.
const WINDOWS_WORDS = [
  /\bPowerShell\b/i,
  /\bwinget\b/i,
  /Recycle Bin/i,
  /cmd\.exe/i,
  /\.exe\b/i,
  /\bRegistry\b/i,
  /Start Menu/i,
  /Program Files/i,
  /\.bat\b/i,
  /\.ps1\b/i,
  /\.cmd\b/i,
  /Control Panel/i,
  /Task Manager/i,
  /File Explorer/i,
  /\bNotepad\b/i,
  // Case-sensitive on purpose: "windows" on screen are GUI windows, and the
  // list_windows description would otherwise look like a leak on every run.
  /\bWindows\b/,
];
const LINUX_WORDS = [
  /\bbash\b/i,
  /xdg-open/i,
  /\.desktop\b/i,
  /\btrash\b/i,
  /gsettings/i,
  /\bGNOME\b/i,
  /\.sh\b/i,
  /\bapt\b/i,
  /\bdpkg\b/i,
];

// Still Windows-only: the settings trio has not been ported, so naming
// Windows there describes what the tool actually does today. This list has
// to shrink to nothing before Linux ships.
const WINDOWS_ONLY_TOOLS = new Set([
  'change_windows_setting',
  'list_windows_settings',
  'set_appearance',
]);

function load(platformValue) {
  Object.defineProperty(process, 'platform', { value: platformValue, configurable: true });
  // The prompt prints os.type(), which comes from the real machine rather than
  // from process.platform: without this the scan would flag the operating
  // system line as a leak on every run, since it reports the host.
  const os = require('node:os');
  if (platformValue !== 'win32') {
    os.type = () => 'Linux';
    os.release = () => '6.8.0';
  } else {
    os.type = () => 'Windows_NT';
    os.release = () => '10.0.26340';
  }
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(AGENT_DIR)) delete require.cache[key];
  }
  const tools = require(path.join(AGENT_DIR, 'tools.js'));
  const index = require(path.join(AGENT_DIR, 'index.js'));
  // Deliberately not restored: buildSystemPrompt() reads os.type() when it is
  // called, which happens after this returns, and the next load re-stubs it
  // for the other machine anyway.
  return { tools, index };
}

function scan(platformValue) {
  const { tools, index } = load(platformValue);
  const isWindows = platformValue === 'win32';
  const foreign = isWindows ? LINUX_WORDS : WINDOWS_WORDS;
  const hits = [];
  let scanned = 0;

  for (const [name, tool] of tools.TOOL_MAP) {
    // These still only work on Windows, so their wording is honest about the
    // tool they describe. They must be gone from this list before Linux ships.
    if (!isWindows && WINDOWS_ONLY_TOOLS.has(name)) continue;
    const props = (tool.parameters && tool.parameters.properties) || {};
    const texts = [tool.description, ...Object.values(props).map((p) => (p && p.description) || '')];
    for (const text of texts) {
      scanned += 1;
      for (const re of foreign) {
        if (re.test(text)) hits.push(`${name} :: ${re} :: ${text.slice(0, 140)}`);
      }
    }
  }

  const prompt = String(index.buildSystemPrompt(''));
  for (const re of foreign) {
    if (re.test(prompt)) hits.push(`system prompt :: ${re} :: ...${prompt.match(re)[0]}...`);
  }

  return { hits, scanned, tools: tools.TOOL_MAP.size };
}

let bad = 0;

for (const [label, value] of [['linux', 'linux'], ['windows', 'win32']]) {
  const { hits, scanned, tools } = scan(value);
  console.log(`${label}: ${tools} tools, ${scanned} strings scanned, ${hits.length} leak(s)`);
  for (const hit of hits) {
    bad += 1;
    console.log(`  LEAK ${hit}`);
  }
}

console.log(bad ? `\n${bad} leak(s)` : '\nclean: no wording crosses machines');
process.exit(bad ? 1 : 0);
