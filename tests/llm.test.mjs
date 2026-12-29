import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  normalizeBaseUrl, validateBaseUrl, chatCompletionsUrl, modelsUrl,
  authHeaders, requestHeaders, validateModelSettings, resolveLlm, publicModelSettings,
  resolveProbeKey, resolveSavedKey,
  listRemoteModels, testRemoteConnection, LOCAL_MODEL_ALIAS, USER_AGENT,
  PROVIDER_PRESETS, findPresetByBaseUrl, isOpencodeEndpoint,
} from '../src/main/llm.js';
import { chatCompletion, chatCompletionStream } from '../src/main/server.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, baseUrl: `http://127.0.0.1:${srv.address().port}` });
    });
  });
}

function stopServer(srv) {
  return new Promise((resolve) => srv.close(resolve));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

test('normalizeBaseUrl follows the OpenAI base-URL convention', () => {
  assert.equal(normalizeBaseUrl(''), '');
  assert.equal(normalizeBaseUrl('https://api.openai.com'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('https://api.openai.com/'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('https://openrouter.ai/api/v1/'), 'https://openrouter.ai/api/v1');
  assert.equal(
    normalizeBaseUrl('https://api.openai.com/v1/chat/completions'),
    'https://api.openai.com/v1',
  );
  assert.equal(normalizeBaseUrl('http://localhost:11434'), 'http://localhost:11434/v1');
  assert.equal(normalizeBaseUrl('localhost:11434'), 'http://localhost:11434/v1');
  assert.equal(normalizeBaseUrl('  http://192.168.1.5:8082/v1  '), 'http://192.168.1.5:8082/v1');
  assert.equal(normalizeBaseUrl('file:///etc/passwd'), '');
  assert.equal(normalizeBaseUrl('not a url'), '');
});

test('validateBaseUrl reports friendly errors and normalized value', () => {
  assert.deepEqual(validateBaseUrl('').ok, false);
  assert.deepEqual(validateBaseUrl('ftp://example.com/v1').ok, false);
  const ok = validateBaseUrl('https://example.com');
  assert.equal(ok.ok, true);
  assert.equal(ok.baseUrl, 'https://example.com/v1');
  assert.equal(chatCompletionsUrl('https://example.com'), 'https://example.com/v1/chat/completions');
  assert.equal(chatCompletionsUrl('http://127.0.0.1:8082'), 'http://127.0.0.1:8082/v1/chat/completions');
  assert.equal(modelsUrl('https://example.com'), 'https://example.com/v1/models');
});

test('authHeaders adds Bearer only when a key is present', () => {
  assert.deepEqual(authHeaders(''), {});
  assert.deepEqual(authHeaders('   '), {});
  assert.deepEqual(authHeaders(null), {});
  assert.deepEqual(authHeaders(' sk-test '), { Authorization: 'Bearer sk-test' });
  assert.deepEqual(requestHeaders('sk-test'), {
    'User-Agent': USER_AGENT, Authorization: 'Bearer sk-test',
  });
  assert.deepEqual(requestHeaders('', { sessionId: 'ses_1' }), {
    'User-Agent': USER_AGENT, 'x-opencode-session': 'ses_1',
  });
});

test('provider presets include OpenCode Go and match URLs', () => {
  const go = PROVIDER_PRESETS.find((p) => p.id === 'opencode-go');
  assert.equal(go.baseUrl, 'https://opencode.ai/inference/go/openai/v1');
  assert.equal(findPresetByBaseUrl('https://opencode.ai/inference/go/openai/v1')?.id, 'opencode-go');
  assert.equal(
    findPresetByBaseUrl('https://opencode.ai/inference/go/openai/v1/chat/completions')?.id,
    'opencode-go',
  );
  assert.equal(findPresetByBaseUrl('http://localhost:11434')?.id, 'ollama');
  assert.equal(findPresetByBaseUrl('https://custom.example/v1'), null);
  assert.equal(isOpencodeEndpoint(go.baseUrl), true);
  assert.equal(isOpencodeEndpoint('https://opencode.ai/inference/openai/v1'), true);
  assert.equal(isOpencodeEndpoint('https://api.openai.com/v1'), false);
});

test('validateModelSettings / resolveLlm handle local and custom providers', () => {
  const local = validateModelSettings({ provider: 'local', baseUrl: '', model: '' });
  assert.equal(local.ok, true);
  assert.deepEqual(local.value, { provider: 'local', baseUrl: '', model: '' });
  // Custom fields are preserved (and normalised) when saved in local mode.
  const kept = validateModelSettings({
    provider: 'local', baseUrl: 'https://api.example.com', model: 'm1',
  });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.value, {
    provider: 'local', baseUrl: 'https://api.example.com/v1', model: 'm1',
  });
  assert.equal(resolveLlm({ provider: 'local' }).provider, 'local');
  assert.equal(resolveLlm({ provider: 'local' }).model, LOCAL_MODEL_ALIAS);

  const missing = validateModelSettings({ provider: 'custom', baseUrl: '', model: '' });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors.map((e) => e.field), ['baseUrl', 'model']);

  const good = validateModelSettings({
    provider: 'custom',
    baseUrl: ' https://api.example.com ',
    model: ' gpt-test ',
  });
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, {
    provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'gpt-test',
  });
  const resolved = resolveLlm({ ...good.value, apiKey: ' secret ' });
  assert.equal(resolved.configured, true);
  assert.equal(resolved.baseUrl, 'https://api.example.com/v1');
  assert.equal(resolved.model, 'gpt-test');
  assert.equal(resolved.apiKey, 'secret');

  const openai = resolveLlm({
    provider: 'custom', baseUrl: 'https://api.openai.com', model: 'gpt-test',
  });
  assert.equal(openai.maxTokensField, 'max_completion_tokens');
  assert.deepEqual(openai.sampling, {});
  const ollama = resolveLlm({
    provider: 'custom', baseUrl: 'http://localhost:11434', model: 'llama',
  });
  assert.equal(ollama.maxTokensField, 'max_tokens');
  assert.deepEqual(ollama.sampling, { temperature: 0, seed: 42 });
  const custom = resolveLlm({
    provider: 'custom', baseUrl: 'https://custom.example/v1', model: 'm',
  });
  assert.equal(custom.maxTokensField, 'max_tokens');
  assert.deepEqual(custom.sampling, {});

  const unconfigured = resolveLlm({ provider: 'custom', baseUrl: 'ftp://x', model: 'm' });
  assert.equal(unconfigured.configured, false);
  assert.ok(unconfigured.error);

  const pub = publicModelSettings({ provider: 'custom', baseUrl: 'https://x/v1', model: 'm', apiKey: 'k' });
  assert.deepEqual(pub, {
    provider: 'custom', baseUrl: 'https://x/v1', model: 'm', hasApiKey: true,
  });
  assert.equal('apiKey' in pub, false);
  assert.equal(publicModelSettings({ provider: 'local' }).hasApiKey, false);
});

