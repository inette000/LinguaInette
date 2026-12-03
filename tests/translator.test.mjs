import test from 'node:test';
import assert from 'node:assert/strict';
import { translateSentence } from '../src/translator.js';

function memoryStorage() {
    const values = new Map();
    return {
        getSetting(key, fallback) { return values.get(key) ?? fallback; },
        setSetting(key, value) { values.set(key, value); },
    };
}

test('known sentence translations are served from the bundled offline bank and cached locally', async () => {
    const storage = memoryStorage();
    let lookups = 0;
    const options = {
        storage,
        bankLookup: async () => { lookups++; return 'Ты сегодня проверял почту?'; },
        fetchImpl: async () => { throw new Error('Should not use the network'); },
    };
    const first = await translateSentence('Have you checked your email today?', options);
    const second = await translateSentence('Have you checked your email today?', options);
    assert.equal(first.text, 'Ты сегодня проверял почту?');
    assert.equal(first.source, 'offline-bank');
    assert.equal(second.cached, true);
    assert.equal(lookups, 1);
});

test('unmatched sentences use the non-LLM translation endpoint and cache the result', async () => {
    const storage = memoryStorage();
    let requests = 0;
    const options = {
        storage,
        bankLookup: async () => null,
        fetchImpl: async (input) => {
            requests++;
            const url = new URL(input);
            assert.equal(url.origin, 'https://api.mymemory.translated.net');
            assert.equal(url.searchParams.get('langpair'), 'en|ru');
            return Response.json({ responseStatus: 200, responseData: { translatedText: 'J&#39;aime &amp; bien.' } });
        },
    };
    const first = await translateSentence('A sentence not in the local bank.', options);
    const second = await translateSentence('A sentence not in the local bank.', options);
    assert.equal(first.text, "J'aime & bien.");
    assert.equal(first.source, 'online-translation');
    assert.equal(second.cached, true);
    assert.equal(requests, 1);
});

test('unmatched text has an explicit offline error when the network is unavailable', async () => {
    await assert.rejects(translateSentence('An unavailable phrase.', {
        storage: memoryStorage(),
        bankLookup: async () => null,
        fetchImpl: async () => { throw new TypeError('offline'); },
    }), /нет офлайн-перевода/);
});
