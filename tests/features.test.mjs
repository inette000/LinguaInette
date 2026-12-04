import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setData, chapterVocabulary, levelFromSetting } from '../src/levels.js';
import { detectLanguage } from '../src/text.js';
import { extractUrl, isLinkOnlyShare, markdownToText, parseArticleResponse, fetchArticle } from '../src/article.js';
import { loadKnown, setKnown, knownKey } from '../src/known.js';
import { addReadingTime, readingSecondsToday, formatMinutes, logActivity } from '../src/activity.js';
import { parseEpub, processShareTarget, addArticleFromUrl } from '../src/reader.js';
import { createStorage } from '../src/storage.js';
import { storedZip } from './zip-helper.mjs';

const D = new URL('../data/', import.meta.url);
const read = (n) => JSON.parse(fs.readFileSync(new URL(n, D), 'utf8'));
setData({ en: read('en_cefr.json'), forms: read('en_forms.json'), zh: read('zh_hsk.json'), chars: read('zh_chars.json') });

class MemoryStorage {
    data = new Map();
    getItem(key) { return this.data.has(key) ? this.data.get(key) : null; }
    setItem(key, value) { this.data.set(key, String(value)); }
    removeItem(key) { this.data.delete(key); }
}
const memoryStore = () => createStorage({ localStorage: new MemoryStorage() });

test('language detection tells Chinese from English and stays quiet when unsure', () => {
    assert.equal(detectLanguage('The old tavern stood at the edge of the village for many years.'), 'en');
    assert.equal(detectLanguage('我今天去学校学习汉语，老师说我的发音很好，我们一起读书。'), 'zh');
    assert.equal(detectLanguage('Это текст на русском языке, его нельзя прочитать как английский.'), '');
    assert.equal(detectLanguage('Hi'), '');
});

test('known words persist and are keyed per language', () => {
    const store = memoryStore();
    const known = loadKnown(store);
    setKnown(store, known, 'en', 'Tavern');
    setKnown(store, known, 'zh', '学习');
    assert.ok(loadKnown(store).has(knownKey('en', 'tavern')));
    setKnown(store, known, 'en', 'tavern', false);
    assert.deepEqual([...loadKnown(store)], ['zh:学习']);
});

test('chapter vocabulary lists unknown words above the level, most frequent first, with an example', () => {
    const text = 'The ominous fireplace glowed. Nobody liked the ominous fireplace. He saw a cat. A peculiar lantern hung there.';
    const words = chapterVocabulary(text, 'en', levelFromSetting('en', 'B1'));
    const keys = words.map((word) => word.key);
    assert.ok(keys.includes('ominous'));
    assert.ok(!keys.includes('cat'));
    const ominous = words.find((word) => word.key === 'ominous');
    assert.equal(ominous.count, 2);
    assert.match(ominous.example, /ominous/);
    assert.ok(words[0].count >= words.at(-1).count);
    const skipped = chapterVocabulary(text, 'en', 3, { skip: (key) => key === 'ominous' });
    assert.ok(!skipped.some((word) => word.key === 'ominous'));
    const zh = chapterVocabulary('我喜欢学习汉语。老师很好。', 'zh', 1);
    assert.ok(zh.every((word) => word.level > 1));
});

test('reading time accumulates per day and the first minute counts for the streak', () => {
    const store = memoryStore();
    const now = new Date('2026-03-04T10:00:00').getTime();
    assert.equal(addReadingTime(store, 30, now), 30);
    assert.equal(readingSecondsToday(store, now), 30);
    assert.deepEqual(store.getSetting('activityDays', {}), {});
    addReadingTime(store, 45, now);
    assert.equal(Object.values(store.getSetting('activityDays', {})).reduce((a, b) => a + b, 0), 1);
    assert.equal(readingSecondsToday(store, now + 86400000), 0);
    assert.equal(addReadingTime(store, 0, now), 0);
    logActivity(store, 'review');
    assert.equal(store.getSetting('reviewedTotal', 0), 1);
    assert.equal(formatMinutes(3725), '1 ч 2 мин');
    assert.equal(formatMinutes(540), '9 мин');
});

test('links are recognised, also inside shared text', () => {
    assert.equal(extractUrl('Great read: https://example.com/a/b?x=1.'), 'https://example.com/a/b?x=1');
    assert.equal(extractUrl('no link'), '');
    assert.ok(isLinkOnlyShare('How to learn English\nhttps://example.com/article'));
    assert.ok(!isLinkOnlyShare(`${'word '.repeat(60)} https://example.com`));
});

