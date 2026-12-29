import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceleratorToHyprBind, findPortalShortcut, findBindConflict, HyprlandHotkeys,
} from '../src/main/hyprland.js';

const APP = 'org.oystercatcher.Oystercatcher';
const portal = (accel) => ({
  name: `${APP}:HASH-${accel}`,
  description: `Oystercatcher shortcut: ${accel}`,
});

test('acceleratorToHyprBind maps accelerators to Hyprland keys and modmasks', () => {
  assert.deepEqual(acceleratorToHyprBind('Ctrl+Shift+A'), { keys: 'CTRL + SHIFT + A', modmask: 5, key: 'A' });
  assert.deepEqual(acceleratorToHyprBind('Alt+B'), { keys: 'ALT + B', modmask: 8, key: 'B' });
  assert.deepEqual(acceleratorToHyprBind('Super+Alt+Space'), { keys: 'SUPER + ALT + SPACE', modmask: 72, key: 'SPACE' });
  assert.deepEqual(acceleratorToHyprBind('Cmd+Option+K'), { keys: 'SUPER + ALT + K', modmask: 72, key: 'K' });
  assert.deepEqual(acceleratorToHyprBind('CommandOrControl+Shift+/'), { keys: 'CTRL + SHIFT + SLASH', modmask: 5, key: 'SLASH' });
  assert.deepEqual(acceleratorToHyprBind('Ctrl+F12'), { keys: 'CTRL + F12', modmask: 4, key: 'F12' });
  assert.deepEqual(acceleratorToHyprBind('Ctrl+Alt+Enter'), { keys: 'CTRL + ALT + RETURN', modmask: 12, key: 'RETURN' });
  assert.deepEqual(acceleratorToHyprBind('Ctrl+Alt+Esc'), { keys: 'CTRL + ALT + ESCAPE', modmask: 12, key: 'ESCAPE' });
  assert.deepEqual(acceleratorToHyprBind('F8'), { keys: 'F8', modmask: 0, key: 'F8' });
  assert.deepEqual(acceleratorToHyprBind('Capslock'), { keys: 'CAPS_LOCK', modmask: 0, key: 'CAPS_LOCK' });
  assert.deepEqual(acceleratorToHyprBind('Ctrl+nummult'), { keys: 'CTRL + KP_MULTIPLY', modmask: 4, key: 'KP_MULTIPLY' });
});

test('acceleratorToHyprBind rejects unsupported or modifier-only tokens', () => {
  assert.equal(acceleratorToHyprBind(''), null);
  assert.equal(acceleratorToHyprBind(null), null);
  assert.equal(acceleratorToHyprBind('Ctrl'), null);
  assert.equal(acceleratorToHyprBind('Ctrl+Foo'), null);
  assert.equal(acceleratorToHyprBind('Hyper+A'), null);
});

test('findPortalShortcut matches by accelerator suffix and app id', () => {
  const shortcuts = [
    { name: `otherapp:X-${'Ctrl+Shift+A'}`, description: 'nope' },
    portal('Ctrl+Shift+B'),
    portal('Ctrl+Shift+A'),
  ];
  assert.equal(findPortalShortcut(shortcuts, APP, 'Ctrl+Shift+A'), 'HASH-Ctrl+Shift+A');
  assert.equal(findPortalShortcut(shortcuts, APP, 'Ctrl+Shift+C'), null);
  assert.equal(findPortalShortcut([{ name: `${APP}:abc`, description: 'Oystercatcher shortcut: Ctrl+Alt+Z' }], APP, 'Ctrl+Alt+Z'), 'abc');
});

test('findBindConflict ignores our binds, other combos and catch-all binds', () => {
  const binds = [
    { modmask: 5, key: 'A', description: 'Theme menu', catch_all: false },
    { modmask: 5, key: 'B', description: 'Oystercatcher: New session', catch_all: false },
    { modmask: 0, key: '', description: 'Catchall', catch_all: true },
  ];
  assert.equal(findBindConflict(binds, { modmask: 5, key: 'A' })?.description, 'Theme menu');
  assert.equal(findBindConflict(binds, { modmask: 5, key: 'B' }), null);
  assert.equal(findBindConflict(binds, { modmask: 5, key: 'C' }), null);
  assert.equal(findBindConflict(binds, { modmask: 4, key: 'A' }), null);
  assert.equal(findBindConflict([], { modmask: 5, key: 'A' }), null);
});

function fakeHypr({ shortcuts = [], binds = [] } = {}) {
  const state = { shortcuts: [...shortcuts], binds: binds.map((b) => ({ ...b })) };
  const luaStr = (s) => JSON.parse(`"${s}"`);
  const combo = (keys) => {
    const parts = keys.split(' + ');
    const key = parts.pop();
    const bits = { SHIFT: 1, CTRL: 4, ALT: 8, SUPER: 64 };
    const modmask = parts.reduce((a, p) => a | (bits[p] ?? 0), 0);
    return { modmask, key };
  };
  const run = (args) => {
    if (args[0] === '-j' && args[1] === 'globalshortcuts') return JSON.stringify(state.shortcuts);
    if (args[0] === '-j' && args[1] === 'binds') return JSON.stringify(state.binds);
    if (args[0] === 'eval') {
      let m = /^hl\.bind\("((?:[^"\\]|\\.)*)", hl\.dsp\.global\("((?:[^"\\]|\\.)*)"\), \{ description = "((?:[^"\\]|\\.)*)" \}\)$/.exec(args[1]);
      if (m) {
        const keys = luaStr(m[1]);
        const target = luaStr(m[2]);
        const description = luaStr(m[3]);
        const { modmask, key } = combo(keys);
        state.binds = state.binds.filter((b) => !(Number(b.modmask) === modmask && String(b.key).toUpperCase() === key));
        state.binds.push({ modmask, key, keycode: 0, catch_all: false, description, dispatcher: 'HL.Dispatcher(global)', arg: target });
        return 'ok';
      }
      m = /^hl\.unbind\("((?:[^"\\]|\\.)*)"\)$/.exec(args[1]);
      if (m) {
        const { modmask, key } = combo(luaStr(m[1]));
        state.binds = state.binds.filter((b) => !(Number(b.modmask) === modmask && String(b.key).toUpperCase() === key));
        return 'ok';
      }
      return 'error: unexpected lua';
    }
    return '';
  };
  return { state, run };
}

