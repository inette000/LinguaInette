import { sentencesFor } from './bank.js';
import { storage as defaultStorage } from './storage.js';

const CACHE_KEY = 'sentenceTranslations';
const MAX_CACHE = 120;
const inFlight = new Map();
const encoder = new TextEncoder();

function normalize(text) {
    return String(text ?? '').trim().toLowerCase().replace(/’/g, '\'').replace(/\s+/g, ' ');
}

async function offlineSentenceTranslation(text, lang) {
    if (lang !== 'en') return null;
    for (let level = 1; level <= 6; level++) {
        const entries = await sentencesFor('en', level);
        const match = entries.find((entry) => normalize(entry.t) === normalize(text) && entry.tr);
        if (match) return match.tr;
    }
    return null;
}

function splitRequest(text, maxBytes = 450) {
    const pieces = [];
    let current = '';
    const tokens = String(text).match(/\s+|[^\s]+/gu) || [];
    for (const token of tokens) {
        if (encoder.encode(current + token).length <= maxBytes) {
            current += token;
            continue;
        }
        if (current.trim()) pieces.push(current.trim());
        current = '';
        for (const character of token) {
            if (encoder.encode(current + character).length > maxBytes && current) {
                pieces.push(current);
                current = '';
            }
            current += character;
        }
    }
    if (current.trim()) pieces.push(current.trim());
    return pieces;
}

function decodeEntities(value) {
    return String(value).replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (entity, name) => {
        const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', '#39': '\'' };
        if (named[name.toLowerCase()]) return named[name.toLowerCase()];
        const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    });
}

async function translateOnline(text, lang, fetchImpl) {
    if (typeof fetchImpl !== 'function') throw new Error('Онлайн-переводчик недоступен в этом браузере.');
    const chunks = splitRequest(text);
    const translated = [];
    for (const chunk of chunks) {
        const url = new URL('https://api.mymemory.translated.net/get');
        url.searchParams.set('q', chunk);
        url.searchParams.set('langpair', `${lang === 'zh' ? 'zh-CN' : 'en'}|ru`);
        let response;
        try {
            response = await fetchImpl(url);
        } catch (error) {
            throw new Error(`Для этой фразы нет офлайн-перевода; онлайн-переводчик недоступен: ${error.message}`);
        }
        if (!response.ok) throw new Error(`Онлайн-переводчик вернул HTTP ${response.status}.`);
        const data = await response.json();
        if (data.responseStatus !== 200 || !data.responseData?.translatedText) {
            throw new Error(data.responseDetails || 'Онлайн-переводчик не смог перевести предложение.');
        }
        translated.push(decodeEntities(data.responseData.translatedText));
    }
    return translated.join(lang === 'zh' ? '' : ' ');
}

function saveCachedTranslation(storage, cache, key, value) {
    cache[key] = { ...value, savedAt: Date.now() };
    const entries = Object.entries(cache).sort((a, b) => a[1].savedAt - b[1].savedAt);
    while (entries.length > MAX_CACHE) delete cache[entries.shift()[0]];
    storage.setSetting(CACHE_KEY, cache);
}

/** Uses the bundled sentence translations first, then a non-LLM translator on explicit request. */
export async function translateSentence(text, {
    lang = 'en',
    storage = defaultStorage,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    bankLookup = offlineSentenceTranslation,
} = {}) {
    const source = String(text ?? '').trim();
    if (!source) return { text: '', source: 'offline-bank' };
    if (!['en', 'zh'].includes(lang)) throw new Error('Для перевода поддерживаются английский и китайский языки.');
    const key = `${lang}|ru|${normalize(source)}`;
    const cache = storage.getSetting(CACHE_KEY, {});
    if (cache[key]?.text) return { ...cache[key], cached: true };
    if (inFlight.has(key)) return inFlight.get(key);

    const job = (async () => {
        const offline = await bankLookup(source, lang);
        const result = offline
            ? { text: offline, source: 'offline-bank' }
            : { text: await translateOnline(source, lang, fetchImpl), source: 'online-translation' };
        saveCachedTranslation(storage, cache, key, result);
        return result;
    })();
    inFlight.set(key, job);
    try { return await job; }
    finally { inFlight.delete(key); }
}
