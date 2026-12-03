import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorage } from '../src/storage.js';

class MemoryStorage {
    data = new Map();
    getItem(key) { return this.data.has(key) ? this.data.get(key) : null; }
    setItem(key, value) { this.data.set(key, String(value)); }
    removeItem(key) { this.data.delete(key); }
}

test('settings and records persist when IndexedDB is unavailable', async () => {
    const localStorage = new MemoryStorage();
    const store = createStorage({ localStorage });
    store.setSetting('theme', 'sepia');
    assert.equal(store.getSetting('theme'), 'sepia');
    assert.equal(store.getSetting('missing', 'default'), 'default');

    await store.saveBook({ id: 'book-1', title: 'Reader', chapters: [], progress: { percent: 5 } });
    await store.saveProgress('book-1', { chapter: 1, percent: 25, scrollTop: 140 });
    await store.saveCard({ id: 'en:read', word: 'read', lang: 'en' });
    await store.saveBookmark({ id: 'book-1:0:12', bookId: 'book-1', chapter: 0, offset: 12 });
    assert.equal((await store.getBook('book-1')).progress.percent, 25);
    assert.equal((await store.getBooks())[0].progress.chapter, 1);
    assert.equal((await store.getBooks()).length, 1);
    assert.equal((await store.getCard('en:read')).word, 'read');
    assert.equal((await store.getBookmarks('book-1'))[0].offset, 12);

    await store.deleteCard('en:read');
    await store.deleteBook('book-1');
    assert.equal(await store.getBook('book-1'), undefined);
    assert.deepEqual(await store.getBookmarks('book-1'), []);
    assert.deepEqual(await store.getCards(), []);
    assert.deepEqual(await store.getBooks(), []);
});

test('record writes reject missing primary keys', async () => {
    const store = createStorage({ localStorage: new MemoryStorage() });
    await assert.rejects(store.saveBook({ title: 'No id' }), /id/);
    await assert.rejects(store.saveCard({ word: 'No id' }), /id/);
    await assert.rejects(store.saveBookmark({ bookId: 'book' }), /id/);
});