test('sync binds a bare function key and disposes cleanly', async () => {
  const { state, run } = fakeHypr({ shortcuts: [portal('F8')] });
  const bridge = new HyprlandHotkeys({ appId: APP, run, log: () => {} });
  const failures = await bridge.sync({ toggle: 'F8' }, { portalTimeoutMs: 0 });
  assert.deepEqual(failures, []);
  assert.equal(state.binds.length, 1);
  assert.equal(state.binds[0].modmask, 0);
  assert.equal(state.binds[0].key, 'F8');
  bridge.dispose();
  assert.equal(state.binds.length, 0);
});

test('sync binds each accelerator to its portal shortcut and dispose unbinds', async () => {
  const { state, run } = fakeHypr({
    shortcuts: [
      portal('Ctrl+Shift+A'), portal('Ctrl+Shift+B'), portal('Ctrl+Shift+C'), portal('Ctrl+Alt+B'),
    ],
  });
  const bridge = new HyprlandHotkeys({ appId: APP, run, log: () => {} });
  const failures = await bridge.sync(
    { toggle: 'Ctrl+Shift+A', newSession: 'Ctrl+Shift+B', transcribe: 'Ctrl+Shift+C' },
    { labels: { toggle: 'Talk', newSession: 'New session', transcribe: 'Transcribe to clipboard' } },
  );
  assert.deepEqual(failures, []);
  assert.equal(state.binds.length, 3);
  const talk = state.binds.find((b) => b.description === 'Oystercatcher: Talk');
  assert.equal(talk.modmask, 5);
  assert.equal(talk.key, 'A');
  assert.equal(talk.arg, `${APP}:HASH-Ctrl+Shift+A`);

  // changing shortcuts removes old binds first
  const f2 = await bridge.sync({ toggle: 'Ctrl+Shift+A', newSession: 'Ctrl+Alt+B', transcribe: '' });
  assert.deepEqual(f2, []);
  assert.equal(state.binds.length, 2);
  assert.ok(state.binds.some((b) => b.key === 'A' && b.modmask === 5));
  assert.ok(state.binds.some((b) => b.key === 'B' && b.modmask === 12));

  bridge.dispose();
  assert.equal(state.binds.length, 0);
  assert.equal(bridge.active.length, 0);
});

test('sync reports conflicts with existing Hyprland binds and leaves them alone', async () => {
  const { state, run } = fakeHypr({
    shortcuts: [portal('Ctrl+Shift+A'), portal('Ctrl+Shift+B')],
    binds: [{ modmask: 5, key: 'A', description: 'My menu', catch_all: false, arg: '1' }],
  });
  const bridge = new HyprlandHotkeys({ appId: APP, run, log: () => {} });
  const failures = await bridge.sync({ toggle: 'Ctrl+Shift+A', newSession: 'Ctrl+Shift+B' });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'toggle');
  assert.match(failures[0].message, /already bound in Hyprland.*My menu/);
  // the user's bind is untouched, only the non-conflicting one was added
  assert.equal(state.binds.length, 2);
  assert.ok(state.binds.some((b) => b.description === 'My menu'));
  assert.ok(state.binds.some((b) => b.description === 'Oystercatcher: newSession'));
  bridge.dispose();
  assert.equal(state.binds.length, 1);
  assert.equal(state.binds[0].description, 'My menu');
});

test('sync fails clearly when the portal did not expose the shortcut', async () => {
  const { state, run } = fakeHypr({ shortcuts: [] });
  const bridge = new HyprlandHotkeys({ appId: APP, run, log: () => {} });
  const failures = await bridge.sync({ toggle: 'Ctrl+Shift+A' }, { portalTimeoutMs: 0 });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'toggle');
  assert.match(failures[0].message, /not exposed to Hyprland/);
  assert.equal(state.binds.length, 0);
});

test('sync reports unsupported accelerators and duplicate combos', async () => {
  const { run } = fakeHypr({ shortcuts: [portal('Ctrl+Shift+A')] });
  const bridge = new HyprlandHotkeys({ appId: APP, run, log: () => {} });
  const failures = await bridge.sync({
    toggle: 'Ctrl+Shift+A', newSession: 'Ctrl+Shift+A', transcribe: 'Ctrl+Hyper+Z',
  }, { portalTimeoutMs: 0 });
  assert.equal(failures.length, 2);
  assert.ok(failures.some((f) => f.name === 'newSession' && /another action/.test(f.message)));
  assert.ok(failures.some((f) => f.name === 'transcribe' && /can't be bound/.test(f.message)));
  bridge.dispose();
});
