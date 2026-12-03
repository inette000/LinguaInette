import { lookupEn, lookupZh, loadData, EN_LEVELS, analyzeTextLevels, combineTextLevelProfiles } from './levels.js';
import { tokenize, escapeHtml, sentenceAt } from './text.js';
import { storage as defaultStorage } from './storage.js';
import { chatCompletion, rewriteParagraph } from './llm.js';
import * as speech from './speech.js';
import { translateSentence } from './translator.js';

const MIME_TEXT = 'text/plain';
const definitionCache = new Map();
const MEDIA_TYPES = {
    '.avif': 'image/avif',
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
};
const RICH_TAGS = new Set([
    'a', 'abbr', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'cite', 'code',
    'dd', 'del', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3',
    'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 'q', 'ruby', 'rp',
    'rt', 's', 'section', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody',
    'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]);
const STYLE_PROPERTIES = new Set([
    'background-color', 'border', 'border-bottom', 'border-left', 'border-radius',
    'border-top', 'color', 'display', 'font-family', 'font-size', 'font-style',
    'font-variant', 'font-weight', 'letter-spacing', 'line-height', 'list-style',
    'list-style-type', 'margin', 'margin-bottom', 'margin-left', 'margin-right',
    'margin-top', 'max-height', 'max-width', 'min-height', 'min-width', 'padding',
    'padding-bottom', 'padding-left', 'padding-right', 'padding-top', 'text-align',
    'text-decoration', 'text-indent', 'text-transform', 'vertical-align', 'white-space',
    'width', 'height', 'word-spacing',
]);

export function textFromHtml(html) {
    return String(html)
        .replace(/<(script|style|nav|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<\/(p|div|section|article|h[1-6]|li|br|tr)\s*>/gi, '\n\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, '\'')
        .replace(/&#(\d+);/g, (_, n) => decodeCodePoint(Number(n)))
        .replace(/&#x([\da-f]+);/gi, (_, n) => decodeCodePoint(parseInt(n, 16)))
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]*\n[ \t\n]*/g, '\n\n')
        .trim();
}
function decodeCodePoint(code) {
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

export function parseText(text, title = 'Новый текст') {
    const clean = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (!clean) throw new Error('В файле нет текста для чтения.');
    const chapters = clean.split(/\n\s*\f\s*\n|\n{3,}/).map((part) => part.trim()).filter(Boolean);
    return {
        title: String(title || 'Новый текст').replace(/\.(txt|epub)$/i, ''),
        chapters: chapters.map((content, index) => ({ id: String(index), title: chapters.length > 1 ? `Часть ${index + 1}` : 'Текст', content })),
    };
}

const decodeName = (name) => {
    try { return decodeURIComponent(name); } catch { return name; }
};

function normalizeZipPath(path) {
    const parts = [];
    for (const part of path.replace(/\\/g, '/').split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') parts.pop(); else parts.push(part);
    }
    return parts.join('/');
}

async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'function') {
        throw new Error('Этот браузер не умеет распаковывать EPUB. Откройте TXT или обновите браузер.');
    }
    try {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (error) {
        throw new Error(`Не удалось распаковать главу EPUB: ${error.message}`);
    }
}

async function unzipEntries(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
        if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new Error('Файл не является корректной EPUB-книгой (ZIP-каталог не найден).');
    const count = view.getUint16(end + 10, true);
    let cursor = view.getUint32(end + 16, true);
    const decoder = new TextDecoder();
    const entries = new Map();
    for (let i = 0; i < count; i++) {
        if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error('Повреждён ZIP-каталог EPUB.');
        const method = view.getUint16(cursor + 10, true);
        const compressedSize = view.getUint32(cursor + 20, true);
        const nameLength = view.getUint16(cursor + 28, true);
        const extraLength = view.getUint16(cursor + 30, true);
        const commentLength = view.getUint16(cursor + 32, true);
        const localOffset = view.getUint32(cursor + 42, true);
        const rawName = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
        const name = normalizeZipPath(decodeName(rawName));
        cursor += 46 + nameLength + extraLength + commentLength;
        const extension = name.match(/\.[^.]+$/)?.[0].toLowerCase();
        if (!/\.(xhtml|html|htm|opf|ncx|css|avif|gif|jpe?g|png|svg|webp)$/i.test(name)) continue;
        if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`Повреждена запись EPUB: ${name}`);
        const localNameLength = view.getUint16(localOffset + 26, true);
        const localExtraLength = view.getUint16(localOffset + 28, true);
        const start = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = bytes.subarray(start, start + compressedSize);
        let content;
        if (method === 0) content = compressed;
        else if (method === 8) content = await inflateRaw(compressed);
        else throw new Error(`EPUB использует неподдерживаемый метод сжатия (${method}).`);
        entries.set(name, extension in MEDIA_TYPES ? content : decoder.decode(content));
    }
    return entries;
}

function parseAttributes(tag) {
    const out = {};
    for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        out[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
    }
    return out;
}

function sanitizeSvg(bytes) {
    const source = new TextDecoder().decode(bytes)
        .replace(/<(script|foreignObject|iframe|object|image)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<(script|foreignObject|iframe|object|image)\b[^>]*\/?>/gi, '')
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/\s+(?:xlink:)?href\s*=\s*(["'])(?!#)[\s\S]*?\1/gi, '')
        .replace(/url\(\s*["']?(?!#)[^)]+\)/gi, 'none');
    return new TextEncoder().encode(source);
}

function imageDataUrl(path, basePath, entries) {
    const relative = path.split(/[?#]/, 1)[0];
    if (!relative || relative.startsWith('data:') || relative.startsWith('/')) return '';
    const resolved = normalizeZipPath(`${basePath.slice(0, basePath.lastIndexOf('/') + 1)}${decodeName(relative)}`);
    let bytes = entries.get(resolved);
    const mime = MEDIA_TYPES[resolved.match(/\.[^.]+$/)?.[0].toLowerCase()];
    if (!(bytes instanceof Uint8Array) || !mime) return '';
    if (mime === 'image/svg+xml') bytes = sanitizeSvg(bytes);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return `data:${mime};base64,${btoa(binary)}`;
}

function safeInlineStyle(value) {
    return String(value || '').split(';').flatMap((declaration) => {
        const separator = declaration.indexOf(':');
        if (separator < 1) return [];
        const property = declaration.slice(0, separator).trim().toLowerCase();
        const content = declaration.slice(separator + 1).trim();
        if (!STYLE_PROPERTIES.has(property) || !content
            || /url\s*\(|expression|javascript:|[{}<>\\]/i.test(content)) return [];
        return [`${property}:${content}`];
    }).join(';');
}

function safeBookHtml(html, path, entries) {
    const voidTags = new Set(['br', 'hr', 'img']);
    return String(html)
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style|head|title|nav|iframe|object|embed|form|input|button|video|audio|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<(script|style|head|title|nav|iframe|object|embed|form|input|button|video|audio|canvas)\b[^>]*\/?>/gi, '')
        .replace(/<!DOCTYPE[^>]*>|<\?xml[^>]*>/gi, '')
        .replace(/<\/?([a-z][\w:-]*)\b[^>]*>/gi, (tag, rawName) => {
            const name = rawName.toLowerCase().split(':').at(-1);
            if (!RICH_TAGS.has(name)) return '';
            if (tag.startsWith('</')) return voidTags.has(name) ? '' : `</${name}>`;
            const attrs = parseAttributes(tag);
            const safe = [];
            for (const [key, value] of Object.entries(attrs)) {
                if (['alt', 'title', 'class', 'id', 'lang', 'dir', 'colspan', 'rowspan', 'start', 'scope'].includes(key)) {
                    if (key === 'class' && !/^[\w\s-]*$/.test(value)) continue;
                    if (key === 'id' && !/^[\w:.-]*$/.test(value)) continue;
                    safe.push(`${key}="${escapeHtml(value)}"`);
                } else if (key === 'style') {
                    const style = safeInlineStyle(value);
                    if (style) safe.push(`style="${escapeHtml(style)}"`);
                } else if (key === 'href' && value.startsWith('#')) {
                    safe.push(`href="${escapeHtml(value)}"`);
                } else if (name === 'img' && key === 'src') {
                    const src = imageDataUrl(value, path, entries);
                    if (src) safe.push(`src="${src}"`);
                }
            }
            if (name === 'img' && !safe.some((attribute) => attribute.startsWith('src='))) return '';
            if (name === 'img') safe.push('loading="lazy"');
            return `<${name}${safe.length ? ` ${safe.join(' ')}` : ''}${voidTags.has(name) ? '/>' : '>'}`;
        });
}

function sanitizeBookCss(stylesheets) {
    const rules = [];
    for (const stylesheet of stylesheets) {
        const source = String(stylesheet || '').replace(/\/\*[\s\S]*?\*\//g, '');
        for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
            const selector = match[1].trim();
            if (!selector || selector.startsWith('@') || !/^[\w.#\s>+~*:,="'-]+$/.test(selector)) continue;
            const declarations = safeInlineStyle(match[2]);
            if (!declarations) continue;
            const scoped = selector.split(',').map((part) => {
                const clean = part.trim().replace(/^(?:html|body|:root)\b/i, '').trim();
                return clean ? `.reader-book-content ${clean}` : '.reader-book-content';
            });
            rules.push(`${scoped.join(',')}{${declarations}}`);
        }
    }
    return rules.join('\n');
}

function stylesheetPaths(entries) {
    const paths = new Set([...entries.keys()].filter((name) => /\.css$/i.test(name)));
    for (const [name, content] of entries) {
        if (!/\.opf$/i.test(name) || typeof content !== 'string') continue;
        for (const tag of content.matchAll(/<item\b[^>]*>/gi)) {
            const attrs = parseAttributes(tag[0]);
            if (attrs['media-type'] !== 'text/css' || !attrs.href) continue;
            paths.add(normalizeZipPath(`${name.slice(0, name.lastIndexOf('/') + 1)}${decodeName(attrs.href.split(/[?#]/, 1)[0])}`));
        }
    }
    return [...paths].map((path) => entries.get(path)).filter((content) => typeof content === 'string');
}

function coverDataUrl(entries) {
    for (const [path, content] of entries) {
        if (!/\.opf$/i.test(path) || typeof content !== 'string') continue;
        const items = [...content.matchAll(/<item\b[^>]*>/gi)].map((match) => parseAttributes(match[0]));
        const coverId = content.match(/<meta\b[^>]*name\s*=\s*["']cover["'][^>]*content\s*=\s*["']([^"']+)["']/i)?.[1];
        const item = items.find((entry) => entry.id === coverId || /\bcover-image\b/i.test(entry.properties || ''));
        if (item?.href) return imageDataUrl(item.href, path, entries);
    }
    return '';
}

function spinePaths(entries) {
    for (const [name, content] of entries) {
        if (!/\.opf$/i.test(name)) continue;
        const items = new Map();
        for (const match of content.matchAll(/<item\b[^>]*>/gi)) {
            const a = parseAttributes(match[0]);
            if (a.id && a.href && /application\/xhtml\+xml|text\/html/i.test(a['media-type'] || '')) {
                const href = decodeName(a.href.split(/[?#]/, 1)[0]);
                items.set(a.id, normalizeZipPath(`${name.slice(0, name.lastIndexOf('/') + 1)}${href}`));
            }
        }
        const ids = [...content.matchAll(/<itemref\b[^>]*\bidref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)]
            .map((match) => match[1] || match[2]);
        const ordered = ids.map((id) => items.get(id)).filter((path) => path && entries.has(path));
        if (ordered.length) return ordered;
    }
    return [...entries.keys()].filter((name) => /\.(xhtml|html|htm)$/i.test(name) && !/nav|toc/i.test(name));
}

export async function parseEpub(input, title = 'EPUB-книга') {
    const entries = await unzipEntries(input);
    const paths = spinePaths(entries);
    const stylesheet = sanitizeBookCss(stylesheetPaths(entries));
    const chapters = paths.map((path, index) => ({
        id: String(index),
        title: `Глава ${index + 1}`,
        html: safeBookHtml(entries.get(path) || '', path, entries),
        content: textFromHtml(entries.get(path) || ''),
    })).filter((chapter) => chapter.content);
    if (!chapters.length) throw new Error('В EPUB не найдены главы с текстом.');
    return {
        title: String(title || 'EPUB-книга').replace(/\.epub$/i, ''),
        cover: coverDataUrl(entries),
        stylesheet,
        chapters,
    };
}

export async function importFile(file, store = defaultStorage, language = 'en') {
    if (!file) throw new Error('Выберите файл для импорта.');
    const name = file.name || 'Новый текст';
    const type = (file.type || '').toLowerCase();
    let book;
    if (/\.epub$/i.test(name) || type === 'application/epub+zip') {
        book = await parseEpub(await file.arrayBuffer(), name);
    } else if (/\.txt$/i.test(name) || type === MIME_TEXT || !type) {
        book = parseText(await file.text(), name);
    } else {
        throw new Error('Поддерживаются только файлы TXT и EPUB.');
    }
    const id = globalThis.crypto?.randomUUID?.() || `book-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const record = { id, ...book, language, added: Date.now(), progress: { chapter: 0, percent: 0, scrollTop: 0 } };
    await store.saveBook(record);
    return record;
}

export async function addText(text, title = 'Новый текст', store = defaultStorage, language = 'en') {
    const id = globalThis.crypto?.randomUUID?.() || `book-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const record = { id, ...parseText(text, title), language, added: Date.now(), progress: { chapter: 0, percent: 0, scrollTop: 0 } };
    await store.saveBook(record);
    return record;
}

export async function processShareTarget(search, store = defaultStorage, language = 'en') {
    const params = search instanceof URLSearchParams ? search : new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const text = params.get('text')?.trim() || '';
    const sourceUrl = params.get('url')?.trim() || '';
    if (!text) {
        return {
            book: null,
            notice: sourceUrl
                ? `Получена ссылка: ${sourceUrl}\n\nСайты часто запрещают загрузку текста из другого приложения. Скопируйте статью в браузере и вставьте её в поле «Вставить текст».`
                : '',
        };
    }
    const title = params.get('title')?.trim() || text.split(/\s+/).slice(0, 8).join(' ');
    const book = await addText(text, title, store, language);
    if (sourceUrl) {
        book.sourceUrl = sourceUrl;
        await store.saveBook(book);
    }
    return { book, notice: '' };
}

export function progressPercent(book) {
    return Math.max(0, Math.min(100, Math.round(book?.progress?.percent || 0)));
}

function profileMarkup(profile) {
    if (!profile?.total) return '';
    const bar = profile.distribution.map(({ key, label, percent }) =>
        `<span class="level-segment level-${key.toLowerCase()}" style="width:${percent}%" title="${label} ${percent}%"></span>`).join('');
    const badges = profile.distribution.map(({ label, percent }) => `${label} ${percent}%`).join(' · ');
    return `<span class="level-profile"><span class="level-bar" aria-label="Состав текста по CEFR">${bar}</span><small>${badges}</small></span>`;
}

export async function saveProgress(book, progress, store = defaultStorage) {
    const updated = { ...book, progress: { ...(book.progress || {}), ...progress, savedAt: Date.now() } };
    if (typeof store.saveProgress === 'function') await store.saveProgress(book.id, updated.progress);
    else await store.saveBook(updated);
    return updated;
}

async function defineWord(word, lang) {
    const key = `${lang}:${word.toLowerCase()}`;
    if (definitionCache.has(key)) return definitionCache.get(key);
    const result = await lookupWord(word, lang);
    definitionCache.set(key, result);
    return result;
}

async function lookupWord(word, lang) {
    if (lang === 'zh') {
        const local = lookupZh(word);
        return local ? { lemma: word, translation: local.gloss || '', meaning: local.gloss || '', pronunciation: local.pinyin || '' } : null;
    }
    const local = lookupEn(word);
    let dict = null;
    if (local?.lemma) {
        try {
            const response = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(local.lemma)}`);
            if (response.ok) {
                const data = await response.json();
                const entry = data[0];
                dict = {
                    pronunciation: entry?.phonetic || entry?.phonetics?.find((item) => item.text)?.text || '',
                    meaning: entry?.meanings?.[0]?.definitions?.[0]?.definition || '',
                };
            }
        } catch { /* Offline reading remains available without the optional dictionary lookup. */ }
    }
    return {
        lemma: local?.lemma || word,
        level: local?.idx == null ? '' : ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'][local.idx],
        ...dict,
    };
}

function wordSegments(text, lang) {
    if (lang === 'zh') {
        const segmenter = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
        if (segmenter) return [...segmenter.segment(text)].map(({ segment, index, isWordLike }) => ({ text: segment, index, word: !!isWordLike }));
        return [...text].map((segment, index) => ({ text: segment, index, word: /[\u3400-\u9fff]/.test(segment) }));
    }
    return tokenize(text, 'en').map((token) => ({ ...token, word: true }));
}

function appendWords(parent, text, lang, level, dictionary, onWord) {
    let cursor = 0;
    for (const segment of wordSegments(text, lang)) {
        if (!segment.word) continue;
        parent.append(document.createTextNode(text.slice(cursor, segment.index)));
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'reader-word';
        button.textContent = segment.text;
        button.addEventListener('click', () => onWord(segment.text, sentenceAt(text, segment.index, lang), segment.index));
        const lemma = lang === 'en' ? (lookupEn(segment.text)?.lemma || segment.text) : segment.text;
        const item = dictionary.get(`${lang}:${lemma.toLowerCase()}`);
        if (item) button.classList.add('is-saved');
        if (lang === 'en') {
            const wordLevel = lookupEn(segment.text);
            const threshold = Math.max(0, EN_LEVELS.indexOf(String(level || 'B1').toUpperCase()));
            if (wordLevel && wordLevel.idx > threshold) button.classList.add('is-challenging');
        } else {
            const entry = lookupZh(segment.text);
            if (entry && entry.level > Number(level || 3)) button.classList.add('is-challenging');
        }
        parent.append(button);
        cursor = segment.index + segment.text.length;
    }
    parent.append(document.createTextNode(text.slice(cursor)));
}

function decorateRichChapter(container, html, lang, level, dictionary, onWord) {
    container.innerHTML = html;
    const textWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (textWalker.nextNode()) nodes.push(textWalker.currentNode);
    const blockSelector = 'p,li,blockquote,h1,h2,h3,h4,h5,h6,figcaption,td,th,pre';
    for (const node of nodes) {
        const text = node.nodeValue || '';
        if (!text.trim()) continue;
        const block = node.parentElement?.closest(blockSelector) || container;
        const range = document.createRange();
        range.selectNodeContents(block);
        range.setEndBefore(node);
        const prefixLength = range.toString().length;
        const fragment = document.createDocumentFragment();
        appendWords(fragment, text, lang, level, dictionary, (word, _localSentence, tokenOffset) => {
            const sentence = sentenceAt(block.textContent || text, prefixLength + tokenOffset, lang);
            onWord(word, sentence);
        });
        node.replaceWith(fragment);
    }
}

function showError(root, error) {
    let status = root.querySelector('[data-reader-error]');
    if (!status) {
        status = document.createElement('p');
        status.dataset.readerError = '';
        status.className = 'error-message';
        root.prepend(status);
    }
    status.textContent = error?.message || String(error);
}

export async function mountReader(root, { store = defaultStorage, lang = 'en', level = 'B1', setLang, initialBook = null, shareNotice = '' } = {}) {
    let activeBook = null;
    let activeBookLanguage = lang;
    let playbackRequest = 0;
    let playbackActive = false;
    let playbackPaused = false;
    let scrollTimer;
    let activeArticle = null;
    let pendingProgress = null;
    let activeChapter = 0;
    let wordRequest = 0;
    let bookRequest = 0;
    let libraryRequest = 0;
    let lastReaderScrollTop = 0;
    let disposed = false;
    const appShell = root.closest('.app-shell');
    const dialog = document.querySelector('#word-sheet');
    const card = document.querySelector('#word-card');

    async function flushProgress() {
        clearTimeout(scrollTimer);
        scrollTimer = null;
        if (!activeBook || !pendingProgress) return;
        const progress = pendingProgress;
        pendingProgress = null;
        try { activeBook = await saveProgress(activeBook, progress, store); }
        catch (error) { console.error('Could not save reading progress.', error); }
    }

    function updatePlaybackUi(message = '') {
        const pauseButton = root.querySelector('[data-pause-reader]');
        const stopButton = root.querySelector('[data-stop-reader]');
        if (pauseButton) {
            pauseButton.textContent = playbackPaused ? '▶' : 'Ⅱ';
            pauseButton.setAttribute('aria-label', playbackPaused ? 'Продолжить озвучивание' : 'Пауза');
            pauseButton.disabled = !playbackActive;
        }
        if (stopButton) stopButton.disabled = !playbackActive;
        const status = root.querySelector('[data-audio-status]');
        if (status) status.textContent = message;
    }

    async function playReaderText(text, message = 'Озвучиваем…') {
        const request = ++playbackRequest;
        speech.stop();
        playbackPaused = false;
        playbackActive = true;
        updatePlaybackUi(message);
        try {
            await speech.speak(text, {
                lang: activeBookLanguage,
                rate: Number(root.querySelector('[data-speech-rate]')?.value || store.getSetting('restSpeechRate', 1)),
            });
            if (request === playbackRequest) {
                playbackActive = false;
                playbackPaused = false;
                updatePlaybackUi('Озвучивание завершено.');
            }
        } catch (error) {
            if (request === playbackRequest) {
                playbackActive = false;
                playbackPaused = false;
                updatePlaybackUi(error.message);
            }
        }
    }

    function stopReaderAudio() {
        playbackRequest += 1;
        speech.stop();
        playbackActive = false;
        playbackPaused = false;
        updatePlaybackUi('Озвучивание остановлено.');
    }

    async function showWord(word, sentence, sourceBook = activeBook) {
        if (disposed || !dialog || !card) return;
        const wordLang = sourceBook?.language || activeBookLanguage;
        const requestId = ++wordRequest;
        card.innerHTML = `<p class="eyebrow">Слово в тексте</p><h2 id="sheet-word"></h2><p data-definition class="muted">Ищем значение…</p><p class="word-context"></p><div class="button-row"><button type="button" class="button" data-action="save-word">В карточки</button><button type="button" class="button secondary" data-action="speak-word">Озвучить</button><button type="button" class="button secondary" data-action="translate-sentence">Перевести предложение</button><button type="button" class="button secondary" data-action="explain-ai">В контексте (ИИ)</button></div><p data-sentence-translation class="sentence-translation" aria-live="polite"></p><p data-ai-result class="muted" aria-live="polite"></p>`;
        card.querySelector('#sheet-word').textContent = word;
        card.querySelector('.word-context').textContent = sentence;
        dialog.showModal();
        card.querySelector('[data-action="translate-sentence"]').onclick = async (event) => {
            const button = event.currentTarget;
            const output = card.querySelector('[data-sentence-translation]');
            button.disabled = true;
            output.textContent = 'Ищем перевод…';
            try {
                const result = await translateSentence(sentence, { lang: wordLang, storage: store });
                output.textContent = result.source === 'offline-bank'
                    ? `Офлайн-перевод:\n${result.text}`
                    : `Перевод:\n${result.text}\n\nОнлайн-переводчик · MyMemory`;
            } catch (error) {
                output.textContent = error.message;
                output.classList.add('error-message');
            } finally {
                button.disabled = false;
            }
        };
        try {
            await loadData(wordLang, new URL('../data/', import.meta.url).href);
            const info = await defineWord(word, wordLang);
            if (disposed || requestId !== wordRequest) return;
            card.querySelector('[data-definition]').textContent = [
                info?.pronunciation,
                info?.translation || info?.meaning || 'Офлайн-перевод недоступен',
                info?.level ? `Уровень ${info.level}` : '',
            ].filter(Boolean).join(' · ');
            const levelHint = wordLang === 'en' ? lookupEn(word)?.idx : lookupZh(word)?.level;
            const threshold = wordLang === 'en' ? EN_LEVELS.indexOf(String(level || 'B1').toUpperCase()) : Number(level || 3);
            card.querySelector('#sheet-word').classList.toggle('is-challenging', Number.isInteger(levelHint) && levelHint > threshold);
            card.querySelector('[data-action="save-word"]').onclick = async () => {
                try {
                    const id = `${wordLang}:${(info?.lemma || word).toLowerCase()}`;
                    const old = await store.getCard(id);
                    await store.saveCard({
                        ...(old || {}),
                        id, lang: wordLang, word: info?.lemma || word, translation: info?.translation || info?.meaning || '',
                        context: sentence, contextSentence: sentence, contextWord: word,
                        sourceTitle: sourceBook?.title || '', pronunciation: info?.pronunciation || '', level: info?.level || '',
                        added: old?.added || Date.now(), reps: old?.reps || 0, ivl: old?.ivl || 0,
                        ease: old?.ease || 2.5, due: old?.due || Date.now(), last: old?.last || 0,
                        status: old?.status || 'learning',
                    });
                    card.querySelector('[data-action="save-word"]').textContent = 'Добавлено ✓';
                } catch (error) {
                    card.querySelector('[data-ai-result]').textContent = error.message;
                }
            };
            card.querySelector('[data-action="speak-word"]').onclick = () => {
                if (!('speechSynthesis' in window)) { showError(root, new Error('Озвучка не поддерживается этим браузером.')); return; }
                const utterance = new SpeechSynthesisUtterance(word);
                utterance.lang = wordLang === 'zh' ? 'zh-CN' : 'en-US';
                speechSynthesis.speak(utterance);
            };
            card.querySelector('[data-action="explain-ai"]').onclick = async () => {
                const output = card.querySelector('[data-ai-result]');
                const settings = {
                    apiBase: store.getSetting('apiBase', 'https://api.openai.com/v1'),
                    apiModel: store.getSetting('apiModel', 'gpt-4o-mini'),
                    apiKey: store.getSetting('apiKey', ''),
                };
                if (!settings.apiKey) { output.textContent = 'Добавьте API-ключ в настройках, чтобы использовать ИИ.'; return; }
                output.textContent = 'Объясняем…';
                try {
                    const answer = await chatCompletion([
                        { role: 'system', content: 'Explain the word in this sentence in simple language. Give a short Russian translation and usage explanation.' },
                        { role: 'user', content: `Word: ${word}\nSentence: ${sentence}` },
                    ], { settings });
                    output.textContent = answer;
                } catch (error) { output.textContent = error.message; }
            };
        } catch (error) {
            if (!disposed && requestId === wordRequest) card.querySelector('[data-definition]').textContent = error.message;
        }
    }

    function renderLibrary() {
        const requestId = ++libraryRequest;
        stopReaderAudio();
        appShell?.classList.remove('is-reader-chrome-hidden');
        root.classList.remove('reader-rest-mode');
        void flushProgress();
        root.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Библиотека</p><h1>Что будем читать?</h1></div><label class="select-label">Язык<select data-lang aria-label="Язык текста"><option value="en">English</option><option value="zh">中文</option></select></label></section>
          <p data-share-notice class="share-notice" hidden></p>
          <section class="import-panel"><h2>Добавить текст или книгу</h2><div class="button-row"><label class="button file-button">Загрузить TXT / EPUB<input type="file" accept=".txt,.epub,text/plain,application/epub+zip" data-file hidden></label><button class="button secondary" type="button" data-paste>Вставить текст</button></div><textarea data-text-input rows="4" placeholder="Вставьте сюда текст или статью…"></textarea><div class="button-row"><input data-title placeholder="Название (необязательно)" aria-label="Название"><button class="button" type="button" data-add-text>Сохранить текст</button></div></section>
          <section><div class="section-title"><h2>Моя библиотека</h2><span data-book-count class="muted"></span></div><div class="book-list" data-book-list></div></section>`;
        if (shareNotice) {
            const notice = root.querySelector('[data-share-notice]');
            notice.textContent = shareNotice;
            notice.hidden = false;
        }
        const langSelect = root.querySelector('[data-lang]');
        langSelect.value = lang;
        langSelect.onchange = () => setLang?.(langSelect.value);
        root.querySelector('[data-file]').onchange = async (event) => {
            try {
                const book = await importFile(event.target.files?.[0], store, lang);
                await openBook(book);
            } catch (error) { showError(root, error); }
        };
        root.querySelector('[data-paste]').onclick = async () => {
            try {
                const text = await navigator.clipboard?.readText();
                if (!text) throw new Error('Буфер обмена пуст или браузер не разрешил доступ. Вставьте текст в поле ниже.');
                root.querySelector('[data-text-input]').value = text;
            } catch (error) { showError(root, error); }
        };
        root.querySelector('[data-add-text]').onclick = async () => {
            try {
                const book = await addText(root.querySelector('[data-text-input]').value, root.querySelector('[data-title]').value || 'Новый текст', store, lang);
                await openBook(book);
            } catch (error) { showError(root, error); }
        };
        void refreshBooks(requestId).catch((error) => showError(root, error));
    }

    async function refreshBooks(requestId = libraryRequest) {
        const books = await store.getBooks();
        const bookmarks = await store.getBookmarks();
        if (disposed || requestId !== libraryRequest) return;
        root.querySelector('[data-book-count]').textContent = `${books.length}`;
        const list = root.querySelector('[data-book-list]');
        if (!books.length) { list.innerHTML = '<p class="empty-state">Здесь появятся ваши книги и тексты. Они останутся на этом устройстве.</p>'; return; }
        list.replaceChildren();
        for (const book of books.sort((a, b) => b.added - a.added)) {
            const item = document.createElement('article');
            item.className = 'book-item';
            const open = document.createElement('button');
            open.className = 'book-open';
            open.type = 'button';
            const profile = combineTextLevelProfiles((book.chapters || []).map((chapter) => chapter.levelProfile).filter(Boolean));
            open.innerHTML = `<span class="book-cover" aria-hidden="true"></span><span class="book-summary"><strong></strong><span class="muted"></span><span class="progress-track"><span></span></span>${profileMarkup(profile)}</span>`;
            const cover = open.querySelector('.book-cover');
            if (book.cover) {
                const image = document.createElement('img');
                image.src = book.cover;
                image.alt = '';
                cover.replaceChildren(image);
            } else {
                cover.textContent = book.title.trim().charAt(0).toLocaleUpperCase();
            }
            open.querySelector('strong').textContent = book.title;
            open.querySelector('.muted').textContent = `${progressPercent(book)}% прочитано`;
            open.querySelector('.progress-track > span').style.width = `${progressPercent(book)}%`;
            open.onclick = () => { void openBook(book).catch((error) => showError(root, error)); };
            const remove = document.createElement('button');
            remove.className = 'icon-button danger';
            remove.type = 'button';
            remove.textContent = '×';
            remove.setAttribute('aria-label', `Удалить ${book.title}`);
            remove.onclick = async () => {
                try {
                    await store.deleteBook(book.id);
                    if (requestId === libraryRequest) await refreshBooks(requestId);
                }
                catch (error) { showError(root, error); }
            };
            item.append(open, remove);
            for (const bookmark of bookmarks.filter((entry) => entry.bookId === book.id).slice(0, 3)) {
                const jump = document.createElement('button');
                jump.className = 'text-button bookmark-link';
                jump.type = 'button';
                jump.textContent = `Закладка · ${bookmark.title || `глава ${bookmark.chapter + 1}`}`;
                jump.onclick = async () => {
                    try {
                        const saved = await store.getBook(book.id) || book;
                        if (disposed || requestId !== libraryRequest) return;
                        const updated = { ...saved, progress: { ...(saved.progress || {}), chapter: bookmark.chapter, scrollTop: bookmark.offset } };
                        await store.saveProgress(book.id, updated.progress);
                        await openBook(updated);
                    } catch (error) { showError(root, error); }
                };
                item.append(jump);
            }
            list.append(item);
        }
    }

    async function openBook(book) {
        stopReaderAudio();
        appShell?.classList.remove('is-reader-chrome-hidden');
        libraryRequest += 1;
        const requestId = ++bookRequest;
        let loadedBook = await store.getBook(book.id) || book;
        if (disposed || requestId !== bookRequest) return;
        const bookLanguage = loadedBook.language || lang;
        await loadData(bookLanguage, new URL('../data/', import.meta.url).href);
        if (disposed || requestId !== bookRequest) return;
        const missingProfiles = bookLanguage === 'en' && loadedBook.chapters?.some((chapter) => !chapter.levelProfile);
        if (!loadedBook.language || missingProfiles) {
            loadedBook = {
                ...loadedBook,
                language: bookLanguage,
                chapters: loadedBook.chapters.map((chapter) => ({
                    ...chapter,
                    levelProfile: bookLanguage === 'en'
                        ? chapter.levelProfile || analyzeTextLevels(chapter.content)
                        : chapter.levelProfile,
                })),
            };
            await store.saveBook(loadedBook);
            if (disposed || requestId !== bookRequest) return;
        }
        activeBook = loadedBook;
        activeBookLanguage = bookLanguage;
        const chapters = activeBook.chapters || [];
        const chapter = Math.min(activeBook.progress?.chapter || 0, chapters.length - 1);
        activeChapter = chapter;
        const words = new Map((await store.getCards()).map((entry) => [entry.id, entry]));
        if (disposed || requestId !== bookRequest) return;
        root.innerHTML = `<section class="reader-toolbar"><button class="button secondary" data-back>← Библиотека</button><div class="chapter-controls"><button class="icon-button" data-chapter="prev" aria-label="Предыдущая глава">‹</button><span>${chapter + 1} / ${chapters.length}</span><button class="icon-button" data-chapter="next" aria-label="Следующая глава">›</button></div><div class="reader-tools"><button class="button secondary" data-relax-toggle>Просто читать</button><button class="icon-button" data-font-down aria-label="Уменьшить шрифт">A−</button><button class="icon-button" data-font-up aria-label="Увеличить шрифт">A+</button><button class="icon-button" data-bookmark aria-label="Добавить закладку">☆</button></div><div class="reader-speech-tools"><button class="button secondary" data-speak-reader aria-label="Озвучить главу">▶</button><button class="button secondary" data-pause-reader aria-label="Пауза" disabled>Ⅱ</button><button class="button secondary" data-stop-reader aria-label="Остановить озвучивание" disabled>■</button><label class="speech-rate-label">Скорость<select data-speech-rate aria-label="Скорость озвучки"><option value="0.85">0.85×</option><option value="1">1.0×</option><option value="1.15">1.15×</option></select></label><span data-audio-status class="audio-status" aria-live="polite"></span></div></section><div class="reader-progress"><span data-progress></span></div><article class="reader" data-reader></article>`;
        const restMode = !!store.getSetting('readerRestMode', false);
        root.classList.toggle('reader-rest-mode', restMode);
        root.querySelector('[data-relax-toggle]').textContent = restMode ? 'Вернуться к анализу' : 'Просто читать';
        root.querySelector('[data-speech-rate]').value = String(store.getSetting('restSpeechRate', 1));
        root.querySelector('[data-relax-toggle]').onclick = () => {
            const enabled = !root.classList.contains('reader-rest-mode');
            root.classList.toggle('reader-rest-mode', enabled);
            root.querySelector('[data-relax-toggle]').textContent = enabled ? 'Вернуться к анализу' : 'Просто читать';
            store.setSetting('readerRestMode', enabled);
        };
        root.querySelector('[data-speech-rate]').onchange = (event) => store.setSetting('restSpeechRate', Number(event.target.value));
        root.querySelector('[data-speak-reader]').disabled = !speech.ttsSupported();
        root.querySelector('[data-speak-reader]').onclick = () => { void playReaderText(content); };
        root.querySelector('[data-stop-reader]').onclick = stopReaderAudio;
        root.querySelector('[data-pause-reader]').onclick = () => {
            if (!playbackActive) return;
            playbackPaused = !playbackPaused;
            if (playbackPaused) speech.pause();
            else speech.resume();
            updatePlaybackUi(playbackPaused ? 'Пауза.' : 'Озвучиваем…');
        };
        updatePlaybackUi();
        const article = root.querySelector('[data-reader]');
        activeArticle = article;
        article.style.fontSize = `${store.getSetting('fontSize', 20)}px`;
        root.querySelector('[data-back]').onclick = renderLibrary;
        root.querySelector('[data-font-down]').onclick = () => changeFont(-1);
        root.querySelector('[data-font-up]').onclick = () => changeFont(1);
        root.querySelector('[data-chapter="prev"]').disabled = chapter === 0;
        root.querySelector('[data-chapter="next"]').disabled = chapter >= chapters.length - 1;
        root.querySelector('[data-chapter="prev"]').onclick = () => changeChapter(chapter - 1);
        root.querySelector('[data-chapter="next"]').onclick = () => changeChapter(chapter + 1);
        root.querySelector('[data-bookmark]').onclick = async () => {
            const offset = article.scrollTop;
            try {
                await store.saveBookmark({
                    id: `${activeBook.id}:${chapter}:${offset}`,
                    bookId: activeBook.id,
                    chapter,
                    offset,
                    title: chapters[chapter]?.title || '',
                    created: Date.now(),
                });
                root.querySelector('[data-bookmark]').textContent = '★';
            } catch (error) { showError(root, error); }
        };
        root.querySelector('[data-progress]').style.width = `${progressPercent(activeBook)}%`;
        article.innerHTML = `<header><p class="eyebrow">${escapeHtml(chapters[chapter]?.title || '')}</p><h1>${escapeHtml(activeBook.title)}</h1>${profileMarkup(chapters[chapter]?.levelProfile)}</header>`;
        const content = chapters[chapter]?.content || '';
        const richChapter = chapters[chapter]?.html;
        if (richChapter) {
            if (activeBook.stylesheet) {
                const style = document.createElement('style');
                style.dataset.bookStyles = '';
                style.textContent = activeBook.stylesheet;
                article.append(style);
            }
            const richContent = document.createElement('div');
            richContent.className = 'reader-book-content';
            article.append(richContent);
            decorateRichChapter(richContent, richChapter, activeBookLanguage, level, words,
                (word, sentence) => showWord(word, sentence, activeBook));
            for (const paragraph of richContent.querySelectorAll('p')) {
                if (!paragraph.textContent.trim()) continue;
                const actions = document.createElement('div');
                actions.className = 'paragraph-actions';
                actions.innerHTML = '<button type="button" data-speak-from aria-label="Начать озвучивание отсюда">▶ Слушать отсюда</button><button type="button" data-rewrite>Пересказать проще (B1)</button><button type="button" data-summary>О чём абзац?</button>';
                const text = paragraph.textContent.trim();
                const speakButton = actions.querySelector('[data-speak-from]');
                speakButton.disabled = !speech.ttsSupported();
                speakButton.onclick = () => { void playReaderText(text, 'Озвучиваем абзац…'); };
                actions.querySelector('[data-rewrite]').onclick = () => runParagraphAction(actions, text, 'simplify');
                actions.querySelector('[data-summary]').onclick = () => runParagraphAction(actions, text, 'summarize');
                paragraph.after(actions);
            }
        } else {
            content.split(/\n{2,}/).filter(Boolean).forEach((paragraph, index) => {
                const section = document.createElement('section');
                section.className = 'reader-paragraph';
                const p = document.createElement('p');
                appendWords(p, paragraph, activeBookLanguage, level, words, (word, sentence) => showWord(word, sentence, activeBook));
                const actions = document.createElement('div');
                actions.className = 'paragraph-actions';
                actions.innerHTML = '<button type="button" data-speak-from aria-label="Начать озвучивание отсюда">▶ Слушать отсюда</button><button type="button" data-rewrite>Пересказать проще (B1)</button><button type="button" data-summary>О чём абзац?</button>';
                const speakButton = actions.querySelector('[data-speak-from]');
                speakButton.disabled = !speech.ttsSupported();
                speakButton.onclick = () => { void playReaderText(paragraph, 'Озвучиваем абзац…'); };
                actions.querySelector('[data-rewrite]').onclick = () => runParagraphAction(actions, paragraph, 'simplify');
                actions.querySelector('[data-summary]').onclick = () => runParagraphAction(actions, paragraph, 'summarize');
                section.append(p, actions);
                section.dataset.paragraph = String(index);
                article.append(section);
            });
        }
        const progress = activeBook.progress || {};
        if (progress.scrollTop) article.scrollTop = progress.scrollTop;
        lastReaderScrollTop = article.scrollTop;
        const fraction = article.scrollHeight > article.clientHeight
            ? (article.scrollTop + article.clientHeight) / article.scrollHeight
            : 1;
        const initialPercent = Math.min(100, Math.round((chapter + fraction) / chapters.length * 100));
        if (initialPercent > progressPercent(activeBook)) {
            root.querySelector('[data-progress]').style.width = `${initialPercent}%`;
            pendingProgress = { chapter, percent: initialPercent, scrollTop: article.scrollTop };
            void flushProgress();
        }
        article.onscroll = () => {
            const currentScrollTop = article.scrollTop;
            const compactViewport = window.matchMedia?.('(max-width: 700px)').matches;
            if (!compactViewport || currentScrollTop < 16 || currentScrollTop < lastReaderScrollTop - 4) {
                appShell?.classList.remove('is-reader-chrome-hidden');
            } else if (currentScrollTop > lastReaderScrollTop + 4) {
                appShell?.classList.add('is-reader-chrome-hidden');
            }
            lastReaderScrollTop = currentScrollTop;
            clearTimeout(scrollTimer);
            const fraction = article.scrollHeight > article.clientHeight
                ? (article.scrollTop + article.clientHeight) / article.scrollHeight
                : 1;
            const percent = Math.round((chapter + fraction) / chapters.length * 100);
            pendingProgress = {
                chapter,
                percent: Math.max(progressPercent(activeBook), Math.min(100, percent)),
                scrollTop: article.scrollTop,
            };
            scrollTimer = setTimeout(() => {
                void flushProgress();
            }, 250);
        };
    }

    async function changeChapter(chapter) {
        await flushProgress();
        activeBook = await saveProgress(activeBook, { chapter, percent: progressPercent(activeBook), scrollTop: 0 }, store);
        await openBook(activeBook);
    }

    async function runParagraphAction(buttons, paragraph, action) {
        const output = document.createElement('p');
        output.className = 'ai-result';
        output.textContent = 'Обрабатываем абзац…';
        buttons.after(output);
        buttons.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        try {
            const settings = {
                apiBase: store.getSetting('apiBase', 'https://api.openai.com/v1'),
                apiModel: store.getSetting('apiModel', 'gpt-4o-mini'),
                apiKey: store.getSetting('apiKey', ''),
            };
            if (!settings.apiKey) throw new Error('Добавьте API-ключ в настройках, чтобы использовать ИИ.');
            output.textContent = await rewriteParagraph(paragraph, action, { settings, lang: activeBookLanguage, level });
        } catch (error) { output.textContent = error.message; output.classList.add('error-message'); }
        finally { buttons.querySelectorAll('button').forEach((button) => { button.disabled = false; }); }
    }

    function changeFont(delta) {
        const article = root.querySelector('[data-reader]');
        const size = Math.max(16, Math.min(30, parseInt(article.style.fontSize, 10) + delta));
        article.style.fontSize = `${size}px`;
        store.setSetting('fontSize', size);
    }

    renderLibrary();
    if (initialBook) await openBook(initialBook);
    return () => {
        disposed = true;
        stopReaderAudio();
        bookRequest += 1;
        if (activeArticle?.isConnected && activeBook) {
            const fraction = activeArticle.scrollHeight > activeArticle.clientHeight
                ? (activeArticle.scrollTop + activeArticle.clientHeight) / activeArticle.scrollHeight
                : 1;
            pendingProgress = {
                chapter: activeChapter,
                percent: Math.max(progressPercent(activeBook), Math.min(100, Math.round((activeChapter + fraction) / (activeBook.chapters?.length || 1) * 100))),
                scrollTop: activeArticle.scrollTop,
            };
        }
        void flushProgress();
    };
}
