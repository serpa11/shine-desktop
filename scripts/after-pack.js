'use strict';

/**
 * electron-builder `afterPack` hook.
 *
 * Stamps the application icon and version metadata onto the packaged exe
 * before the NSIS installer is built, so the installed app and its shortcuts
 * show the Shine icon instead of the default Electron one.
 *
 * electron-builder skips this itself because the winCodeSign bundle it uses
 * ships macOS symlinks that 7-Zip cannot create on Windows without Developer
 * Mode (hence `signAndEditExecutable: false` in package.json).
 *
 * Only ever runs for a Windows target. rcedit patches a PE file and the
 * helper it needs is 7za.exe; on a Linux target there is no PE to patch -
 * the icon lives in the .desktop entry and the window manager - so running
 * it there would only fail the build over a missing7za.exe.
 */

const { main } = require('./stamp-icon');

module.exports = async function afterPack(context) {
  const target = context && context.electronPlatformName;
  if (target && target !== 'win32') return;
  await main(context && context.appOutDir ? context.appOutDir : undefined);
};