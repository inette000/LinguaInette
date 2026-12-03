import { storage } from './storage.js';
import { mountReader, processShareTarget } from './reader.js';
import { chatCompletion } from './llm.js';
import { loadData } from './levels.js';
import { sentencesFor, shuffle } from './bank.js';
import { buildQueue, review, GRADES } from './srs.js';
import * as speech from './speech.js';
import { scoreSpeech } from './diff.js';

const app = document.querySelector('#app');
const nav = document.querySelector('.bottom-nav');
const tabs = ['read', 'cards', 'practice'];
let activeTab = 'read';
let settingsScreen = false;
let sessionQueue = [];
let sessionIndex = 0;
let answerShown = false;
let tabCleanup;
let stopListening;
let renderVersion = 0;
let startupSharedBook = null;
let startupShareNotice = '';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;',
}[char]));
const settings = () => {
    const language = storage.getSetting('language', 'en');
    return {
        language,
        level: language === 'zh' ? storage.getSetting('levelZh', 3) : storage.getSetting('levelEn', 'B1'),
        theme: storage.getSetting('theme', 'light'),
    };
};
const setStatus = (element, message, error = false) => {
    if (!element?.isConnected) return;
    element.textContent = message;
    element.classList.toggle('error-message', error);
};
const isCurrentTab = (tab, version) => version === renderVersion && activeTab === tab && !settingsScreen;

function selectTab(tab) {
    activeTab = tabs.includes(tab) ? tab : 'read';
    settingsScreen = false;
    nav.hidden = false;
    nav.querySelectorAll('[data-tab]').forEach((button) => {
        if (button.dataset.tab === activeTab) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    });
    render();
}

function render() {
    const version = ++renderVersion;
    stopListening?.();
    stopListening = null;
    tabCleanup?.();
    tabCleanup = null;
    document.documentElement.dataset.theme = settings().theme;
    if (settingsScreen) { renderSettings(); return; }
    if (activeTab === 'read') {
        const initialBook = startupSharedBook;
        const shareNotice = startupShareNotice;
        startupSharedBook = null;
        startupShareNotice = '';
        void mountReader(app, {
            lang: settings().language,
            level: settings().level,
            setLang: (language) => { storage.setSetting('language', language); render(); },
            initialBook,
            shareNotice,
        }).then((cleanup) => {
            if (version === renderVersion) tabCleanup = cleanup;
            else cleanup();
        }).catch((error) => { if (version === renderVersion) app.textContent = error.message; });
    } else if (activeTab === 'cards') void renderCards(version).catch((error) => {
        if (version === renderVersion) app.textContent = error.message;
    });
    else void renderPractice(version).catch((error) => {
        if (version === renderVersion) app.textContent = error.message;
    });
}

async function renderCards(version = renderVersion) {
    const cards = await storage.getCards();
    if (!isCurrentTab('cards', version)) return;
    app.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Словарь</p><h1>Слова и карточки</h1></div><button class="button" data-review>Повторить</button></section>
      <section class="stats-strip"><span><strong>${cards.length}</strong> всего</span><span><strong>${cards.filter((card) => card.due <= Date.now() && card.status !== 'known').length}</strong> к повторению</span></section>
      <div class="button-row"><button class="button secondary" data-export>Экспорт JSON</button><button class="button secondary" data-export-csv>Экспорт CSV для Anki</button><label class="button secondary file-button">Импорт JSON<input type="file" accept="application/json,.json" data-import hidden></label></div>
      <section class="card-list" data-card-list></section>`;
    const list = app.querySelector('[data-card-list]');
    if (!cards.length) list.innerHTML = '<p class="empty-state">Нажмите на слово в книге и добавьте его в карточки.</p>';
    for (const card of cards.sort((a, b) => b.added - a.added)) {
        const row = document.createElement('article');
        row.className = 'vocab-row';
        const info = document.createElement('div');
        info.innerHTML = '<strong></strong><p></p><small></small>';
        info.querySelector('strong').textContent = card.word;
        info.querySelector('p').textContent = card.translation || card.context || 'Перевод или контекст не добавлен';
        info.querySelector('small').textContent = `${card.lang.toUpperCase()} · ${card.status || 'learning'}`;
        if (card.contextSentence || card.context) {
            const context = document.createElement('p');
            context.className = 'card-context';
            context.textContent = card.contextSentence || card.context;
            info.append(context);
            if (card.sourceTitle) {
                const source = document.createElement('small');
                source.className = 'card-source';
                source.textContent = `Источник: ${card.sourceTitle}`;
                info.append(source);
            }
        }
        const remove = document.createElement('button');
        remove.className = 'icon-button danger';
        remove.type = 'button';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Удалить карточку ${card.word}`);
        remove.onclick = async () => {
            await storage.deleteCard(card.id);
            if (isCurrentTab('cards', version)) await renderCards(version);
        };
        row.append(info, remove);
        list.append(row);
    }
    app.querySelector('[data-review]').onclick = () => startReview(cards);
    app.querySelector('[data-export]').onclick = () => download('lingua-tavern-cards.json', JSON.stringify({ app: 'lingua-tavern', version: 1, cards }, null, 2), 'application/json');
    app.querySelector('[data-export-csv]').onclick = () => {
        const quote = (value) => `"${String(value ?? '').replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`;
        const rows = [
            ['Слово', 'Перевод', 'Произношение', 'Предложение из книги', 'Источник'],
            ...cards.map((card) => [card.word, card.translation || card.context, card.pronunciation, card.contextSentence || card.context, card.sourceTitle]),
        ];
        download('lingua-tavern-anki.csv', rows.map((row) => row.map(quote).join(';')).join('\n'), 'text/csv');
    };
    app.querySelector('[data-import]').onchange = async (event) => {
        try {
            const data = JSON.parse(await event.target.files[0].text());
            if (data.app !== 'lingua-tavern' || !Array.isArray(data.cards)) throw new Error('Файл не является резервной копией Lingua Tavern.');
            for (const card of data.cards) if (card?.id && card?.word) await storage.saveCard(card);
            if (isCurrentTab('cards', version)) await renderCards(version);
        } catch (error) { window.alert(error.message); }
    };
}

