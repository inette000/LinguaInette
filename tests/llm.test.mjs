import test from 'node:test';
import assert from 'node:assert/strict';
import { chatCompletion } from '../src/llm.js';

test('OpenAI-compatible requests work without an API key', async () => {
    let request;
    const answer = await chatCompletion([{ role: 'user', content: 'Hello' }], {
        settings: { apiBase: 'https://example.test/v1/', apiModel: 'local-model', apiKey: '' },
        fetchImpl: async (url, init) => {
            request = { url, init };
            return { ok: true, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) };
        },
    });
    assert.equal(answer, 'OK');
    assert.equal(request.url, 'https://example.test/v1/chat/completions');
    assert.equal(request.init.headers.Authorization, undefined);
    assert.equal(JSON.parse(request.init.body).model, 'local-model');
});

test('API key is sent only when configured and non-success responses are reported', async () => {
    let authorization;
    await chatCompletion([{ role: 'user', content: 'Hello' }], {
        settings: { apiBase: 'https://example.test/v1', apiModel: 'model', apiKey: 'secret' },
        fetchImpl: async (_url, init) => {
            authorization = init.headers.Authorization;
            return { ok: false, status: 401, text: async () => 'unauthorized' };
        },
    }).then(() => assert.fail('Expected API failure'), (error) => assert.match(error.message, /Добавьте API-ключ/));
    assert.equal(authorization, 'Bearer secret');
});