test('saved API keys are only reused for the endpoint they belong to', () => {
  const stored = {
    storedKey: 'sk-saved',
    storedBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
  };
  assert.equal(resolveProbeKey({
    ...stored,
    explicitKey: ' sk-new ',
    targetBaseUrl: 'https://api.openai.com/v1',
  }), 'sk-new');
  assert.equal(resolveProbeKey({
    ...stored,
    explicitKey: null,
    targetBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
  }), 'sk-saved');
  assert.equal(resolveProbeKey({
    ...stored,
    explicitKey: null,
    targetBaseUrl: 'https://api.openai.com/v1',
  }), '');
  assert.equal(resolveProbeKey({
    ...stored,
    explicitKey: null,
    targetBaseUrl: 'https://opencode.ai/inference/go/openai/v1/',
  }), 'sk-saved');

  assert.deepEqual(resolveSavedKey({
    explicitKey: ' sk-typed ',
    storedKey: 'sk-saved',
    prevBaseUrl: 'https://a.example/v1',
    nextBaseUrl: 'https://b.example/v1',
  }), { key: 'sk-typed', patch: 'sk-typed' });
  const kept = resolveSavedKey({
    explicitKey: null,
    storedKey: 'sk-env',
    prevBaseUrl: 'https://a.example/v1',
    nextBaseUrl: 'https://a.example/v1/',
  });
  assert.deepEqual(kept, { key: 'sk-env', patch: undefined });
  assert.deepEqual(resolveSavedKey({
    explicitKey: null,
    storedKey: 'sk-env',
    prevBaseUrl: 'https://a.example/v1',
    nextBaseUrl: 'https://b.example/v1',
  }), { key: '', patch: '' });
});

test('listRemoteModels and testRemoteConnection talk to a custom endpoint', async () => {
  const seen = [];
  const { srv, baseUrl } = await startServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta' }, { id: 'alpha' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.headers.authorization !== 'Bearer secret') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"bad key"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  try {
    const models = await listRemoteModels({ baseUrl, apiKey: 'secret' });
    assert.deepEqual(models, [
      { id: 'alpha', label: 'alpha' },
      { id: 'beta', label: 'beta' },
    ]);

    const ok = await testRemoteConnection({ baseUrl, apiKey: 'secret', model: 'alpha' });
    assert.equal(ok.ok, true);
    assert.match(ok.message, /Connected in \d+ ms/);

    const bad = await testRemoteConnection({ baseUrl, apiKey: 'wrong', model: 'alpha' });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /HTTP 401/);

    const chat = seen.find((s) => s.url === '/v1/chat/completions' && s.auth === 'Bearer secret');
    assert.equal(JSON.parse(chat.body).model, 'alpha');

    const noKey = await listRemoteModels({ baseUrl });
    assert.ok(noKey.some((m) => m.id === 'alpha'));
    const modelsReq = seen.find((s) => s.url === '/v1/models' && !s.auth);
    assert.ok(modelsReq);
  } finally {
    await stopServer(srv);
  }
});