function startReview(cards) {
    sessionQueue = buildQueue(cards, { newLimit: 20 });
    sessionIndex = 0;
    answerShown = false;
    showReviewCard();
}

function showReviewCard() {
    const card = sessionQueue[sessionIndex];
    if (!card) {
        app.innerHTML = '<section class="empty-state"><p class="eyebrow">Сессия завершена</p><h1>Отличная работа!</h1><button class="button" data-back>К словам</button></section>';
        app.querySelector('[data-back]').onclick = () => renderCards();
        return;
    }
    const contextSentence = card.contextSentence || card.context || '';
    const clozeWord = card.contextWord || card.word;
    const escapedWord = clozeWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const frontContext = contextSentence.replace(new RegExp(escapedWord, 'i'), '_____');
    app.innerHTML = `<section class="review-card"><p class="eyebrow">Карточка ${sessionIndex + 1} из ${sessionQueue.length}</p><h1>${esc(card.word)}</h1>${contextSentence ? `<p class="review-context">${esc(answerShown ? contextSentence : frontContext)}</p>` : ''}${answerShown && card.sourceTitle ? `<small class="card-source">Источник: ${esc(card.sourceTitle)}</small>` : ''}<button class="button secondary" data-reveal>${answerShown ? 'Скрыть ответ' : 'Показать ответ'}</button><p class="review-answer" ${answerShown ? '' : 'hidden'}>${esc(card.translation || card.context || 'Ответ не задан')}</p>${answerShown && contextSentence ? '<button class="text-button" data-speak-context>Озвучить предложение</button>' : ''}<div class="button-row review-grades" ${answerShown ? '' : 'hidden'}><button class="button secondary" data-grade="again">Снова</button><button class="button" data-grade="good">Знаю</button></div><button class="text-button" data-back>Завершить повторение</button></section>`;
    app.querySelector('[data-reveal]').onclick = () => { answerShown = !answerShown; showReviewCard(); };
    app.querySelector('[data-speak-context]')?.addEventListener('click', () => {
        void speech.speak(contextSentence, { lang: card.lang });
    });
    app.querySelectorAll('[data-grade]').forEach((button) => {
        button.onclick = async () => {
            const grade = GRADES[button.dataset.grade];
            await storage.saveCard({ ...card, ...review(card, grade) });
            sessionIndex += 1;
            answerShown = false;
            showReviewCard();
        };
    });
    app.querySelector('[data-back]').onclick = () => renderCards();
}

