'use strict';

/**
 * Tool registry for Shine PC Control.
 *
 * Every tool declares a `risk` level:
 *   'read'   - inspects the PC, never mutates anything.
 *   'write'  - changes files or settings.
 *   'exec'   - runs commands or drives the UI.
 *   'system' - affects the whole machine (power, processes, network).
 *
 * risk only drives *wording* in the approval dialog. Nothing is auto-approved
 * unless the user has explicitly enabled "allow read-only without asking".
 */

const platform = require('./platform');

// The descriptions are instructions too: one that promises PowerShell on a
// machine that has none sends the model hunting for a shell that is not
// there. Anything naming a shell, a folder or a file type is chosen per
// machine, the same way the system prompt is.
const WIN = platform.isWindows;
const TRASH = WIN ? 'Recycle Bin' : 'trash';

const T = (name, description, parameters, risk) => ({ name, description, parameters, risk });

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const bool = (description, extra = {}) => ({ type: 'boolean', description, ...extra });

const TOOLS = [
  T(
    'system_info',
    'Get details about this PC: operating system, CPU, RAM, disk usage, uptime, username and time. Use this before deciding how to do a task.',
    { type: 'object', properties: {}, additionalProperties: false },
    'read'
  ),
  T(
    'list_directory',
    'List the files and folders at a path. Returns name, type, size and modified time.',
    {
      type: 'object',
      properties: {
        path: str('Absolute folder path. Defaults to the user profile folder.'),
      },
      additionalProperties: false,
    },
    'read'
  ),
  T(
    'search_files',
    'Find files by name or extension inside a folder (recursive, depth limited).',
    {
      type: 'object',
      properties: {
        query: str('File name or extension to look for, e.g. "report" or ".pdf".'),
        path: str('Folder to search inside. Defaults to the user profile folder.'),
        maxDepth: num('How deep to recurse. Default 4, maximum 10.'),
        limit: num('Maximum results to return. Default 50.'),
      },
      additionalProperties: false,
    },
    'read'
  ),
  T(
    'read_file',
    'Read the text contents of a file. Truncated for very large files.',
    {
      type: 'object',
      properties: {
        path: str('Absolute path to the file.'),
        maxBytes: num('Maximum bytes to read. Default 200000.'),
      },
      additionalProperties: false,
    },
    'read'
  ),
  T(
    'read_clipboard',
    'Read the text currently on the clipboard.',
    { type: 'object', properties: {}, additionalProperties: false },
    'read'
  ),
  T(
    'list_processes',
    'List running applications and processes.',
    {
      type: 'object',
      properties: {
        filter: str('Only show processes whose name contains this text.'),
      },
      additionalProperties: false,
    },
    'read'
  ),
  T(
    'list_windows',
    'List the windows that are currently open on screen.',
    { type: 'object', properties: {}, additionalProperties: false },
    'read'
  ),
  T(
    'take_screenshot',
    'Take a screenshot of the primary screen so you can see what the user is looking at.',
    { type: 'object', properties: {}, additionalProperties: false },
    'read'
  ),
  T(
    'get_volume',
    'Read the current system output volume level (0-100) and mute state.',
    { type: 'object', properties: {}, additionalProperties: false },
    'read'
  ),

  T(
    'write_file',
    'Create a new text file or overwrite an existing text file with the given content.',
    {
      type: 'object',
      properties: {
        path: str('Absolute path to the file to write.'),
        content: str('The full text content to write.'),
        append: bool('Append to the file instead of overwriting. Default false.'),
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    'write'
  ),
  T(
    'create_directory',
    'Create a folder (including parent folders).',
    {
      type: 'object',
      properties: { path: str('Absolute path of the folder to create.') },
      required: ['path'],
      additionalProperties: false,
    },
    'write'
  ),
  T(
    'delete_path',
    `Delete a file or folder. Folders go to the ${TRASH} when possible so they can be restored.`,
    {
      type: 'object',
      properties: {
        path: str('Absolute path to delete.'),
        permanent: bool(`Bypass the ${TRASH}. Requires explicit user confirmation.`),
      },
      required: ['path'],
      additionalProperties: false,
    },
    'write'
  ),
  T(
    'move_path',
    'Move or rename a file or folder.',
    {
      type: 'object',
      properties: {
        from: str('Absolute path of the existing file or folder.'),
        to: str('Absolute destination path.'),
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    'write'
  ),
  T(
    'copy_path',
    'Copy a file or folder to a new location.',
    {
      type: 'object',
      properties: {
        from: str('Absolute path of the source file or folder.'),
        to: str('Absolute destination path.'),
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    'write'
  ),

  T(
    'download_file',
    'Download a file from the internet and save it to a path. Use this whenever the user asks you to download something - an installer, an image, a zip, a document, a video. It streams straight to disk, so large files are fine, and it reports the size when it is done.',
    {
      type: 'object',
      properties: {
        url: str('The http or https URL to download.'),
        to: str('Absolute path to save the file to, e.g. the Downloads folder.'),
        timeoutMs: num('How long to wait before giving up. Default 600000, maximum 1800000.'),
      },
      required: ['url', 'to'],
      additionalProperties: false,
    },
    'write'
  ),

  T(
    'run_command',
    WIN
      ? 'Run a command and return its output. Both shells work: PowerShell commands (Get-Process, winget, git, npm, ffmpeg, curl) and cmd.exe syntax (&& chains, dir /b, type, copy /y, %USERNAME%, > nul) are both understood - the shell is picked from the command, or set shell explicitly. Give it one command at a time and quote paths.'
      : 'Run a command and return its output. It runs under bash when bash is there and sh otherwise, so && chains, pipes, redirection, globs and command substitution all work. Give it one command at a time and quote paths.',
    {
      type: 'object',
      properties: {
        command: WIN
          ? 'The exact command to run, e.g. "winget list --name Discord".'
          : 'The exact command to run, e.g. "ps aux | grep node" or "df -h".',
        shell: WIN
          ? 'Optional: "powershell" or "cmd" to force a shell. Omit to detect it from the command.'
          : 'Optional: "bash" or "sh" to force a shell. Omit to use bash whenever it is installed.',
        timeoutMs: num('How long to wait before giving up. Default 30000, maximum 300000.'),
      },
      required: ['command'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'open_path',
    WIN
      ? 'Open a file or folder in its default Windows application.'
      : 'Open a file or folder with whatever the desktop has set as its default for that type.',
    {
      type: 'object',
      properties: { path: str('Absolute path to open.') },
      required: ['path'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'open_url',
    'Open a web page in the default browser.',
    {
      type: 'object',
      properties: { url: str('The full URL including https://') },
      required: ['url'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'launch_app',
    WIN
      ? 'Open an installed application by name, e.g. "notepad", "calc", "spotify", "chrome". Searches the Start Menu, the App Paths registry and Program Files, so it finds apps that are not on PATH. Pass a full path to open a specific program.'
      : 'Open an installed application by name, e.g. "firefox", "files", "spotify". Searches the .desktop launchers the desktop keeps in its application folders, so it finds apps that are not on PATH. Pass a full path to open a specific program.',
    {
      type: 'object',
      properties: {
        name: WIN
          ? 'App name as the user said it, or a full path to an .exe file.'
          : 'App name as the user said it, or a full path to an executable.',
        arguments: str('Optional command line arguments.'),
      },
      required: ['name'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'find_applications',
    'Search this PC for installed applications matching a name and list what was found, without opening anything. Use this when launch_app cannot find something, or to show the user their options.',
    {
      type: 'object',
      properties: {
        name: str('Part of the app name to look for.'),
        limit: num('Maximum results. Default 15.'),
      },
      required: ['name'],
      additionalProperties: false,
    },
    'read'
  ),
  T(
    'change_windows_setting',
    WIN
      ? 'Change one named Windows setting: appearance (dark mode, transparency, taskbar position), accessibility (magnifier, narrator, high contrast, sticky keys, cursor size), or experimental feature flags (Developer Mode, telemetry, ads, tips, search suggestions). Call list_windows_settings first to see every supported name and its current value.'
      : 'Change one named system setting: appearance (dark mode, animations, clock), accessibility (screen reader, magnifier, high contrast, sticky keys, large text), or desktop behaviour (workspaces, tiling, notifications, scrolling). Call list_windows_settings first to see every supported name and its current value.',
    {
      type: 'object',
      properties: {
        setting: WIN
          ? str('The setting name, e.g. "dark_mode", "narrator", "high_contrast", "telemetry".')
          : str('The setting name, e.g. "dark_mode", "screen_reader", "sticky_keys", "notifications".'),
        value: bool('true to switch it on, false to switch it off. For dark_mode, false means light mode.'),
      },
      required: ['setting'],
      additionalProperties: false,
    },
    'system'
  ),
  T(
    'list_windows_settings',
    WIN
      ? 'List every Windows setting Shine knows how to change, grouped, with its current value. Use this before change_windows_setting so you use a real setting name.'
      : 'List every system setting Shine knows how to change on this desktop, grouped, with its current value. Use this before change_windows_setting so you use a real setting name.',
    {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    'read'
  ),
  T(
    'move_cursor',
    'Move the mouse pointer to a screen position. Use take_screenshot to see the screen first and list_windows to find a window.',
    {
      type: 'object',
      properties: {
        x: num('Screen x coordinate in pixels, from the left edge.'),
        y: num('Screen y coordinate in pixels, from the top edge.'),
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'click',
    'Click the mouse, optionally at a position. Use this together with move_cursor to drive an app that has no keyboard shortcut, such as a wizard dialog.',
    {
      type: 'object',
      properties: {
        x: num('Optional screen x coordinate. Omit to click where the pointer already is.'),
        y: num('Optional screen y coordinate.'),
        button: str('"left" (default), "right" or "middle".'),
        clicks: num('How many clicks. 2 for a double-click. Default 1.'),
        wheel: num('Scroll wheel notches. Positive scrolls up, negative down.'),
      },
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'type_command',
    WIN
      ? 'Open a terminal and type a cmd or PowerShell command into it so the user can see exactly what was run. By default it also presses Enter to run it; set pressEnter to false to just write it out.'
      : 'Open a terminal and type the command into it so the user can see exactly what was run. By default it also presses Enter to run it; set pressEnter to false to just write it out.',
    {
      type: 'object',
      properties: {
        command: str('The command line to type.'),
        shell: WIN
          ? '"powershell" (default), "cmd" or "terminal".'
          : '"bash" (default), "sh" or "terminal" - all three open the desktop terminal and type into it.',
        pressEnter: bool('Press Enter to run it. Set false to only type it out.'),
      },
      required: ['command'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'run_script_file',
    WIN
      ? 'Run a batch or PowerShell script file (.bat, .cmd or .ps1) and report its exit code and output.'
      : 'Run a shell script file (.sh or .bash) under bash and report its exit code and output.',
    {
      type: 'object',
      properties: {
        path: str('Full path to the script file.'),
      },
      required: ['path'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'edit_document',
    'Edit the text inside a document on disk. Can replace the whole file, find and replace a piece of text, append or prepend.',
    {
      type: 'object',
      properties: {
        path: str('Full path to the text document.'),
        mode: str('"replace" (default, needs "replace"), "find_replace" (needs "find"), "append", "prepend" or "overwrite".'),
        find: str('Text to look for, for find_replace.'),
        replace: str('The text to put in.'),
      },
      required: ['path'],
      additionalProperties: false,
    },
    'write'
  ),
  T(
    'set_appearance',
    WIN
      ? 'Change how Windows looks: switch between light and dark mode, turn window transparency on or off, and turn animations on or off. Takes effect immediately, no restart needed.'
      : 'Change how the desktop looks: switch between light and dark mode, and turn animations on or off. Takes effect immediately, no restart needed.',
    {
      type: 'object',
      properties: {
        theme: WIN
          ? str('"light", "dark", or "system" to follow the Windows setting.')
          : str('"light", "dark", or "system" to follow the desktop default.'),
        // Only Windows has a system-wide transparency switch; offering it here
        // would promise a control this desktop does not have.
        ...(WIN ? { transparency: bool('Turn transparency effects on or off.') } : {}),
        animations: bool('Turn window animations on or off.'),
      },
      additionalProperties: false,
    },
    'system'
  ),
  T(
    'close_app',
    'Close a running application. Asks the app to quit first so it can save.',
    {
      type: 'object',
      properties: { name: str('Process or window title of the app to close.') },
      required: ['name'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'kill_process',
    'Force end a running process by PID. Unsaved work in that process will be lost.',
    {
      type: 'object',
      properties: {
        pid: num('The process ID to end.'),
        force: bool('Force the kill instead of asking politely. Default true.'),
      },
      required: ['pid'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'type_text',
    'Type text into whatever window currently has keyboard focus. Do not use this immediately after opening a window; give it a moment to appear first.',
    {
      type: 'object',
      properties: { text: str('The text to type. Use SendKeys syntax: ^ for Ctrl, % for Alt, + for Shift.') },
      required: ['text'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'press_keys',
    'Send a single key or shortcut to the focused window, e.g. "^s" for Ctrl+S or "{ENTER}".',
    {
      type: 'object',
      properties: { keys: str('SendKeys string, e.g. "^v", "{ESC}", "%{F4}".') },
      required: ['keys'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'focus_window',
    'Bring a window to the foreground by its title.',
    {
      type: 'object',
      properties: { title: str('Part of the window title to match.') },
      required: ['title'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'set_clipboard',
    'Put text on the clipboard.',
    {
      type: 'object',
      properties: { text: str('The text to copy to the clipboard.') },
      required: ['text'],
      additionalProperties: false,
    },
    'exec'
  ),
  T(
    'set_volume',
    'Change the system output volume or toggle mute.',
    {
      type: 'object',
      properties: {
        level: num('Target volume between 0 and 100.'),
        mute: bool('Set mute on or off.'),
      },
      additionalProperties: false,
    },
    'exec'
  ),

  T(
    'system_power',
    'Lock, sleep, restart or shut down this PC. Shutdown and restart always require the user to confirm a second time.',
    {
      type: 'object',
      properties: {
        action: str('One of: lock, sleep, restart, shutdown, signout.', { enum: ['lock', 'sleep', 'restart', 'shutdown', 'signout'] }),
        delaySeconds: num('Warn the user this many seconds before the action happens. Default 15.'),
      },
      required: ['action'],
      additionalProperties: false,
    },
    'system'
  ),
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function isReadOnly(name) {
  return TOOL_MAP.get(name)?.risk === 'read';
}

function openAiTools() {
  return TOOLS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function anthropicTools() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

function geminiTools() {
  return TOOLS.map((t) => ({
    functionDeclarations: [
      { name: t.name, description: t.description, parameters: stripUnsupported(t.parameters) },
    ],
  }));
}

/** Gemini rejects JSON Schema keywords it does not implement. */
function stripUnsupported(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema') continue;
    out[k] = Array.isArray(v) ? v.map(stripUnsupported) : stripUnsupported(v);
  }
  return out;
}

function normaliseArgs(name, raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
}

module.exports = {
  TOOLS,
  TOOL_MAP,
  isReadOnly,
  openAiTools,
  anthropicTools,
  geminiTools,
  stripUnsupported,
  normaliseArgs,
};