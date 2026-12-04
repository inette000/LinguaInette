import { lookupEn, lookupZh, pinyinOf, levelLabel, loadData, EN_LEVELS, analyzeTextLevels, combineTextLevelProfiles, wordInfo, chapterVocabulary, levelFromSetting } from './levels.js';
import { tokenize, escapeHtml, sentenceAt, detectLanguage } from './text.js';
import { storage as defaultStorage } from './storage.js';
import { chatCompletion, rewriteParagraph } from './llm.js';
import * as speech from './speech.js';
import { translateSentence } from './translator.js';
import { fetchArticle, isLinkOnlyShare, extractUrl } from './article.js';
import { loadKnown, setKnown, knownKey } from './known.js';
import { addReadingTime, readingSecondsToday, formatMinutes } from './activity.js';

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

/** Splits very long plain text at paragraph borders so one chapter never freezes a phone. */
export function splitLongChapter(content, max = 12000) {
    if (content.length <= max) return [content];
    const parts = [];
    let current = '';
    for (const paragraph of content.split(/\n{2,}/)) {
        if (current && current.length + paragraph.length + 2 > max) { parts.push(current); current = ''; }
        current += (current ? '\n\n' : '') + paragraph;
    }
    if (current) parts.push(current);
    return parts;
}

export function parseText(text, title = 'Новый текст') {
    const clean = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (!clean) throw new Error('В файле нет текста для чтения.');
    const chapters = clean.split(/\n\s*\f\s*\n|\n{3,}/).map((part) => part.trim()).filter(Boolean)
        .flatMap((part) => splitLongChapter(part));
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

const plainText = (html) => textFromHtml(String(html || '')).replace(/\s+/g, ' ').trim();

function opfMetadata(entries) {
    for (const [name, content] of entries) {
        if (!/\.opf$/i.test(name) || typeof content !== 'string') continue;
        const pick = (tag) => plainText(content.match(new RegExp(`<(?:dc:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:dc:)?${tag}>`, 'i'))?.[1] || '');
        return { title: pick('title'), author: pick('creator') };
    }
    return { title: '', author: '' };
}

/** Maps chapter file paths to the titles of the book's own table of contents (EPUB 3 nav or EPUB 2 NCX). */
function tocTitles(entries) {
    const titles = new Map();
    const add = (basePath, href, label) => {
        const clean = plainText(label);
        if (!clean || !href) return;
        const target = normalizeZipPath(`${basePath.slice(0, basePath.lastIndexOf('/') + 1)}${decodeName(href.split(/[?#]/, 1)[0])}`);
        if (target && !titles.has(target)) titles.set(target, clean.slice(0, 120));
    };
    for (const [name, content] of entries) {
        if (typeof content !== 'string') continue;
        if (/\.ncx$/i.test(name)) {
            for (const match of content.matchAll(/<navLabel>\s*<text>([\s\S]*?)<\/text>\s*<\/navLabel>\s*<content\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) add(name, match[2], match[1]);
        } else if (/\.(xhtml|html|htm)$/i.test(name) && /epub:type\s*=\s*["'][^"']*\btoc\b/i.test(content)) {
            const nav = content.match(/<nav\b[^>]*epub:type\s*=\s*["'][^"']*\btoc\b[^>]*>([\s\S]*?)<\/nav>/i)?.[1] || '';
            for (const match of nav.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) add(name, match[1], match[2]);
        }
    }
    return titles;
}

function headingOf(html) {
    const heading = String(html || '').match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1];
    const text = plainText(heading);
    return text && text.length <= 100 ? text : '';
}

export async function parseEpub(input, title = 'EPUB-книга') {
    const entries = await unzipEntries(input);
    const paths = spinePaths(entries);
    const stylesheet = sanitizeBookCss(stylesheetPaths(entries));
    const titles = tocTitles(entries);
    const meta = opfMetadata(entries);
    const chapters = paths.map((path, index) => ({
        id: String(index),
        title: titles.get(path) || headingOf(entries.get(path)) || `Глава ${index + 1}`,
        html: safeBookHtml(entries.get(path) || '', path, entries),
        content: textFromHtml(entries.get(path) || ''),
    })).filter((chapter) => chapter.content);
    if (!chapters.length) throw new Error('В EPUB не найдены главы с текстом.');
    return {
        title: meta.title || String(title || 'EPUB-книга').replace(/\.epub$/i, ''),
        author: meta.author,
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
    const record = { id, ...book, language: detectLanguage(book.chapters[0]?.content) || language, added: Date.now(), progress: { chapter: 0, percent: 0, scrollTop: 0 } };
    await store.saveBook(record);
    return record;
}

export async function addText(text, title = 'Новый текст', store = defaultStorage, language = 'en') {
    const id = globalThis.crypto?.randomUUID?.() || `book-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const parsed = parseText(text, title);
    const record = { id, ...parsed, language: detectLanguage(parsed.chapters[0]?.content) || language, added: Date.now(), progress: { chapter: 0, percent: 0, scrollTop: 0 } };
    await store.saveBook(record);
    return record;
}

export async function processShareTarget(search, store = defaultStorage, language = 'en') {
    const params = search instanceof URLSearchParams ? search : new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const text = params.get('text')?.trim() || '';
    // Many apps put the link into "text" instead of "url".
    const sourceUrl = params.get('url')?.trim() || (isLinkOnlyShare(text) ? extractUrl(text) : '');
    if (!text || (sourceUrl && isLinkOnlyShare(text))) {
        return {
            book: null,
            sharedUrl: sourceUrl,
            notice: sourceUrl
                ? 'Получена ссылка на статью. Нажмите «Загрузить», чтобы получить её текст, или скопируйте статью в браузере и вставьте в поле «Вставить текст».'
                : '',
        };
    }
    const title = params.get('title')?.trim() || text.split(/\s+/).slice(0, 8).join(' ');
    const book = await addText(text, title, store, language);
    if (sourceUrl) {
        book.sourceUrl = sourceUrl;
        await store.saveBook(book);
    }
    return { book, notice: '', sharedUrl: '' };
}

export async function addArticleFromUrl(url, store = defaultStorage, language = 'en', fetchImpl) {
    const article = await fetchArticle(url, { fetchImpl });
    const book = await addText(article.content, article.title, store, language);
    book.sourceUrl = article.url;
    await store.saveBook(book);
    return book;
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
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 4000);
            let response;
            try { response = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(local.lemma)}`, { signal: controller.signal }); }
            finally { clearTimeout(timer); }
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

const wordHandlers = new WeakMap();
const BLOCK_SELECTOR = 'p,li,blockquote,h1,h2,h3,h4,h5,h6,figcaption,td,th,pre';
const FONTS = {
    serif: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Georgia, serif',
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
};
const LINE_HEIGHTS = { tight: 1.6, normal: 1.9, loose: 2.2 };

/** Wraps every word of `text` into a tappable span carrying its level, key and pinyin for CSS-driven highlighting. */
function appendWords(parent, text, ctx, onWord) {
    const { lang } = ctx;
    let cursor = 0;
    for (const segment of wordSegments(text, lang)) {
        if (!segment.word) continue;
        if (segment.index > cursor) parent.append(document.createTextNode(text.slice(cursor, segment.index)));
        const span = document.createElement('span');
        span.className = 'reader-word';
        span.textContent = segment.text;
        let key;
        let level = 0;
        if (lang === 'en') {
            const found = lookupEn(segment.text);
            key = (found?.lemma || segment.text).toLowerCase();
            level = found ? found.idx + 1 : 0;
        } else {
            const entry = lookupZh(segment.text);
            key = segment.text;
            level = entry ? Math.min(entry.level || 0, 7) : 0;
            const pinyin = entry?.pinyin || pinyinOf(segment.text);
            if (pinyin) span.dataset.py = pinyin;
            if (!entry) span.classList.add('is-unk');
        }
        span.dataset.key = key;
        if (level) span.dataset.lv = String(Math.min(level, 6));
        const known = ctx.known.has(knownKey(lang, key));
        if (known) span.classList.add('is-known');
        else if (level > ctx.userLevel) span.classList.add('is-above');
        if (ctx.saved.has(`${lang}:${key}`)) span.classList.add('is-saved');
        wordHandlers.set(span, () => onWord(segment.text, sentenceAt(text, segment.index, lang), segment.index));
        parent.append(span);
        cursor = segment.index + segment.text.length;
    }
    if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function decorateRichChapter(container, html, ctx, onWord) {
    container.innerHTML = html;
    const textWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (textWalker.nextNode()) nodes.push(textWalker.currentNode);
    for (const node of nodes) {
        const text = node.nodeValue || '';
        if (!text.trim()) continue;
        const block = node.parentElement?.closest(BLOCK_SELECTOR) || container;
        const range = document.createRange();
        range.selectNodeContents(block);
        range.setEndBefore(node);
        const prefixLength = range.toString().length;
        const fragment = document.createDocumentFragment();
        appendWords(fragment, text, ctx, (word, _localSentence, tokenOffset) => {
            onWord(word, sentenceAt(block.textContent || text, prefixLength + tokenOffset, ctx.lang));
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

const keyOf = (word, lang) => (lang === 'en' ? (lookupEn(word)?.lemma || word).toLowerCase() : word);

/** One flash card record; keeps SRS progress of an existing card. */
function cardRecord(fields, old = null) {
    const { lang, key, word, sentence = '', surface = word } = fields;
    return {
        ...(old || {}),
        id: `${lang}:${key}`, lang, word,
        translation: fields.translation || old?.translation || fields.meaning || '',
        meaning: fields.meaning || old?.meaning || '',
        context: sentence, contextSentence: sentence, contextWord: surface,
        sourceTitle: fields.sourceTitle || '', pronunciation: fields.pronunciation || old?.pronunciation || '', level: fields.level || old?.level || '',
        added: old?.added || Date.now(), reps: old?.reps || 0, ivl: old?.ivl || 0,
        ease: old?.ease || 2.5, due: old?.due || Date.now(), last: old?.last || 0,
        lapses: old?.lapses || 0, status: old?.status === 'known' ? 'learning' : (old?.status || 'learning'),
    };
}

export async function mountReader(root, { store = defaultStorage, lang = 'en', setLang, initialBook = null, shareNotice = '', sharedUrl = '' } = {}) {
    let activeBook = null;
    let activeBookLanguage = lang;
    let playbackRequest = 0;
    let playbackActive = false;
    let playbackPaused = false;
    let resumeListening = false;
    let scrollTimer;
    let activeArticle = null;
    let pendingProgress = null;
    let activeChapter = 0;
    let wordRequest = 0;
    let bookRequest = 0;
    let libraryRequest = 0;
    let lastReaderScrollTop = 0;
    let scrollFrame = 0;
    let detachReaderScroll = null;
    let disposed = false;
    let known = loadKnown(store);
    let savedCards = new Map();
    let lastTick = 0;
    let pendingSeconds = 0;
    let selectedPhrase = null;
    const appShell = root.closest('.app-shell');
    const dialog = document.querySelector('#word-sheet');
    const card = document.querySelector('#word-card');
    const panel = document.querySelector('#panel-sheet');
    const panelBody = document.querySelector('#panel-body');

    const userLevelFor = (language) => levelFromSetting(language, store.getSetting(language === 'zh' ? 'levelZh' : 'levelEn', language === 'zh' ? 3 : 'B1'));
    const levelText = (language) => levelLabel(language, userLevelFor(language));
    const wordContext = (language) => ({ lang: language, userLevel: userLevelFor(language), known, saved: savedCards });
    const dataUrl = new URL('../data/', import.meta.url).href;

    // ------------------------------------------------------------ progress and reading time
    function touchActivity() {
        const now = Date.now();
        if (lastTick && now - lastTick < 45000) pendingSeconds += (now - lastTick) / 1000;
        lastTick = now;
    }

    // The page itself scrolls (not an inner box): smoother on phones and no cut-off card edge.
    const pageTop = () => window.scrollY || document.documentElement.scrollTop || 0;
    /** Pixels of the text that are already above the top of the screen. */
    const readerScrolled = (article = activeArticle) => Math.max(0, Math.round(-article.getBoundingClientRect().top));
    /** 0..1: how much of the chapter has been reached by the bottom edge of the screen. */
    function readerFraction(article = activeArticle) {
        const { top, height } = article.getBoundingClientRect();
        return height ? Math.max(0, Math.min(1, (window.innerHeight - top) / height)) : 1;
    }
    function scrollReaderTo(offset, behavior = 'auto') {
        window.scrollTo({ top: activeArticle.getBoundingClientRect().top + pageTop() + offset, behavior });
    }
    function setReaderProgress(percent) {
        const bar = root.querySelector('[data-progress]');
        if (bar) bar.style.transform = `scaleX(${Math.max(0, Math.min(100, percent)) / 100})`;
    }
    /** One passive, frame-throttled listener: hides the bars while reading down, saves progress. */
    function bindReaderScroll(article, chapter, chapterCount) {
        detachReaderScroll?.();
        const compact = window.matchMedia?.('(max-width: 700px)');
        let down = 0;
        let up = 0;
        lastReaderScrollTop = pageTop();
        const update = () => {
            scrollFrame = 0;
            if (!article.isConnected) return;
            touchActivity();
            const y = pageTop();
            const delta = y - lastReaderScrollTop;
            lastReaderScrollTop = y;
            if (delta > 0) { down += delta; up = 0; } else if (delta < 0) { up -= delta; down = 0; }
            if (!compact?.matches || y < 16 || up > 10) appShell?.classList.remove('is-reader-chrome-hidden');
            else if (down > 12) appShell?.classList.add('is-reader-chrome-hidden');
            const percent = Math.max(progressPercent(activeBook), Math.min(100, Math.round((chapter + readerFraction(article)) / chapterCount * 100)));
            pendingProgress = { chapter, percent, scrollTop: readerScrolled(article) };
            setReaderProgress(percent);
            clearTimeout(scrollTimer);
            scrollTimer = setTimeout(() => { void flushProgress(); }, 400);
        };
        const onScroll = () => { if (!scrollFrame) scrollFrame = requestAnimationFrame(update); };
        window.addEventListener('scroll', onScroll, { passive: true });
        detachReaderScroll = () => {
            window.removeEventListener('scroll', onScroll);
            cancelAnimationFrame(scrollFrame);
            scrollFrame = 0;
            detachReaderScroll = null;
        };
    }

    async function flushProgress() {
        clearTimeout(scrollTimer);
        scrollTimer = null;
        if (pendingSeconds >= 1) {
            const whole = Math.floor(pendingSeconds);
            pendingSeconds -= whole;
            addReadingTime(store, whole);
        }
        if (!activeBook || !pendingProgress) return;
        const progress = pendingProgress;
        pendingProgress = null;
        try { activeBook = await saveProgress(activeBook, progress, store); }
        catch (error) { console.error('Could not save reading progress.', error); }
    }

    // ------------------------------------------------------------ speech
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

    function readableBlocks() {
        if (!activeArticle) return [];
        return [...activeArticle.querySelectorAll('.reader-paragraph > p, .reader-book-content :is(p, li, h1, h2, h3, h4, h5, h6)')]
            .filter((block) => block.textContent.trim() && !block.querySelector('p'));
    }

    function firstVisibleBlockIndex(blocks) {
        const top = Math.max(activeArticle.getBoundingClientRect().top, 0) + 24;
        const index = blocks.findIndex((block) => block.getBoundingClientRect().bottom > top);
        return Math.max(0, index);
    }

    function scrollBlockIntoComfort(block) {
        const rect = block.getBoundingClientRect();
        const height = window.innerHeight;
        if (rect.top >= 80 && rect.bottom <= height - 80) return;
        window.scrollTo({ top: pageTop() + rect.top - height / 3, behavior: 'smooth' });
    }

    function clearSpeaking() {
        activeArticle?.querySelectorAll('.is-speaking').forEach((element) => element.classList.remove('is-speaking'));
    }

    /** Reads block after block (highlighting and scrolling), then optionally continues with the next chapter. */
    async function playFrom(startIndex = null, message = 'Озвучиваем…') {
        const blocks = readableBlocks();
        if (!blocks.length) return;
        const request = ++playbackRequest;
        speech.stop();
        clearSpeaking();
        playbackPaused = false;
        playbackActive = true;
        updatePlaybackUi(message);
        const rate = Number(root.querySelector('[data-speech-rate]')?.value || store.getSetting('restSpeechRate', 1));
        let finished = true;
        try {
            for (let index = startIndex ?? firstVisibleBlockIndex(blocks); index < blocks.length; index++) {
                if (request !== playbackRequest) { finished = false; break; }
                const block = blocks[index];
                clearSpeaking();
                block.classList.add('is-speaking');
                scrollBlockIntoComfort(block);
                touchActivity();
                const done = await speech.speak(block.textContent.trim(), { lang: activeBookLanguage, rate });
                if (!done || request !== playbackRequest) { finished = false; break; }
            }
        } catch (error) {
            if (request === playbackRequest) updatePlaybackUi(error.message);
            finished = false;
        }
        if (request !== playbackRequest) return;
        clearSpeaking();
        playbackActive = false;
        playbackPaused = false;
        const chapters = activeBook?.chapters || [];
        if (finished && store.getSetting('listenContinue', true) && activeChapter < chapters.length - 1) {
            resumeListening = true;
            await changeChapter(activeChapter + 1);
            return;
        }
        updatePlaybackUi(finished ? 'Озвучивание завершено.' : '');
    }

    function stopReaderAudio() {
        playbackRequest += 1;
        speech.stop();
        clearSpeaking();
        playbackActive = false;
        playbackPaused = false;
        updatePlaybackUi('');
    }

    // ------------------------------------------------------------ word sheet
    function markSpans(key, className, on) {
        for (const element of root.querySelectorAll(`.reader-word[data-key="${CSS.escape(key)}"]`)) element.classList.toggle(className, on);
    }

    function refreshAbove(key, language) {
        for (const element of root.querySelectorAll(`.reader-word[data-key="${CSS.escape(key)}"]`)) {
            const isKnown = known.has(knownKey(language, key));
            element.classList.toggle('is-known', isKnown);
            element.classList.toggle('is-above', !isKnown && Number(element.dataset.lv || 0) > userLevelFor(language));
        }
    }

    async function showWord(word, sentence, sourceBook = activeBook) {
        if (disposed || !dialog || !card) return;
        const wordLang = sourceBook?.language || activeBookLanguage;
        const requestId = ++wordRequest;
        const isPhrase = /\s/.test(word.trim());
        const key = keyOf(word, wordLang);
        let info = null;
        let translatedWord = '';
        card.innerHTML = `<p class="eyebrow">${isPhrase ? 'Фраза в тексте' : 'Слово в тексте'}</p><h2 id="sheet-word"></h2><p data-definition class="muted">${isPhrase ? '' : 'Ищем значение…'}</p><p data-word-translation class="word-translation" aria-live="polite"></p><p class="word-context"></p><div class="button-row"><button type="button" class="button" data-action="save-word">В карточки</button><button type="button" class="button secondary" data-action="speak-word">Озвучить</button><button type="button" class="button secondary" data-action="translate-word">Перевод</button><button type="button" class="button secondary" data-action="translate-sentence">Предложение</button>${isPhrase ? '' : `<button type="button" class="button secondary" data-action="mark-known">${known.has(knownKey(wordLang, key)) ? 'Не знаю' : 'Знаю'}</button>`}<button type="button" class="button secondary" data-action="explain-ai">В контексте (ИИ)</button></div><p data-sentence-translation class="sentence-translation" aria-live="polite" hidden></p><p data-ai-result class="muted" aria-live="polite"></p>`;
        card.querySelector('#sheet-word').textContent = word;
        card.querySelector('.word-context').textContent = sentence;
        const translateInto = async (event, text, outputSelector, label) => {
            const button = event.currentTarget;
            const output = card.querySelector(outputSelector);
            output.hidden = false;
            output.classList.remove('error-message');
            button.disabled = true;
            output.textContent = 'Ищем перевод…';
            try {
                const result = await translateSentence(text, { lang: wordLang, storage: store });
                output.textContent = result.source === 'offline-bank' || result.cached
                    ? `${label}: ${result.text}`
                    : `${label}: ${result.text}\n(онлайн-переводчик MyMemory)`;
                return result.text;
            } catch (error) {
                output.textContent = error.message;
                output.classList.add('error-message');
                return '';
            } finally { button.disabled = false; }
        };
        card.querySelector('[data-action="translate-word"]').onclick = async (event) => {
            translatedWord = (await translateInto(event, word, '[data-word-translation]', 'Перевод')) || translatedWord;
        };
        card.querySelector('[data-action="translate-sentence"]').onclick = (event) => {
            void translateInto(event, sentence, '[data-sentence-translation]', 'Предложение');
        };
        card.querySelector('[data-action="save-word"]').onclick = async (event) => {
            const button = event.currentTarget;
            try {
                const lemma = info?.lemma || word;
                const id = `${wordLang}:${key}`;
                const old = await store.getCard(id);
                const record = cardRecord({
                    lang: wordLang, key, word: lemma, sentence, surface: word, sourceTitle: sourceBook?.title,
                    translation: translatedWord || info?.translation, meaning: info?.meaning,
                    pronunciation: info?.pronunciation, level: info?.level,
                }, old);
                await store.saveCard(record);
                savedCards.set(id, record);
                if (known.has(knownKey(wordLang, key))) setKnown(store, known, wordLang, key, false);
                button.textContent = 'Добавлено ✓';
                markSpans(key, 'is-saved', true);
                refreshAbove(key, wordLang);
            } catch (error) {
                card.querySelector('[data-ai-result]').textContent = error.message;
            }
        };
        const knownButton = card.querySelector('[data-action="mark-known"]');
        if (knownButton) knownButton.onclick = () => {
            const flag = !known.has(knownKey(wordLang, key));
            setKnown(store, known, wordLang, key, flag);
            knownButton.textContent = flag ? 'Не знаю' : 'Знаю';
            refreshAbove(key, wordLang);
        };
        card.querySelector('[data-action="speak-word"]').onclick = () => {
            if (!speech.ttsSupported()) { card.querySelector('[data-ai-result]').textContent = 'Озвучка не поддерживается этим браузером.'; return; }
            void speech.speak(word, { lang: wordLang, rate: 0.85 });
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
                output.textContent = await chatCompletion([
                    { role: 'system', content: 'Explain the word or phrase in this sentence in simple language. Give a short Russian translation and a usage explanation.' },
                    { role: 'user', content: `Word: ${word}\nSentence: ${sentence}` },
                ], { settings });
            } catch (error) { output.textContent = error.message; }
        };
        dialog.showModal();
        if (isPhrase) return;
        try {
            await loadData(wordLang, dataUrl);
            info = await defineWord(word, wordLang);
            if (disposed || requestId !== wordRequest) return;
            card.querySelector('[data-definition]').textContent = [
                info?.pronunciation,
                info?.translation || info?.meaning || 'Определение недоступно офлайн — нажмите «Перевод»',
                info?.level ? `Уровень ${info.level}` : '',
            ].filter(Boolean).join(' · ');
            const levelHint = wordLang === 'en' ? (lookupEn(word)?.idx ?? -1) + 1 : lookupZh(word)?.level;
            card.querySelector('#sheet-word').classList.toggle('is-challenging', Number.isInteger(levelHint) && levelHint > userLevelFor(wordLang));
        } catch (error) {
            if (!disposed && requestId === wordRequest) card.querySelector('[data-definition]').textContent = error.message;
        }
    }

    // ------------------------------------------------------------ side panels (contents, typography, chapter words)
    function openPanel(title, build) {
        if (!panel || !panelBody) return;
        panelBody.replaceChildren();
        const heading = document.createElement('h2');
        heading.textContent = title;
        panelBody.append(heading);
        build(panelBody);
        if (!panel.open) panel.showModal();
    }

    function segmented(options, current, onPick) {
        const group = document.createElement('div');
        group.className = 'seg';
        for (const [value, label] of options) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.dataset.value = String(value);
            if (String(value) === String(current)) button.classList.add('on');
            button.onclick = () => {
                group.querySelectorAll('button').forEach((item) => item.classList.toggle('on', item === button));
                onPick(value);
            };
            group.append(button);
        }
        return group;
    }

    function setting(label, control) {
        const row = document.createElement('div');
        row.className = 'panel-setting';
        const caption = document.createElement('span');
        caption.textContent = label;
        row.append(caption, control);
        return row;
    }

    function applyTypography() {
        if (!activeArticle) return;
        activeArticle.style.fontSize = `${store.getSetting('fontSize', 20)}px`;
        activeArticle.style.setProperty('--reader-font', FONTS[store.getSetting('readerFont', 'serif')] || FONTS.serif);
        activeArticle.style.lineHeight = String(LINE_HEIGHTS[store.getSetting('readerLineHeight', 'normal')] || LINE_HEIGHTS.normal);
        activeArticle.dataset.highlight = store.getSetting('highlight', 'above');
        activeArticle.dataset.tools = store.getSetting('paragraphTools', 'tap');
        activeArticle.dataset.pinyin = store.getSetting('pinyin', 'unknown');
    }

    function openTypography() {
        openPanel('Оформление', (body) => {
            const size = document.createElement('div');
            size.className = 'size-control';
            const value = document.createElement('strong');
            const draw = () => { value.textContent = `${store.getSetting('fontSize', 20)} px`; };
            const step = (delta) => () => { changeFont(delta); draw(); };
            const smaller = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button', textContent: 'A−', onclick: step(-1) });
            const larger = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button', textContent: 'A+', onclick: step(1) });
            size.append(smaller, value, larger);
            draw();
            body.append(
                setting('Размер текста', size),
                setting('Шрифт', segmented([['serif', 'С засечками'], ['sans', 'Без засечек']], store.getSetting('readerFont', 'serif'), (v) => { store.setSetting('readerFont', v); applyTypography(); })),
                setting('Межстрочный интервал', segmented([['tight', 'Плотный'], ['normal', 'Обычный'], ['loose', 'Свободный']], store.getSetting('readerLineHeight', 'normal'), (v) => { store.setSetting('readerLineHeight', v); applyTypography(); })),
                setting('Тема', segmented([['light', 'Светлая'], ['sepia', 'Сепия'], ['dark', 'Тёмная']], store.getSetting('theme', 'light'), (v) => {
                    store.setSetting('theme', v);
                    document.documentElement.dataset.theme = v;
                    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', { dark: '#171d1b', sepia: '#eee3d1' }[v] || '#fffefa');
                })),
                setting('Подсветка слов', segmented([['above', 'Выше уровня'], ['levels', 'По уровням'], ['saved', 'Сохранённые'], ['off', 'Выкл.']], store.getSetting('highlight', 'above'), (v) => { store.setSetting('highlight', v); applyTypography(); })),
                setting('Кнопки под абзацами', segmented([['tap', 'По «⋯»'], ['always', 'Всегда'], ['off', 'Скрыть']], store.getSetting('paragraphTools', 'tap'), (v) => { store.setSetting('paragraphTools', v); applyTypography(); })),
            );
            if (activeBookLanguage === 'zh') {
                body.append(setting('Пиньинь над словами', segmented([['unknown', 'Сложные'], ['all', 'Все'], ['off', 'Нет']], store.getSetting('pinyin', 'unknown'), (v) => { store.setSetting('pinyin', v); applyTypography(); })));
            }
            body.append(setting('Слушать дальше', segmented([[true, 'Следующая глава'], [false, 'Одна глава']], store.getSetting('listenContinue', true), (v) => store.setSetting('listenContinue', v === true || v === 'true'))));
        });
    }

    async function openContents() {
        const bookmarks = (await store.getBookmarks(activeBook.id)).sort((a, b) => a.chapter - b.chapter || a.offset - b.offset);
        openPanel('Оглавление', (body) => {
            const list = document.createElement('div');
            list.className = 'toc-list';
            (activeBook.chapters || []).forEach((chapter, index) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = index === activeChapter ? 'toc-item is-current' : 'toc-item';
                button.textContent = chapter.title || `Глава ${index + 1}`;
                button.onclick = () => { panel.close(); if (index !== activeChapter) void changeChapter(index); };
                list.append(button);
            });
            body.append(list);
            if (bookmarks.length) {
                const heading = document.createElement('h2');
                heading.textContent = 'Закладки';
                body.append(heading);
                for (const bookmark of bookmarks) {
                    const row = document.createElement('div');
                    row.className = 'toc-bookmark';
                    const jump = document.createElement('button');
                    jump.type = 'button';
                    jump.className = 'toc-item';
                    jump.textContent = bookmark.title || `Глава ${bookmark.chapter + 1}`;
                    jump.onclick = async () => {
                        panel.close();
                        activeBook = await saveProgress(activeBook, { chapter: bookmark.chapter, scrollTop: bookmark.offset }, store);
                        await openBook(activeBook);
                    };
                    const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button danger', textContent: '×' });
                    remove.setAttribute('aria-label', 'Удалить закладку');
                    remove.onclick = async () => { await store.deleteBookmark(bookmark.id); row.remove(); };
                    row.append(jump, remove);
                    body.append(row);
                }
            }
        });
        panelBody.querySelector('.is-current')?.scrollIntoView({ block: 'center' });
    }

    function openChapterWords() {
        const chapter = activeBook?.chapters?.[activeChapter];
        if (!chapter) return;
        const language = activeBookLanguage;
        const words = chapterVocabulary(chapter.content, language, userLevelFor(language), {
            skip: (key) => known.has(knownKey(language, key)) || savedCards.has(`${language}:${key}`),
        });
        openPanel('Слова главы', (body) => {
            const intro = document.createElement('p');
            intro.className = 'muted';
            intro.textContent = words.length
                ? `Слова выше вашего уровня (${levelText(language)}), которых вы ещё не знаете и не сохраняли. Чаще встречающиеся — выше.`
                : `В этой главе нет незнакомых слов выше уровня ${levelText(language)} — или вы уже отметили их все.`;
            body.append(intro);
            if (!words.length) return;
            const addAll = Object.assign(document.createElement('button'), { type: 'button', className: 'button', textContent: `Добавить все в карточки (${words.length})` });
            body.append(addAll);
            const list = document.createElement('div');
            list.className = 'vocab-panel-list';
            body.append(list);
            const save = async (entry, row) => {
                const id = `${language}:${entry.key}`;
                const old = await store.getCard(id);
                const record = cardRecord({
                    lang: language, key: entry.key, word: entry.lemma, sentence: entry.example, surface: entry.surface,
                    sourceTitle: activeBook.title, translation: entry.gloss, pronunciation: entry.pinyin, level: levelLabel(language, entry.level),
                }, old);
                await store.saveCard(record);
                savedCards.set(id, record);
                markSpans(entry.key, 'is-saved', true);
                refreshAbove(entry.key, language);
                row?.remove();
            };
            for (const entry of words) {
                const row = document.createElement('article');
                row.className = 'vocab-row';
                const info = document.createElement('div');
                const title = document.createElement('strong');
                title.textContent = entry.lemma;
                const meta = document.createElement('small');
                meta.className = 'muted';
                meta.textContent = ` ${levelLabel(language, entry.level)}${entry.approx ? '≈' : ''} · ×${entry.count}${entry.pinyin ? ` · ${entry.pinyin}` : ''}`;
                title.append(meta);
                const example = document.createElement('p');
                example.className = 'card-context';
                example.textContent = entry.example;
                info.append(title, example);
                const actions = document.createElement('div');
                actions.className = 'vocab-actions';
                const add = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button', textContent: '+', title: 'В карточки' });
                add.setAttribute('aria-label', `Добавить ${entry.lemma} в карточки`);
                add.onclick = () => { void save(entry, row); };
                const skip = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button', textContent: '✓', title: 'Знаю' });
                skip.setAttribute('aria-label', `Я знаю слово ${entry.lemma}`);
                skip.onclick = () => { setKnown(store, known, language, entry.key, true); refreshAbove(entry.key, language); row.remove(); };
                actions.append(add, skip);
                row.append(info, actions);
                list.append(row);
            }
            addAll.onclick = async () => {
                addAll.disabled = true;
                for (const entry of words) await save(entry, null);
                addAll.textContent = 'Добавлено ✓';
                list.replaceChildren();
            };
        });
    }

    // ------------------------------------------------------------ library
    function renderLibrary() {
        const requestId = ++libraryRequest;
        stopReaderAudio();
        appShell?.classList.remove('is-reader-chrome-hidden');
        root.classList.remove('reader-rest-mode');
        void flushProgress();
        detachReaderScroll?.();
        window.scrollTo(0, 0);
        const minutes = readingSecondsToday(store);
        root.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Библиотека${minutes >= 60 ? ` · сегодня ${formatMinutes(minutes)}` : ''}</p><h1>Что будем читать?</h1></div><label class="select-label">Язык<select data-lang aria-label="Язык текста"><option value="en">English</option><option value="zh">中文</option></select></label></section>
          <p data-share-notice class="share-notice" hidden></p>
          <div data-continue></div>
          <section class="import-panel"><h2>Добавить текст или книгу</h2><div class="button-row"><label class="button file-button">Загрузить TXT / EPUB<input type="file" accept=".txt,.epub,text/plain,application/epub+zip" data-file hidden></label><button class="button secondary" type="button" data-paste>Вставить текст</button></div><textarea data-text-input rows="4" placeholder="Вставьте сюда текст или статью…"></textarea><div class="button-row"><input data-title placeholder="Название (необязательно)" aria-label="Название"><button class="button" type="button" data-add-text>Сохранить текст</button></div><div class="button-row"><input type="url" data-article-url inputmode="url" placeholder="Ссылка на статью" aria-label="Ссылка на статью"><button class="button secondary" type="button" data-fetch-article>Загрузить</button></div><p class="muted import-note">Загрузка по ссылке идёт через сервис r.jina.ai: адрес статьи отправляется ему. Всё остальное работает на устройстве.</p><p data-import-status class="muted" aria-live="polite"></p></section>
          <section><div class="section-title"><h2>Моя библиотека</h2><span data-book-count class="muted"></span></div><div class="book-list" data-book-list></div></section>`;
        if (shareNotice) {
            const notice = root.querySelector('[data-share-notice]');
            notice.textContent = shareNotice;
            notice.hidden = false;
        }
        const urlInput = root.querySelector('[data-article-url]');
        if (sharedUrl) urlInput.value = sharedUrl;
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
        root.querySelector('[data-fetch-article]').onclick = async (event) => {
            const button = event.currentTarget;
            const status = root.querySelector('[data-import-status]');
            status.classList.remove('error-message');
            status.textContent = 'Загружаем статью…';
            button.disabled = true;
            try {
                const book = await addArticleFromUrl(urlInput.value, store, lang);
                await openBook(book);
            } catch (error) {
                status.textContent = error.message;
                status.classList.add('error-message');
            } finally { button.disabled = false; }
        };
        void refreshBooks(requestId).catch((error) => showError(root, error));
    }

    const lastReadAt = (book) => book.progress?.savedAt || book.added || 0;

    async function refreshBooks(requestId = libraryRequest) {
        const books = await store.getBooks();
        const bookmarks = await store.getBookmarks();
        if (disposed || requestId !== libraryRequest) return;
        root.querySelector('[data-book-count]').textContent = `${books.length}`;
        const list = root.querySelector('[data-book-list]');
        const resume = [...books].filter((book) => progressPercent(book) > 0 && progressPercent(book) < 100).sort((a, b) => lastReadAt(b) - lastReadAt(a))[0];
        const continueBox = root.querySelector('[data-continue]');
        continueBox.replaceChildren();
        if (resume) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'continue-card';
            button.innerHTML = '<span class="eyebrow">Продолжить чтение</span><strong></strong><span class="muted"></span>';
            button.querySelector('strong').textContent = resume.title;
            button.querySelector('.muted').textContent = `${progressPercent(resume)}% · ${resume.chapters?.[resume.progress?.chapter || 0]?.title || ''}`;
            button.onclick = () => { void openBook(resume).catch((error) => showError(root, error)); };
            continueBox.append(button);
        }
        if (!books.length) { list.innerHTML = '<p class="empty-state">Здесь появятся ваши книги и тексты. Они останутся на этом устройстве.</p>'; return; }
        list.replaceChildren();
        for (const book of books.sort((a, b) => lastReadAt(b) - lastReadAt(a))) {
            const item = document.createElement('article');
            item.className = 'book-item';
            const open = document.createElement('button');
            open.className = 'book-open';
            open.type = 'button';
            const profile = combineTextLevelProfiles((book.chapters || []).map((chapter) => chapter.levelProfile).filter(Boolean));
            open.innerHTML = `<span class="book-cover" aria-hidden="true"></span><span class="book-summary"><strong></strong><span class="muted book-author"></span><span class="muted book-meta"></span><span class="progress-track"><span></span></span>${profileMarkup(profile)}</span>`;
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
            const author = open.querySelector('.book-author');
            author.textContent = book.author || '';
            author.hidden = !book.author;
            open.querySelector('.book-meta').textContent = `${book.language === 'zh' ? '中文' : 'EN'} · ${progressPercent(book)}% прочитано`;
            open.querySelector('.progress-track > span').style.width = `${progressPercent(book)}%`;
            open.onclick = () => { void openBook(book).catch((error) => showError(root, error)); };
            const remove = document.createElement('button');
            remove.className = 'icon-button danger';
            remove.type = 'button';
            remove.textContent = '×';
            remove.setAttribute('aria-label', `Удалить ${book.title}`);
            remove.onclick = async () => {
                if (!window.confirm(`Удалить «${book.title}» из библиотеки?`)) return;
                try {
                    await store.deleteBook(book.id);
                    if (requestId === libraryRequest) await refreshBooks(requestId);
                } catch (error) { showError(root, error); }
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

    // ------------------------------------------------------------ reading a chapter
    function paragraphActions(block, text) {
        const lvlText = levelText(activeBookLanguage);
        const actions = document.createElement('div');
        actions.className = 'paragraph-actions';
        actions.innerHTML = `<button type="button" class="tools-toggle" data-tools-toggle aria-expanded="false" aria-label="Действия с абзацем">⋯</button><button type="button" data-speak-from aria-label="Начать озвучивание отсюда">▶ Слушать отсюда</button><button type="button" data-translate>Перевести</button><button type="button" data-rewrite>Проще (${escapeHtml(lvlText)})</button><button type="button" data-summary>О чём абзац?</button>`;
        const toggle = actions.querySelector('[data-tools-toggle]');
        toggle.onclick = () => {
            const open = !actions.classList.contains('is-open');
            for (const other of activeArticle?.querySelectorAll('.paragraph-actions.is-open') || []) {
                other.classList.remove('is-open');
                other.querySelector('[data-tools-toggle]').textContent = '⋯';
            }
            actions.classList.toggle('is-open', open);
            toggle.textContent = open ? '×' : '⋯';
            toggle.setAttribute('aria-expanded', String(open));
        };
        const speakButton = actions.querySelector('[data-speak-from]');
        speakButton.disabled = !speech.ttsSupported();
        speakButton.onclick = () => { const index = readableBlocks().indexOf(block); if (index >= 0) void playFrom(index); };
        actions.querySelector('[data-translate]').onclick = () => runParagraphTranslation(actions, text);
        actions.querySelector('[data-rewrite]').onclick = () => runParagraphAction(actions, text, 'simplify');
        actions.querySelector('[data-summary]').onclick = () => runParagraphAction(actions, text, 'summarize');
        return actions;
    }

    async function openBook(book) {
        stopReaderAudio();
        detachReaderScroll?.();
        appShell?.classList.remove('is-reader-chrome-hidden');
        libraryRequest += 1;
        const requestId = ++bookRequest;
        let loadedBook = await store.getBook(book.id) || book;
        if (disposed || requestId !== bookRequest) return;
        const bookLanguage = loadedBook.language || lang;
        await loadData(bookLanguage, dataUrl);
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
        const chapter = Math.max(0, Math.min(activeBook.progress?.chapter || 0, chapters.length - 1));
        activeChapter = chapter;
        known = loadKnown(store);
        savedCards = new Map((await store.getCards()).map((entry) => [entry.id, entry]));
        if (disposed || requestId !== bookRequest) return;
        const chapterTitle = chapters[chapter]?.title || '';
        root.innerHTML = `<section class="reader-toolbar"><button class="button secondary" data-back>← Библиотека</button><div class="chapter-controls"><button class="icon-button" data-chapter="prev" aria-label="Предыдущая глава">‹</button><button class="button secondary chapter-picker" data-toc-open aria-label="Оглавление">${chapter + 1} / ${chapters.length} ☰</button><button class="icon-button" data-chapter="next" aria-label="Следующая глава">›</button></div><div class="reader-tools"><button class="button secondary" data-relax-toggle>Просто читать</button><button class="icon-button" data-typo aria-label="Оформление и подсветка">Aa</button><button class="icon-button" data-vocab aria-label="Слова главы">📝</button><button class="icon-button" data-bookmark aria-label="Добавить закладку">☆</button></div><div class="reader-speech-tools"><button class="button secondary" data-speak-reader aria-label="Озвучить с текущего места">▶</button><button class="button secondary" data-pause-reader aria-label="Пауза" disabled>Ⅱ</button><button class="button secondary" data-stop-reader aria-label="Остановить озвучивание" disabled>■</button><label class="speech-rate-label"><select data-speech-rate aria-label="Скорость озвучки"><option value="0.85">0.85×</option><option value="1">1.0×</option><option value="1.15">1.15×</option></select></label><span data-audio-status class="audio-status" aria-live="polite"></span></div></section><div class="reader-progress"><span data-progress></span></div><article class="reader" data-reader></article><div class="selection-bar" data-selection-bar hidden><span data-selection-text></span><button type="button" class="button" data-selection-open>Открыть</button></div>`;
        const restMode = !!store.getSetting('readerRestMode', false);
        root.classList.toggle('reader-rest-mode', restMode);
        root.querySelector('[data-relax-toggle]').textContent = restMode ? 'Вернуться к анализу' : 'Просто читать';
        root.querySelector('[data-speech-rate]').value = String(store.getSetting('restSpeechRate', 1));
        root.querySelector('[data-relax-toggle]').onclick = () => {
            const enabled = !root.classList.contains('reader-rest-mode');
            root.classList.toggle('reader-rest-mode', enabled);
            root.querySelector('[data-relax-toggle]').textContent = enabled ? 'Вернуться к анализу' : 'Просто читать';
            store.setSetting('readerRestMode', enabled);
            onSelectionChange();
        };
        root.querySelector('[data-speech-rate]').onchange = (event) => store.setSetting('restSpeechRate', Number(event.target.value));
        root.querySelector('[data-speak-reader]').disabled = !speech.ttsSupported();
        root.querySelector('[data-speak-reader]').onclick = () => { void playFrom(null); };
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
        applyTypography();
        article.addEventListener('click', (event) => {
            if (root.classList.contains('reader-rest-mode')) return;
            if (window.getSelection?.()?.toString().trim()) return;
            const target = event.target.closest?.('.reader-word');
            if (target) { touchActivity(); wordHandlers.get(target)?.(); }
        });
        root.querySelector('[data-back]').onclick = renderLibrary;
        root.querySelector('[data-toc-open]').onclick = () => { void openContents(); };
        root.querySelector('[data-typo]').onclick = openTypography;
        root.querySelector('[data-vocab]').onclick = openChapterWords;
        root.querySelector('[data-chapter="prev"]').disabled = chapter === 0;
        root.querySelector('[data-chapter="next"]').disabled = chapter >= chapters.length - 1;
        root.querySelector('[data-chapter="prev"]').onclick = () => changeChapter(chapter - 1);
        root.querySelector('[data-chapter="next"]').onclick = () => changeChapter(chapter + 1);
        root.querySelector('[data-bookmark]').onclick = async () => {
            const offset = readerScrolled(article);
            const blocks = readableBlocks();
            const snippet = blocks[firstVisibleBlockIndex(blocks)]?.textContent.trim().slice(0, 40) || '';
            try {
                await store.saveBookmark({
                    id: `${activeBook.id}:${chapter}:${offset}`,
                    bookId: activeBook.id,
                    chapter,
                    offset,
                    title: [chapterTitle, snippet && `«${snippet}…»`].filter(Boolean).join(' · '),
                    created: Date.now(),
                });
                root.querySelector('[data-bookmark]').textContent = '★';
            } catch (error) { showError(root, error); }
        };
        setReaderProgress(progressPercent(activeBook));
        article.innerHTML = `<header><p class="eyebrow">${escapeHtml(chapterTitle)}</p><h1>${escapeHtml(activeBook.title)}</h1>${activeBook.author ? `<p class="reader-author">${escapeHtml(activeBook.author)}</p>` : ''}${profileMarkup(chapters[chapter]?.levelProfile)}</header>`;
        const ctx = wordContext(activeBookLanguage);
        const content = chapters[chapter]?.content || '';
        const richChapter = chapters[chapter]?.html;
        const onWord = (word, sentence) => showWord(word, sentence, activeBook);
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
            decorateRichChapter(richContent, richChapter, ctx, onWord);
            for (const paragraph of richContent.querySelectorAll('p')) {
                if (!paragraph.textContent.trim()) continue;
                paragraph.after(paragraphActions(paragraph, paragraph.textContent.trim()));
            }
        } else {
            content.split(/\n{2,}/).filter(Boolean).forEach((paragraph, index) => {
                const section = document.createElement('section');
                section.className = 'reader-paragraph';
                const p = document.createElement('p');
                appendWords(p, paragraph, ctx, onWord);
                section.append(p, paragraphActions(p, paragraph));
                section.dataset.paragraph = String(index);
                article.append(section);
            });
        }
        const footer = document.createElement('footer');
        footer.className = 'chapter-end';
        if (chapter < chapters.length - 1) {
            const next = document.createElement('button');
            next.type = 'button';
            next.className = 'button';
            next.textContent = `Дальше: ${chapters[chapter + 1].title || `глава ${chapter + 2}`} →`;
            next.onclick = () => changeChapter(chapter + 1);
            footer.append(next);
        } else {
            footer.innerHTML = '<p class="muted">Конец. Слова, которые вы отметили, ждут в карточках.</p>';
        }
        article.append(footer);
        const progress = activeBook.progress || {};
        if (progress.scrollTop) scrollReaderTo(progress.scrollTop);
        else window.scrollTo(0, 0);
        const initialPercent = Math.min(100, Math.round((chapter + readerFraction(article)) / chapters.length * 100));
        if (initialPercent > progressPercent(activeBook)) {
            setReaderProgress(initialPercent);
            pendingProgress = { chapter, percent: initialPercent, scrollTop: readerScrolled(article) };
            void flushProgress();
        }
        bindReaderScroll(article, chapter, chapters.length);
        if (resumeListening) {
            resumeListening = false;
            if (speech.ttsSupported()) void playFrom(0);
        }
    }

    // ------------------------------------------------------------ phrase selection
    function sentenceForRange(range) {
        const start = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
        const block = start?.closest(BLOCK_SELECTOR) || activeArticle;
        const probe = document.createRange();
        probe.selectNodeContents(block);
        probe.setEnd(range.startContainer, range.startOffset);
        return sentenceAt(block.textContent || '', probe.toString().length, activeBookLanguage);
    }
    function onSelectionChange() {
        const bar = root.querySelector('[data-selection-bar]');
        if (!bar || !activeArticle?.isConnected) return;
        const selection = window.getSelection?.();
        const text = selection?.toString().replace(/\s+/g, ' ').trim() || '';
        const inside = selection?.rangeCount && activeArticle.contains(selection.anchorNode) && activeArticle.contains(selection.focusNode);
        const long = activeBookLanguage === 'zh' ? text.length >= 2 : /\s/.test(text);
        if (!inside || !long || text.length > 300 || root.classList.contains('reader-rest-mode')) {
            selectedPhrase = null;
            bar.hidden = true;
            return;
        }
        selectedPhrase = { text, sentence: sentenceForRange(selection.getRangeAt(0)) };
        bar.querySelector('[data-selection-text]').textContent = text.length > 60 ? `${text.slice(0, 57)}…` : text;
        bar.hidden = false;
    }
    document.addEventListener('selectionchange', onSelectionChange);
    root.addEventListener('pointerdown', (event) => {
        if (event.target.closest('[data-selection-bar]')) event.preventDefault();
    });
    root.addEventListener('click', (event) => {
        if (!event.target.closest('[data-selection-open]') || !selectedPhrase) return;
        const { text, sentence } = selectedPhrase;
        window.getSelection?.()?.removeAllRanges();
        void showWord(text, sentence, activeBook);
    });

    async function changeChapter(chapter) {
        await flushProgress();
        activeBook = await saveProgress(activeBook, { chapter, percent: progressPercent(activeBook), scrollTop: 0 }, store);
        await openBook(activeBook);
    }

    async function runParagraphTranslation(buttons, paragraph) {
        const output = buttons.nextElementSibling?.classList.contains('ai-result') ? buttons.nextElementSibling : document.createElement('p');
        output.className = 'ai-result';
        output.textContent = 'Ищем перевод…';
        buttons.after(output);
        try {
            const result = await translateSentence(paragraph, { lang: activeBookLanguage, storage: store });
            output.textContent = result.source === 'offline-bank' || result.cached ? result.text : `${result.text}\n(онлайн-переводчик MyMemory)`;
        } catch (error) { output.textContent = error.message; output.classList.add('error-message'); }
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
            output.textContent = await rewriteParagraph(paragraph, action, { settings, lang: activeBookLanguage, level: store.getSetting(activeBookLanguage === 'zh' ? 'levelZh' : 'levelEn', activeBookLanguage === 'zh' ? 3 : 'B1') });
        } catch (error) { output.textContent = error.message; output.classList.add('error-message'); }
        finally { buttons.querySelectorAll('button').forEach((button) => { button.disabled = !button.hasAttribute('data-speak-from') ? false : !speech.ttsSupported(); }); }
    }

    function changeFont(delta) {
        const size = Math.max(14, Math.min(34, Number(store.getSetting('fontSize', 20)) + delta));
        store.setSetting('fontSize', size);
        applyTypography();
    }

    renderLibrary();
    if (initialBook) await openBook(initialBook);
    return () => {
        disposed = true;
        detachReaderScroll?.();
        appShell?.classList.remove('is-reader-chrome-hidden');
        document.removeEventListener('selectionchange', onSelectionChange);
        stopReaderAudio();
        bookRequest += 1;
        if (panel?.open) panel.close();
        if (activeArticle?.isConnected && activeBook) {
            pendingProgress = {
                chapter: activeChapter,
                percent: Math.max(progressPercent(activeBook), Math.min(100, Math.round((activeChapter + readerFraction(activeArticle)) / (activeBook.chapters?.length || 1) * 100))),
                scrollTop: readerScrolled(activeArticle),
            };
        }
        void flushProgress();
    };
}
