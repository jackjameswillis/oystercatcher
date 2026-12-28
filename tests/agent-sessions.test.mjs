import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../src/main/sessions.js';
import { cleanReply, parseBashCall } from '../src/main/agent.js';

test('cleanReply strips think artifacts and markdown', () => {
  assert.equal(cleanReply('12 times 8 is 96.</think>96'), '12 times 8 is 96.');
  assert.equal(cleanReply('Your username is **jack**.'), 'Your username is jack.');
  assert.equal(cleanReply('```\nHello `world`\n```'), 'Hello world');
  assert.equal(cleanReply('  spaced   out  '), 'spaced out');
});

test('parseBashCall validates arguments', () => {
  assert.deepEqual(
    parseBashCall({ function: { name: 'bash', arguments: '{"command":" ls "}' } }),
    { command: 'ls' },
  );
  assert.deepEqual(
    parseBashCall({ function: { name: 'bash', arguments: { command: 'pwd' } } }),
    { command: 'pwd' },
  );
  assert.ok(parseBashCall({ function: { name: 'bash', arguments: '{}' } }).error);
  assert.ok(parseBashCall({ function: { name: 'bash', arguments: 'bad json' } }).error);
  assert.ok(parseBashCall({ function: { name: 'other', arguments: '{"command":"x"}' } }).error);
  assert.ok(parseBashCall({ function: { name: 'bash', arguments: '{"command":"  "}' } }).error);
});

test('SessionStore truncates oldest tool output first', () => {
  const s = new SessionStore({ maxMessages: 50, maxChars: 2000 });
  s.push({ role: 'user', content: 'u1' });
  s.push({
    role: 'assistant',
    content: '',
    tool_calls: [{
      id: 'c1',
      type: 'function',
      function: { name: 'bash', arguments: '{"command":"x"}' },
    }],
  });
  s.push({
    role: 'tool',
    tool_call_id: 'c1',
    name: 'bash',
    content: JSON.stringify({ exit_code: 0, stdout: 'y'.repeat(5000), stderr: '' }),
  });
  s.push({ role: 'assistant', content: 'done' });
  assert.equal(s.history.length, 4);
  const toolMsg = s.history.find((m) => m.role === 'tool');
  assert.ok(toolMsg.content.startsWith('{"truncated":true'));
  assert.equal(s.history.at(-1).content, 'done');
});

test('SessionStore drops oldest whole turns when over message/char budget', () => {
  const s = new SessionStore({ maxMessages: 4, maxChars: 100000 });
  s.push({ role: 'user', content: 'u1' });
  s.push({ role: 'assistant', content: 'a1' });
  s.push({ role: 'user', content: 'u2' });
  s.push({ role: 'assistant', content: 'a2' });
  s.push({ role: 'user', content: 'u3' });
  s.push({ role: 'assistant', content: 'a3' });
  assert.ok(s.history.length <= 4);
  assert.equal(s.history[0].role, 'user');
  assert.equal(s.history[0].content, 'u2');
  assert.equal(s.history.at(-1).content, 'a3');
});

test('SessionStore reset clears history and changes id', () => {
  const s = new SessionStore();
  s.push({ role: 'user', content: 'hi' });
  const id1 = s.id;
  s.reset();
  assert.equal(s.history.length, 0);
  assert.notEqual(s.id, id1);
});
