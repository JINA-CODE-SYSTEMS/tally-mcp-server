import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { installRoot, stateRoot } from './state-dir.mjs';

test('stateRoot: the install folder unless CLAUDALLY_STATE_DIR names an absolute one', () => {
  const install = path.resolve('/opt/claudally');
  assert.equal(stateRoot({}, install), install);
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: '' }, install), install);
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: '   ' }, install), install);
  const state = path.resolve('/home/u/.claudally-state');
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: state }, install), state);
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: `  ${state}  ` }, install), state);
});

test('stateRoot: a relative CLAUDALLY_STATE_DIR is ignored, never resolved against the working directory', () => {
  const install = path.resolve('/opt/claudally');
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: 'state' }, install), install);
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: './state' }, install), install);
});

test('stateRoot: Windows paths, as the MSIX launcher sets them', () => {
  const state = 'C:\\Users\\a\\AppData\\Local\\Claudally';
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: state }, 'C:\\Program Files\\WindowsApps\\X', path.win32), state);
  assert.equal(stateRoot({ CLAUDALLY_STATE_DIR: 'Claudally' }, 'C:\\Program Files\\WindowsApps\\X', path.win32), 'C:\\Program Files\\WindowsApps\\X');
});

test('installRoot is the folder above the compiled module', () => {
  assert.equal(installRoot(), path.resolve(import.meta.dirname, '..'));
});
