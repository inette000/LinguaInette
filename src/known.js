// Words the learner already knows: they stop being highlighted and drop out of "words to learn" lists.
const KEY = 'knownWords';

export const knownKey = (lang, lemma) => `${lang}:${String(lemma ?? '').toLowerCase()}`;

export function loadKnown(store) {
    const raw = store.getSetting(KEY, []);
    return new Set(Array.isArray(raw) ? raw : []);
}

/** Adds or removes one word and persists the set. Returns the updated Set. */
export function setKnown(store, known, lang, lemma, flag = true) {
    const key = knownKey(lang, lemma);
    if (flag) known.add(key); else known.delete(key);
    store.setSetting(KEY, [...known]);
    return known;
}
