import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOTKEY_NAMES, keyEventToAccelerator, modifiersFromEvent,
  isValidAccelerator, validateHotkeys, acceleratorKeyFromCode,
} from '../src/helpers/accelerators.mjs';

const ev = (o = {}) => ({
  code: '', key: '', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
  ...o,
});

test('keyEventToAccelerator uses macOS Cmd/Option tokens', () => {
  assert.equal(
    keyEventToAccelerator(ev({ code: 'KeyA', metaKey: true, altKey: true }), 'darwin').accelerator,
    'Cmd+Option+A',
  );
  assert.equal(
    keyEventToAccelerator(ev({ code: 'Space', metaKey: true, shiftKey: true }), 'darwin').accelerator,
    'Cmd+Shift+Space',
  );
  assert.equal(
    keyEventToAccelerator(ev({ code: 'KeyK', metaKey: true, ctrlKey: true }), 'darwin').accelerator,
    'Cmd+Ctrl+K',
  );
});

test('keyEventToAccelerator uses Ctrl/Alt/Super tokens elsewhere', () => {
  assert.equal(
    keyEventToAccelerator(ev({ code: 'KeyA', ctrlKey: true, altKey: true }), 'linux').accelerator,
    'Ctrl+Alt+A',
  );
  assert.equal(
    keyEventToAccelerator(ev({ code: 'KeyB', ctrlKey: true, metaKey: true }), 'win32').accelerator,
    'Ctrl+Super+B',
  );
  assert.equal(
    keyEventToAccelerator(ev({ code: 'F5', shiftKey: true, metaKey: true }), 'linux').accelerator,
    'Super+Shift+F5',
  );
});

test('keyEventToAccelerator maps codes, digits, arrows, punctuation', () => {
  const l = { platform: 'linux', ctrlKey: true };
  assert.equal(keyEventToAccelerator(ev({ ...l, code: 'Digit1' })).accelerator, 'Ctrl+1');
  assert.equal(keyEventToAccelerator(ev({ ...l, code: 'ArrowUp' })).accelerator, 'Ctrl+Up');
  assert.equal(keyEventToAccelerator(ev({ ...l, code: 'Enter' })).accelerator, 'Ctrl+Return');
  assert.equal(keyEventToAccelerator(ev({ ...l, code: 'Minus' })).accelerator, 'Ctrl+-');
  assert.equal(keyEventToAccelerator(ev({ ...l, code: 'Slash' })).accelerator, 'Ctrl+/');
  assert.equal(keyEventToAccelerator(ev({ ...l, code: 'Backquote' })).accelerator, 'Ctrl+`');
  assert.equal(keyEventToAccelerator(ev({ ctrlKey: true, code: 'F12' })).accelerator, 'Ctrl+F12');
  const numpadMultiply = keyEventToAccelerator(ev({ ctrlKey: true, code: 'NumpadMultiply' }));
  assert.equal(numpadMultiply.accelerator, 'Ctrl+nummult');
  assert.equal(isValidAccelerator(numpadMultiply.accelerator), true);
});

test('keyEventToAccelerator handles modifier-only, plain keys, and function keys', () => {
  assert.deepEqual(keyEventToAccelerator(ev({ code: 'MetaLeft', metaKey: true }), 'darwin'),
    { ok: false, pending: true });
  assert.deepEqual(keyEventToAccelerator(ev({ code: 'ShiftRight', shiftKey: true }), 'linux'),
    { ok: false, pending: true });
  assert.deepEqual(keyEventToAccelerator(ev({ code: 'KeyA' }), 'linux'),
    { ok: false, reason: 'modifier-required' });
  // Shift alone is not a global-shortcut modifier
  assert.deepEqual(keyEventToAccelerator(ev({ code: 'KeyA', shiftKey: true }), 'linux'),
    { ok: false, reason: 'modifier-required' });
  // bare function keys are allowed
  assert.equal(keyEventToAccelerator(ev({ code: 'F8' }), 'linux').accelerator, 'F8');
});

test('modifiersFromEvent reports held modifiers in canonical order', () => {
  assert.deepEqual(modifiersFromEvent(ev({ metaKey: true, altKey: true }), 'darwin'), ['Cmd', 'Option']);
  assert.deepEqual(modifiersFromEvent(
    ev({ ctrlKey: true, altKey: true, metaKey: true, shiftKey: true }), 'linux',
  ), ['Ctrl', 'Alt', 'Super', 'Shift']);
  assert.deepEqual(modifiersFromEvent(ev(), 'linux'), []);
});

test('acceleratorKeyFromCode returns null for unknown codes', () => {
  assert.equal(acceleratorKeyFromCode(''), null);
  assert.equal(acceleratorKeyFromCode('IntlBackslash'), null);
  assert.equal(acceleratorKeyFromCode(undefined), null);
});

test('isValidAccelerator accepts recorded combos and rejects bad ones', () => {
  for (const good of [
    'Ctrl+Alt+A', 'Cmd+Option+A', 'Cmd+Shift+Space', 'Super+Shift+F5', 'F8',
    'Ctrl+-', 'Ctrl+/', 'CommandOrControl+Alt+K', 'Alt+PrintScreen',
  ]) {
    assert.equal(isValidAccelerator(good), true, `${good} should be valid`);
  }
  for (const bad of [
    '', 'A', 'Shift+A', 'Ctrl+', 'Ctrl++', 'Ctrl+Alt', 'NotAKey+Ctrl', null, 42,
    'Ctrl+Ctrl+A', 'Ctrl+Foo',
  ]) {
    assert.equal(isValidAccelerator(bad), false, `${String(bad)} should be invalid`);
  }
});

test('validateHotkeys allows empty entries, rejects invalid and duplicates', () => {
  assert.equal(HOTKEY_NAMES.length, 3);
  assert.deepEqual(validateHotkeys({ toggle: 'Ctrl+Alt+A', newSession: 'Ctrl+Alt+B', transcribe: '' }), []);
  assert.deepEqual(validateHotkeys({}), []);

  const bad = validateHotkeys({ toggle: 'A', newSession: '', transcribe: 'Ctrl+Alt+C' });
  assert.equal(bad.length, 1);
  assert.equal(bad[0].name, 'toggle');

  const dup = validateHotkeys({ toggle: 'Ctrl+Alt+A', newSession: 'Ctrl+Alt+A', transcribe: '' });
  assert.equal(dup.length, 1);
  assert.equal(dup[0].name, 'newSession');
  assert.match(dup[0].message, /Talk/);

  // alias-normalised duplicates
  const alias = validateHotkeys({ toggle: 'Cmd+Option+A', newSession: 'Command+Alt+A' });
  assert.equal(alias.length, 1);
  assert.equal(alias[0].name, 'newSession');
});
