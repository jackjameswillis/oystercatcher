// Conversation sessions: in-memory history, reset by the "new session" hotkey.
// Prunes old turns and truncates oldest tool results first to stay inside the
// 8K context window.
import crypto from 'node:crypto';

export class SessionStore {
  constructor({ maxMessages = 40, maxChars = 16000 } = {}) {
    this.maxMessages = maxMessages; // ~20 user/assistant turns
    this.maxChars = maxChars;       // rough history budget (~4–5k tokens)
    this.reset();
  }

  reset() {
    this.id = crypto.randomUUID();
    this.messages = [];
  }

  get history() {
    return this.messages;
  }

  push(msg) {
    this.messages.push(msg);
    this._prune();
  }

  pop() {
    return this.messages.pop();
  }

  _size(msg) {
    return (msg.content?.length ?? 0)
      + (msg.tool_calls ? JSON.stringify(msg.tool_calls).length : 0)
      + 40;
  }

  _prune() {
    let total = this.messages.reduce((n, m) => n + this._size(m), 0);

    // 1. Truncate oldest tool results first.
    for (let i = 0; i < this.messages.length && total > this.maxChars; i++) {
      const m = this.messages[i];
      if (m.role !== 'tool') continue;
      const len = m.content?.length ?? 0;
      if (len <= 600) continue;
      const keep = Math.max(600, len - (total - this.maxChars));
      const preview = (m.content ?? '').slice(0, keep);
      const replacement = JSON.stringify({
        truncated: true,
        note: 'older tool output truncated',
        preview,
      });
      total -= len - replacement.length;
      m.content = replacement;
    }

    // 2. Drop oldest whole turns (units that start with a user message).
    while (
      this.messages.length > 1
      && (this.messages.length > this.maxMessages || total > this.maxChars)
    ) {
      // Drop any leading non-user messages (orphaned tool results etc.).
      const firstUser = this.messages.findIndex((m) => m.role === 'user');
      if (firstUser > 0) {
        for (let k = 0; k < firstUser; k++) total -= this._size(this.messages[k]);
        this.messages.splice(0, firstUser);
        continue;
      }
      if (firstUser === -1) {
        // No user messages at all; drop from the front, keeping the last one.
        total -= this._size(this.messages[0]);
        this.messages.shift();
        continue;
      }
      // Remove the oldest user unit, up to (not including) the next user message.
      const nextUser = this.messages.findIndex((m, i) => i > 0 && m.role === 'user');
      const dropCount = nextUser === -1 ? this.messages.length : nextUser;
      if (dropCount >= this.messages.length) break; // keep at least the current turn
      for (let k = 0; k < dropCount; k++) total -= this._size(this.messages[k]);
      this.messages.splice(0, dropCount);
    }
  }
}
