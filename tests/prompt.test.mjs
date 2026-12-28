import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt } from '../src/main/prompt.js';

test('prompt is platform-aware and includes app hint', () => {
  const linux = buildSystemPrompt({ platform: 'linux', appsHint: 'Firefox = firefox' });
  assert.ok(linux.includes("Linux desktop"));
  assert.ok(linux.includes('Firefox = firefox'));
  assert.ok(linux.includes('nohup firefox'));

  const mac = buildSystemPrompt({ platform: 'darwin', appsHint: 'Safari = open -a "Safari"' });
  assert.ok(mac.includes('macOS desktop'));
  assert.ok(mac.includes('open -a Firefox'));

  const win = buildSystemPrompt({ platform: 'win32', appsHint: 'Firefox = Start-Process "Firefox"' });
  assert.ok(win.includes('Windows desktop'));
  assert.ok(win.includes('Start-Process'));

  assert.ok(linux.includes('Opening <app>'));
  assert.equal(buildSystemPrompt({ platform: 'linux' }).includes('Installed desktop apps'), false);
});