test('listRemoteModels filters non-chat models and builds friendly labels', async () => {
  const { srv, baseUrl } = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { id: 'chat-1', name: 'Chat One', type: 'chat', capabilities: { tools: { supported: true } } },
        { id: 'embed-1', name: 'Embed', type: 'embedding' },
        { id: 'dec-1', type: 'decision', capabilities: { tools: { supported: false } } },
        { id: 'no-tools', name: 'No Tools', capabilities: { tools: { supported: false } } },
        { id: 'plain' },
      ],
    }));
  });
  try {
    const models = await listRemoteModels({ baseUrl });
    assert.deepEqual(models, [
      { id: 'chat-1', label: 'Chat One (chat-1)' },
      { id: 'plain', label: 'plain' },
    ]);
  } finally {
    await stopServer(srv);
  }
});

test('chatCompletion and chatCompletionStream send model + API key', async () => {
  const seen = [];
  const { srv, baseUrl } = await startServer(async (req, res) => {
    const body = await readBody(req);
    const json = JSON.parse(body);
    seen.push({
      url: req.url,
      auth: req.headers.authorization,
      ua: req.headers['user-agent'],
      session: req.headers['x-opencode-session'],
      json,
    });
    if (!json.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'hello' } }],
        usage: { total_tokens: 3 },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunks = [
      { choices: [{ delta: { content: 'Hi' } }] },
      {
        choices: [{
          delta: {
            content: ' there',
            tool_calls: [{
              index: 0, id: 'call_1', type: 'function',
              function: { name: 'bash', arguments: '{"command":' },
            }],
          },
        }],
      },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] } }] },
    ];
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  try {
    const r = await chatCompletion(baseUrl, [{ role: 'user', content: 'hi' }], {
      model: 'remote-model', apiKey: 'k1', maxTokens: 5,
    });
    assert.equal(r.text, 'hello');
    const req1 = seen[0];
    assert.equal(req1.url, '/v1/chat/completions');
    assert.equal(req1.auth, 'Bearer k1');
    assert.equal(req1.ua, USER_AGENT);
    assert.equal(req1.session, undefined);
    assert.equal(req1.json.model, 'remote-model');

    const previews = [];
    const s = await chatCompletionStream(baseUrl, [{ role: 'user', content: 'hi' }], {
      model: 'remote-model',
      apiKey: 'k2',
      sessionId: 'ses_abc',
      includeUsage: false,
      onContent: (t) => previews.push(t),
    });
    assert.equal(s.text, 'Hi there');
    assert.deepEqual(previews, ['Hi', 'Hi there']);
    assert.equal(s.toolCalls.length, 1);
    assert.equal(s.toolCalls[0].id, 'call_1');
    assert.equal(s.toolCalls[0].function.name, 'bash');
    assert.equal(s.toolCalls[0].function.arguments, '{"command":"ls"}');
    const req2 = seen[1];
    assert.equal(req2.auth, 'Bearer k2');
    assert.equal(req2.ua, USER_AGENT);
    assert.equal(req2.session, 'ses_abc');
    assert.equal(req2.json.model, 'remote-model');
    assert.equal('stream_options' in req2.json, false);
  } finally {
    await stopServer(srv);
  }
});

test('chat requests use provider sampling defaults and token-limit field', async () => {
  const seen = [];
  const { srv, baseUrl } = await startServer(async (req, res) => {
    const body = await readBody(req);
    seen.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  try {
    await chatCompletionStream(baseUrl, [{ role: 'user', content: 'hi' }], {
      model: 'openai-model',
      maxTokens: 12,
      maxTokensField: 'max_completion_tokens',
      sampling: {},
      includeUsage: false,
    });
    assert.equal(seen[0].max_completion_tokens, 12);
    assert.equal('max_tokens' in seen[0], false);
    assert.equal('temperature' in seen[0], false);
    assert.equal('seed' in seen[0], false);

    await chatCompletionStream(baseUrl, [{ role: 'user', content: 'hi' }], {
      model: 'ollama-model',
      maxTokens: 12,
      sampling: { temperature: 0, seed: 42 },
      includeUsage: false,
    });
    assert.equal(seen[1].temperature, 0);
    assert.equal(seen[1].seed, 42);
    assert.equal(seen[1].max_tokens, 12);
  } finally {
    await stopServer(srv);
  }
});

test('testRemoteConnection uses the preset token-limit field and omits defaults', async () => {
  let body;
  const fakeFetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const res = await testRemoteConnection({
    baseUrl: 'https://api.openai.com', model: 'gpt-test', fetchImpl: fakeFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(body.max_completion_tokens, 4);
  assert.equal('max_tokens' in body, false);
  assert.equal('temperature' in body, false);
  assert.equal('seed' in body, false);
});

test('chatCompletionStream falls back to a plain JSON response', async () => {
  const { srv, baseUrl } = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'plain reply' } }] }));
  });
  try {
    const previews = [];
    const r = await chatCompletionStream(baseUrl, [{ role: 'user', content: 'hi' }], {
      model: 'm', onContent: (t) => previews.push(t),
    });
    assert.equal(r.text, 'plain reply');
    assert.deepEqual(previews, ['plain reply']);
    assert.equal(r.toolCalls, null);
  } finally {
    await stopServer(srv);
  }
});