async function renderPractice(version = renderVersion) {
    const { language, level } = settings();
    const [books, cards] = await Promise.all([storage.getBooks(), storage.getCards()]);
    if (!isCurrentTab('practice', version)) return;
    const notes = storage.getSetting('writingNotes', []);
    const averageProgress = books.length ? Math.round(books.reduce((sum, book) => sum + (book.progress?.percent || 0), 0) / books.length) : 0;
    app.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Тренировка</p><h1>Практика</h1></div></section>
      <section class="stats-strip"><span><strong>${books.length}</strong> текстов</span><span><strong>${averageProgress}%</strong> чтения в среднем</span><span><strong>${cards.length}</strong> карточек</span><span><strong>${notes.length}</strong> заметок</span></section>
      <section class="practice-panel"><div class="section-title"><h2>Офлайн-предложения</h2><button class="text-button" data-next>Другое предложение</button></div><p class="practice-sentence" data-sentence>Загружаем банк…</p><p class="muted" data-translation></p><div class="button-row"><button class="button secondary" data-speak>Озвучить</button><button class="button secondary" data-listen ${speech.asrSupported() ? '' : 'hidden'}>Повторить голосом</button><button class="button" data-answer>Написать ответ</button></div><p data-speech-result class="muted" aria-live="polite"></p><textarea data-writing rows="3" placeholder="Напишите 2–3 предложения по теме прочитанного…"></textarea><div class="button-row"><button class="button" data-check>Проверить текст с ИИ</button><button class="button secondary" data-save-writing>Сохранить заметку</button></div><p data-practice-status class="muted" aria-live="polite"></p></section>
      <section class="practice-panel"><h2>Карточки к повторению</h2><button class="button secondary" data-card-review>Начать повторение</button></section>`;
    const sentence = app.querySelector('[data-sentence]');
    const translation = app.querySelector('[data-translation]');
    async function nextSentence() {
        try {
            const bank = await sentencesFor(language, language === 'zh' ? Number(level) || 3 : ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].indexOf(level) + 1);
            if (!isCurrentTab('practice', version) || !sentence.isConnected) return;
            const item = shuffle(bank)[0];
            if (!item) throw new Error('Встроенный банк предложений недоступен.');
            sentence.textContent = item.t;
            translation.textContent = item.tr || '';
        } catch (error) {
            if (isCurrentTab('practice', version)) setStatus(app.querySelector('[data-practice-status]'), error.message, true);
        }
    }
    await nextSentence();
    if (!isCurrentTab('practice', version)) return;
    app.querySelector('[data-next]').onclick = nextSentence;
    app.querySelector('[data-speak]').onclick = () => speech.speak(sentence.textContent, { lang: language });
    app.querySelector('[data-listen]')?.addEventListener('click', async () => {
        const output = app.querySelector('[data-speech-result]');
        const button = app.querySelector('[data-listen]');
        button.disabled = true;
        setStatus(output, 'Слушаем… Повторите предложение.');
        let stopCapture;
        try {
            const capture = speech.listen({
                lang: language,
                onInterim: (text) => setStatus(output, text ? `Слышим: ${text}` : 'Слушаем…'),
            });
            stopCapture = capture.stop;
            stopListening = stopCapture;
            const result = await capture.promise;
            if (!isCurrentTab('practice', version)) return;
            if (result.empty) setStatus(output, 'Не удалось распознать речь. Попробуйте ещё раз.');
            else {
                const score = scoreSpeech(sentence.textContent, result.text, language);
                setStatus(output, `Совпадение: ${score.score}%. ${result.text}`);
            }
        } catch (error) {
            if (isCurrentTab('practice', version)) setStatus(output, error.message, true);
        } finally {
            if (isCurrentTab('practice', version)) button.disabled = false;
            if (stopListening === stopCapture) stopListening = null;
        }
    });
    app.querySelector('[data-answer]').onclick = () => app.querySelector('[data-writing]').focus();
    app.querySelector('[data-save-writing]').onclick = () => {
        const notes = storage.getSetting('writingNotes', []);
        notes.push({ text: app.querySelector('[data-writing]').value, date: Date.now() });
        storage.setSetting('writingNotes', notes.slice(-100));
        setStatus(app.querySelector('[data-practice-status]'), 'Заметка сохранена на этом устройстве.');
    };
    app.querySelector('[data-check]').onclick = async () => {
        const status = app.querySelector('[data-practice-status]');
        const text = app.querySelector('[data-writing]').value.trim();
        if (!text) { setStatus(status, 'Сначала напишите короткий текст.'); return; }
        try {
            const result = await chatCompletion([
                { role: 'system', content: 'Correct the learner text with minimal changes. Explain briefly in Russian.' },
                { role: 'user', content: text },
            ]);
            setStatus(status, result);
        } catch (error) { setStatus(status, error.message, true); }
    };
    app.querySelector('[data-card-review]').onclick = async () => {
        const cards = await storage.getCards();
        if (isCurrentTab('practice', version)) startReview(cards);
    };
}

function renderSettings() {
    nav.hidden = true;
    const { language, level, theme } = settings();
    app.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Персонализация</p><h1>Настройки</h1></div><button class="button secondary" data-close>Готово</button></section>
      <form class="settings-form">
        <label>Язык чтения<select name="language"><option value="en">English</option><option value="zh">中文</option></select></label>
        <label>Уровень CEFR / HSK<input name="level" value="${esc(level)}" placeholder="B1 или 3"></label>
        <label>Тема<select name="theme"><option value="light">Светлая</option><option value="sepia">Сепия</option><option value="dark">Тёмная</option></select></label>
        <h2>OpenAI-совместимый API <span class="muted">(необязательно)</span></h2>
        <label>API Base URL<input name="apiBase" type="url" autocomplete="url" placeholder="https://api.openai.com/v1"></label>
        <label>Model<input name="apiModel" autocomplete="off" placeholder="gpt-4o-mini"></label>
        <label>API Key<input name="apiKey" type="password" autocomplete="off" placeholder="Хранится только в этом браузере"></label>
        <p class="muted">Ключ сохраняется в localStorage. Читать, учить слова и повторять карточки можно без ключа и сети.</p>
        <div class="button-row"><button class="button" type="button" data-test-api>Проверить подключение</button><button class="button secondary" type="submit">Сохранить настройки</button></div>
        <p data-settings-status class="muted" aria-live="polite"></p>
      </form>`;
    const form = app.querySelector('form');
    form.elements.language.value = language;
    form.elements.level.value = level;
    form.elements.theme.value = theme;
    form.elements.apiBase.value = storage.getSetting('apiBase', 'https://api.openai.com/v1');
    form.elements.apiModel.value = storage.getSetting('apiModel', 'gpt-4o-mini');
    form.elements.apiKey.value = storage.getSetting('apiKey', '');
    form.elements.language.onchange = () => {
        form.elements.level.value = form.elements.language.value === 'zh'
            ? storage.getSetting('levelZh', 3)
            : storage.getSetting('levelEn', 'B1');
    };
    app.querySelector('[data-close]').onclick = () => { settingsScreen = false; nav.hidden = false; render(); };
    form.onsubmit = (event) => {
        event.preventDefault();
        storage.setSetting('language', form.elements.language.value);
        storage.setSetting(form.elements.language.value === 'zh' ? 'levelZh' : 'levelEn',
            form.elements.language.value === 'zh' ? Number(form.elements.level.value) : form.elements.level.value.trim());
        for (const key of ['theme', 'apiBase', 'apiModel', 'apiKey']) storage.setSetting(key, form.elements[key].value.trim());
        settingsScreen = false;
        nav.hidden = false;
        render();
    };
    app.querySelector('[data-test-api]').onclick = async () => {
        const status = app.querySelector('[data-settings-status]');
        try {
            const response = await chatCompletion([{ role: 'user', content: 'Reply with OK.' }], { settings: {
                apiBase: form.elements.apiBase.value.trim(),
                apiModel: form.elements.apiModel.value.trim(),
                apiKey: form.elements.apiKey.value.trim(),
            } });
            setStatus(status, `Подключение работает: ${response}`);
        } catch (error) { setStatus(status, error.message, true); }
    };
}

function download(filename, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

nav.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tab]');
    if (button) selectTab(button.dataset.tab);
});
document.querySelector('#settings-open').addEventListener('click', () => {
    stopListening?.();
    stopListening = null;
    renderVersion += 1;
    tabCleanup?.();
    tabCleanup = null;
    settingsScreen = true;
    renderSettings();
});

async function start() {
    await loadData(settings().language, new URL('../data/', import.meta.url).href);
    if (location.search) {
        const params = new URLSearchParams(location.search);
        if (params.has('share') || params.has('text') || params.has('url') || params.has('title')) {
            const cleanUrl = `${location.pathname}${location.hash}`;
            history.replaceState(null, '', cleanUrl);
            const shared = await processShareTarget(params, storage, settings().language);
            startupSharedBook = shared.book;
            startupShareNotice = shared.notice;
        }
    }
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
        navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('Offline support could not be enabled.', error));
    }
    render();
}

start().catch((error) => {
    app.innerHTML = `<p class="error-message">${esc(error.message)}</p>`;
});
