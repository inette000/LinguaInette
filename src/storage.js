const DB_NAME = 'linguatavern';
const DB_VERSION = 2;
const BOOKS = 'books';
const CARDS = 'cards';
const BOOKMARKS = 'bookmarks';
const PROGRESS = 'progress';
const SETTING_PREFIX = 'linguatavern:setting:';
const FALLBACK_PREFIX = 'linguatavern:data:';

function getLocalStorage(env) {
    if (env === globalThis && typeof window === 'undefined') return null;
    try { return env.localStorage || null; } catch { return null; }
}

export function createStorage(env = globalThis) {
    const local = getLocalStorage(env);
    let database;

    const readFallback = (name, fallback = []) => {
        try {
            const value = local?.getItem(FALLBACK_PREFIX + name);
            return value ? JSON.parse(value) : fallback;
        } catch (error) {
            console.warn(`Could not read local ${name} storage`, error);
            return fallback;
        }
    };
    const writeFallback = (name, value) => {
        if (!local) throw new Error('Local storage is unavailable; data cannot be saved.');
        local.setItem(FALLBACK_PREFIX + name, JSON.stringify(value));
    };

    function openDatabase() {
        if (!database) {
            database = new Promise((resolve) => {
                if (!env.indexedDB) { resolve(null); return; }
                let request;
                try { request = env.indexedDB.open(DB_NAME, DB_VERSION); }
                catch (error) {
                    console.warn('IndexedDB is unavailable; using local storage.', error);
                    resolve(null);
                    return;
                }
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(BOOKS)) db.createObjectStore(BOOKS, { keyPath: 'id' });
                    if (!db.objectStoreNames.contains(CARDS)) db.createObjectStore(CARDS, { keyPath: 'id' });
                    if (!db.objectStoreNames.contains(BOOKMARKS)) db.createObjectStore(BOOKMARKS, { keyPath: 'id' });
                    if (!db.objectStoreNames.contains(PROGRESS)) db.createObjectStore(PROGRESS, { keyPath: 'bookId' });
                };
                request.onsuccess = () => {
                    request.result.onversionchange = () => request.result.close();
                    resolve(request.result);
                };
                request.onerror = () => {
                    console.warn('Could not open IndexedDB; using local storage.', request.error);
                    resolve(null);
                };
                request.onblocked = () => {
                    console.warn('IndexedDB upgrade is blocked; using local storage.');
                    resolve(null);
                };
            });
        }
        return database;
    }

    async function run(storeName, mode, action, fallbackAction) {
        const db = await openDatabase();
        if (!db) return fallbackAction();
        return new Promise((resolve, reject) => {
            let tx;
            try {
                tx = db.transaction(storeName, mode);
                const request = action(tx.objectStore(storeName));
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
            } catch (error) { reject(error); }
        });
    }

    function fallbackItems(name) {
        const items = readFallback(name);
        return Array.isArray(items) ? items : [];
    }

    async function getProgress(bookId) {
        return run(PROGRESS, 'readonly', (store) => store.get(bookId), () => fallbackItems('progress').find((entry) => entry.bookId === bookId));
    }

    async function putProgress(bookId, progress) {
        const record = { bookId, ...progress };
        return run(PROGRESS, 'readwrite', (store) => store.put(record), () => {
            const items = fallbackItems('progress');
            const index = items.findIndex((entry) => entry.bookId === bookId);
            if (index < 0) items.push(record); else items[index] = record;
            writeFallback('progress', items);
            return bookId;
        });
    }

    return {
        getSetting(key, fallback = null) {
            try {
                const raw = local?.getItem(SETTING_PREFIX + key);
                return raw === null || raw === undefined ? fallback : JSON.parse(raw);
            } catch (error) {
                console.warn(`Could not read setting "${key}".`, error);
                return fallback;
            }
        },
        setSetting(key, value) {
            if (!local) throw new Error('Local storage is unavailable; settings cannot be saved.');
            local.setItem(SETTING_PREFIX + key, JSON.stringify(value));
        },
        async getBooks() {
            const [books, progress] = await Promise.all([
                run(BOOKS, 'readonly', (store) => store.getAll(), () => fallbackItems('books')),
                run(PROGRESS, 'readonly', (store) => store.getAll(), () => fallbackItems('progress')),
            ]);
            const byBook = new Map(progress.map((entry) => [entry.bookId, entry]));
            return books.map((book) => ({ ...book, progress: byBook.get(book.id) || book.progress }));
        },
        async getBook(id) {
            const [book, progress] = await Promise.all([
                run(BOOKS, 'readonly', (store) => store.get(id), () => fallbackItems('books').find((entry) => entry.id === id)),
                getProgress(id),
            ]);
            return book ? { ...book, progress: progress || book.progress } : undefined;
        },
        async saveBook(book) {
            if (!book?.id) throw new TypeError('A book must have an id.');
            const result = await run(BOOKS, 'readwrite', (store) => store.put(book), () => {
                const items = fallbackItems('books');
                const index = items.findIndex((item) => item.id === book.id);
                if (index < 0) items.push(book); else items[index] = book;
                writeFallback('books', items);
                return book.id;
            });
            if (book.progress) await putProgress(book.id, book.progress);
            return result;
        },
        async saveProgress(bookId, progress) {
            if (!bookId) throw new TypeError('A progress record must have a bookId.');
            return putProgress(bookId, progress);
        },
        async deleteBook(id) {
            await run(BOOKS, 'readwrite', (store) => store.delete(id), () => {
                writeFallback('books', fallbackItems('books').filter((book) => book.id !== id));
            });
            await run(PROGRESS, 'readwrite', (store) => store.delete(id), () => {
                writeFallback('progress', fallbackItems('progress').filter((entry) => entry.bookId !== id));
            });
            const bookmarks = await this.getBookmarks(id);
            await Promise.all(bookmarks.map((bookmark) => this.deleteBookmark(bookmark.id)));
        },
        async getCards() {
            return run(CARDS, 'readonly', (store) => store.getAll(), () => fallbackItems('cards'));
        },
        async getCard(id) {
            return run(CARDS, 'readonly', (store) => store.get(id), () => fallbackItems('cards').find((card) => card.id === id));
        },
        async saveCard(card) {
            if (!card?.id) throw new TypeError('A card must have an id.');
            return run(CARDS, 'readwrite', (store) => store.put(card), () => {
                const items = fallbackItems('cards');
                const index = items.findIndex((item) => item.id === card.id);
                if (index < 0) items.push(card); else items[index] = card;
                writeFallback('cards', items);
                return card.id;
            });
        },
        async deleteCard(id) {
            return run(CARDS, 'readwrite', (store) => store.delete(id), () => {
                writeFallback('cards', fallbackItems('cards').filter((card) => card.id !== id));
            });
        },
        async getBookmarks(bookId) {
            const all = await run(BOOKMARKS, 'readonly', (store) => store.getAll(), () => fallbackItems('bookmarks'));
            return bookId ? all.filter((bookmark) => bookmark.bookId === bookId) : all;
        },
        async saveBookmark(bookmark) {
            if (!bookmark?.bookId || !bookmark?.id) throw new TypeError('A bookmark must have an id and bookId.');
            return run(BOOKMARKS, 'readwrite', (store) => store.put(bookmark), () => {
                const items = fallbackItems('bookmarks');
                const index = items.findIndex((item) => item.id === bookmark.id);
                if (index < 0) items.push(bookmark); else items[index] = bookmark;
                writeFallback('bookmarks', items);
                return bookmark.id;
            });
        },
        async deleteBookmark(id) {
            return run(BOOKMARKS, 'readwrite', (store) => store.delete(id), () => {
                writeFallback('bookmarks', fallbackItems('bookmarks').filter((bookmark) => bookmark.id !== id));
            });
        },
    };
}

export const storage = createStorage();
