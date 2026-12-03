import path from 'node:path';

// Where an install keeps the files it WRITES: `.env`, and the idempotency / batch-journal records
// when TALLY_DATA_PATH is not set.
//
// For the classic installer that is the install folder itself, next to dist/. A Microsoft Store
// (MSIX) install cannot do that: its folder under WindowsApps is read-only and changes name with
// every version. There the package's launcher sets CLAUDALLY_STATE_DIR to a per-user folder before
// it starts node, and everything written goes there instead (#53).
//
// The value is taken from the real process environment only. mcp.mts captures it BEFORE it loads
// `.env`, because `.env` lives in this folder: a state folder that could be renamed from inside the
// file it locates would never be found the same way twice.

/** The folder holding dist/, pull/, push/ and scripts/: one level above this module. */
export function installRoot(): string {
  return path.resolve(import.meta.dirname, '..');
}

/**
 * The folder this install writes to. `CLAUDALLY_STATE_DIR` when it is set to an absolute path,
 * otherwise `fallback` (the install folder). A relative value is ignored rather than resolved
 * against the working directory, which the MCP client chooses and we do not control.
 */
export function stateRoot(env: NodeJS.ProcessEnv = process.env, fallback: string = installRoot(), p: Pick<typeof path, 'isAbsolute' | 'resolve'> = path): string {
  const dir = (env.CLAUDALLY_STATE_DIR ?? '').trim();
  return dir !== '' && p.isAbsolute(dir) ? p.resolve(dir) : fallback;
}