test('markdown from the reader service becomes plain paragraphs', () => {
    const md = '# Heading\n\n![img](https://x/y.png)\n\nA **bold** [link](https://a.b) here.\n\n* item one\n* item two\n\n> quoted line\n\n---\n\nSee `code` and *italic* text.';
    const text = markdownToText(md);
    assert.equal(text, 'Heading\n\nA bold link here.\n\nitem one\nitem two\n\nquoted line\n\nSee code and italic text.');
});

test('article responses are parsed from JSON and from plain text', () => {
    const body = 'The village had a tavern. '.repeat(10);
    const fromJson = parseArticleResponse({ code: 200, data: { title: 'Tavern', content: body } });
    assert.equal(fromJson.title, 'Tavern');
    const plain = parseArticleResponse(`Title: Plain title\n\nURL Source: https://x.y\n\nMarkdown Content:\n${body}`);
    assert.equal(plain.title, 'Plain title');
    assert.ok(!plain.content.includes('URL Source'));
    assert.throws(() => parseArticleResponse({ data: { title: 'x', content: 'short' } }), /Не удалось получить текст/);
});

test('fetchArticle and addArticleFromUrl save the article as a book', async () => {
    const body = 'A stranger arrived at dusk, carrying a peculiar lantern. '.repeat(8);
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push([String(url), options.headers.Accept]);
        return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ data: { title: 'Dusk', content: body } }) };
    };
    const store = memoryStore();
    const book = await addArticleFromUrl('https://example.com/post', store, 'en', fetchImpl);
    assert.deepEqual(calls, [['https://r.jina.ai/https://example.com/post', 'application/json']]);
    assert.equal(book.title, 'Dusk');
    assert.equal(book.sourceUrl, 'https://example.com/post');
    assert.equal((await store.getBooks()).length, 1);
    await assert.rejects(fetchArticle('not a link', { fetchImpl }), /http/);
    await assert.rejects(fetchArticle('https://a.b', { fetchImpl: async () => ({ ok: false, status: 429, headers: { get: () => '' } }) }), /429/);
    await assert.rejects(fetchArticle('https://a.b', { fetchImpl: async () => { throw new Error('offline'); } }), /нужен интернет/);
});

test('a link shared as plain text is offered for download instead of being saved as a book', async () => {
    const store = memoryStore();
    const shared = await processShareTarget('?text=Nice%20article%0Ahttps%3A%2F%2Fexample.com%2Fp', store, 'en');
    assert.equal(shared.book, null);
    assert.equal(shared.sharedUrl, 'https://example.com/p');
    assert.match(shared.notice, /Загрузить/);
    assert.equal((await store.getBooks()).length, 0);
});

test('EPUB gets its real title, author and chapter names from the table of contents', async () => {
    const opf = '<package><metadata><dc:title>The Tavern</dc:title><dc:creator>A. Writer</dc:creator></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="a.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="b.xhtml" media-type="application/xhtml+xml"/><item id="c3" href="c.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine></package>';
    const nav = '<html><body><nav epub:type="toc"><ol><li><a href="a.xhtml">The Arrival</a></li><li><a href="b.xhtml#x">Night &amp; Fire</a></li></ol></nav></body></html>';
    const bytes = await storedZip({
        'OPS/book.opf': opf,
        'OPS/nav.xhtml': nav,
        'OPS/a.xhtml': '<p>First chapter text here.</p>',
        'OPS/b.xhtml': '<p>Second chapter text here.</p>',
        'OPS/c.xhtml': '<h1>Heading Fallback</h1><p>Third chapter text here.</p>',
    });
    const book = await parseEpub(bytes, 'file.epub');
    assert.equal(book.title, 'The Tavern');
    assert.equal(book.author, 'A. Writer');
    assert.deepEqual(book.chapters.map((chapter) => chapter.title), ['The Arrival', 'Night & Fire', 'Heading Fallback']);
    const ncx = await storedZip({
        'OEBPS/content.opf': '<package><manifest><item id="a" href="x.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
        'OEBPS/toc.ncx': '<ncx><navMap><navPoint><navLabel><text>Old Style Title</text></navLabel><content src="x.xhtml"/></navPoint></navMap></ncx>',
        'OEBPS/x.xhtml': '<p>Body text of the chapter.</p>',
    });
    assert.equal((await parseEpub(ncx, 'f.epub')).chapters[0].title, 'Old Style Title');
});
