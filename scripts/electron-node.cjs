#!/usr/bin/env node
/**
 * Runs a Node-based CLI (vitest, tsx, ...) using Electron's bundled Node runtime.
 *
 * Why: better-sqlite3 is a native module compiled for Electron's Node ABI by
 * `electron-builder install-app-deps`. Running tests or the migration CLI with
 * the system Node would load the wrong ABI. Using ELECTRON_RUN_AS_NODE keeps a
 * single native build for app, tests and scripts.
 *
 * Usage: node scripts/electron-node.cjs <script.js|.mjs> [args...]
 */
const { spawnSync } = require('node:child_process');
const electronPath = require('electron');

const [, , ...args] = process.argv;
if (args.length === 0) {
  console.error('Usage: node scripts/electron-node.cjs <script> [args...]');
  process.exit(2);
}

const result = spawnSync(electronPath, args, {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
});
process.exit(result.status ?? 1);
