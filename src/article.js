// Loading a web article as readable text. Browsers cannot fetch most sites directly (CORS), so the
// optional "by link" import asks the public Jina Reader service (r.jina.ai) to extract the article.
// It is only used when the person explicitly presses the button; the link is sent to that service.

export const ARTICLE_SERVICE = 'https://r.jina.ai/';

export function extractUrl(text) {
    const match = String(text ?? '').match(/https?:\/\/[^\s<>"')]+/i);
    return match ? match[0].replace(/[.,;:!?]+$/, '') : '';
}

/** True when a shared "text" is really just a link (optionally with a title line). */
export function isLinkOnlyShare(text) {
    const value = String(text ?? '').trim();
    const url = extractUrl(value);
    return !!url && value.replace(url, '').trim().length < 120 && value.split(/\s+/).length < 24;
}

export function markdownToText(markdown) {
    return String(markdown ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, '')
        .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '')
        .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
        .replace(/^[ \t]*[*+-][ \t]+/gm, '')
        .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, '')
        .replace(/(\*\*|__|~~|`)/g, '')
        .replace(/(^|\s)\*(\S[^*\n]*\S|\S)\*(?=\s|[.,;:!?]|$)/g, '$1$2')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** Understands both the JSON and the plain-text answers of the reader service. */
export function parseArticleResponse(raw, fallbackUrl = '') {
    let title = '';
    let body = '';
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
    let data = typeof raw === 'object' && raw !== null ? raw : null;
    if (!data) { try { data = JSON.parse(text); } catch { data = null; } }
    if (data && typeof data === 'object') {
        const payload = data.data || data;
        title = String(payload.title || '').trim();
        body = String(payload.content || payload.text || '');
    } else {
        const header = String(raw).match(/^Title:\s*(.*)$/m);
        title = header ? header[1].trim() : '';
        const marker = String(raw).match(/^Markdown Content:\s*$/m);
        body = marker ? String(raw).slice(marker.index + marker[0].length) : String(raw).replace(/^(Title|URL Source|Published Time|Warning):.*$/gm, '');
    }
    const content = markdownToText(body);
    if (content.length < 80) throw new Error('Не удалось получить текст статьи. Откройте её в браузере, скопируйте текст и вставьте сюда.');
    if (!title) title = content.split('\n')[0].slice(0, 80) || fallbackUrl;
    return { title, content };
}

export async function fetchArticle(url, { fetchImpl = globalThis.fetch?.bind(globalThis), signal } = {}) {
    const target = extractUrl(url);
    if (!target) throw new Error('Вставьте ссылку, которая начинается с http:// или https://');
    if (typeof fetchImpl !== 'function') throw new Error('Загрузка по ссылке недоступна в этом браузере.');
    let response;
    try {
        response = await fetchImpl(ARTICLE_SERVICE + target, { headers: { Accept: 'application/json' }, signal });
    } catch (error) {
        throw new Error(`Не удалось загрузить статью (нужен интернет): ${error.message}`);
    }
    if (!response.ok) throw new Error(`Сервис извлечения статей ответил ${response.status}. Вставьте текст статьи вручную.`);
    const type = response.headers?.get?.('content-type') || '';
    const raw = /json/i.test(type) ? await response.json() : await response.text();
    return { ...parseArticleResponse(raw, target), url: target };
}
