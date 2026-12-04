import { storage } from './storage.js';
import { mountReader, processShareTarget } from './reader.js';
import { chatCompletion, checkWriting, context as llmContext } from './llm.js';
import { loadData } from './levels.js';
import { sentencesFor, shuffle } from './bank.js';
import { buildQueue, review, GRADES, dayKey, streak, intervalLabel } from './srs.js';
import * as speech from './speech.js';
import { scoreSpeech, diffHtml } from './diff.js';
import { logActivity as baseLogActivity, readingSecondsToday, formatMinutes } from './activity.js';
import { loadKnown } from './known.js';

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
let startupSharedUrl = '';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;',
}[char]));
const settings = () => {
    const language = storage.getSetting('language', 'en');
    return {
        language,
        level: language === 'zh' ? Number(storage.getSetting('levelZh', 3)) || 3 : String(storage.getSetting('levelEn', 'B1')).toUpperCase(),
        theme: storage.getSetting('theme', 'light'),
    };
};
const setStatus = (element, message, error = false) => {
    if (!element?.isConnected) return;
    element.textContent = message;
    element.classList.toggle('error-message', error);
};
const API_PRESETS = {
    openai: { label: 'OpenAI', apiBase: 'https://api.openai.com/v1', apiModel: 'gpt-4o-mini' },
    openrouter: { label: 'OpenRouter', apiBase: 'https://openrouter.ai/api/v1', apiModel: 'openai/gpt-4o-mini' },
    groq: { label: 'Groq', apiBase: 'https://api.groq.com/openai/v1', apiModel: 'llama-3.3-70b-versatile' },
    deepseek: { label: 'DeepSeek', apiBase: 'https://api.deepseek.com/v1', apiModel: 'deepseek-chat' },
    gemini: { label: 'Gemini (OpenAI-compat)', apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai', apiModel: 'gemini-2.0-flash' },
};
const EN_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const hasApiKey = () => !!String(storage.getSetting('apiKey', '')).trim();
const NO_KEY_HINT = 'Добавьте API-ключ в настройках, чтобы использовать ИИ.';
const logActivity = (kind) => baseLogActivity(storage, kind);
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
    const theme = settings().theme;
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', { dark: '#171d1b', sepia: '#eee3d1' }[theme] || '#fffefa');
    if (settingsScreen) { renderSettings(); return; }
    if (activeTab === 'read') {
        const initialBook = startupSharedBook;
        const shareNotice = startupShareNotice;
        const sharedUrl = startupSharedUrl;
        startupSharedBook = null;
        startupShareNotice = '';
        startupSharedUrl = '';
        void mountReader(app, {
            lang: settings().language,
            setLang: (language) => { storage.setSetting('language', language); render(); },
            initialBook,
            shareNotice,
            sharedUrl,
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
    const now = Date.now();
    const dueCount = cards.filter((card) => card.status !== 'known' && card.last > 0 && card.due <= now).length;
    const freshCount = cards.filter((card) => card.status !== 'known' && !card.last).length;
    const days = storage.getSetting('activityDays', {});
    app.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Словарь</p><h1>Слова и карточки</h1></div><button class="button" data-review>Повторить</button></section>
      <section class="stats-strip"><span><strong>${cards.length}</strong> всего</span><span><strong>${dueCount}</strong> к повторению</span><span><strong>${freshCount}</strong> новых</span><span><strong>${streak(days)}</strong> дн. подряд</span></section>
      <input type="search" class="search-input" data-search placeholder="Поиск по словам и переводам" aria-label="Поиск по карточкам" ${cards.length ? '' : 'hidden'}>
      <div class="button-row"><button class="button secondary" data-export>Экспорт JSON</button><button class="button secondary" data-export-csv>Экспорт CSV для Anki</button><label class="button secondary file-button">Импорт JSON<input type="file" accept="application/json,.json" data-import hidden></label></div>
      <p class="muted" data-cards-status aria-live="polite"></p>
      <section class="card-list" data-card-list></section>`;
    const list = app.querySelector('[data-card-list]');
    const search = app.querySelector('[data-search]');
    const sorted = [...cards].sort((a, b) => (b.added || 0) - (a.added || 0));

    function drawList() {
        const query = search.value.trim().toLowerCase();
        const shown = query
            ? sorted.filter((card) => [card.word, card.translation, card.meaning, card.contextSentence, card.sourceTitle]
                .some((field) => String(field || '').toLowerCase().includes(query)))
            : sorted;
        list.replaceChildren();
        if (!shown.length) {
            const empty = document.createElement('p');
            empty.className = 'empty-state';
            empty.textContent = cards.length ? 'Ничего не найдено.' : 'Нажмите на слово в книге и добавьте его в карточки.';
            list.append(empty);
            return;
        }
        for (const card of shown) {
            const row = document.createElement('article');
            row.className = 'vocab-row';
            const info = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = card.word;
            if (card.pronunciation) {
                const ipa = document.createElement('span');
                ipa.className = 'muted card-ipa';
                ipa.textContent = ` ${card.pronunciation}`;
                title.append(ipa);
            }
            info.append(title);
            if (card.translation) {
                const translation = document.createElement('p');
                translation.textContent = card.translation;
                info.append(translation);
            }
            if (card.meaning && card.meaning !== card.translation) {
                const meaning = document.createElement('p');
                meaning.className = 'muted';
                meaning.textContent = card.meaning;
                info.append(meaning);
            }
            const meta = document.createElement('small');
            meta.textContent = `${(card.lang || 'en').toUpperCase()} · ${card.status === 'known' ? 'выучено' : card.last ? `интервал ${intervalLabel(card)}` : 'новое'}`;
            info.append(meta);
            const sentence = card.contextSentence || card.context;
            if (sentence) {
                const context = document.createElement('p');
                context.className = 'card-context';
                context.textContent = sentence;
                info.append(context);
                if (card.sourceTitle) {
                    const source = document.createElement('small');
                    source.className = 'card-source';
                    source.textContent = `Источник: ${card.sourceTitle}`;
                    info.append(source);
                }
            }
            const actions = document.createElement('div');
            actions.className = 'vocab-actions';
            const known = document.createElement('button');
            known.className = 'icon-button';
            known.type = 'button';
            known.textContent = card.status === 'known' ? '↺' : '✓';
            known.title = card.status === 'known' ? 'Вернуть в изучение' : 'Отметить выученным';
            known.setAttribute('aria-label', known.title);
            known.onclick = async () => {
                await storage.saveCard({ ...card, status: card.status === 'known' ? 'learning' : 'known' });
                if (isCurrentTab('cards', version)) await renderCards(version);
            };
            const remove = document.createElement('button');
            remove.className = 'icon-button danger';
            remove.type = 'button';
            remove.textContent = '×';
            remove.setAttribute('aria-label', `Удалить карточку ${card.word}`);
            remove.onclick = async () => {
                if (!window.confirm(`Удалить «${card.word}»?`)) return;
                await storage.deleteCard(card.id);
                if (isCurrentTab('cards', version)) await renderCards(version);
            };
            actions.append(known, remove);
            row.append(info, actions);
            list.append(row);
        }
    }
    drawList();
    search.oninput = drawList;
    app.querySelector('[data-review]').onclick = () => startReview(cards);
    app.querySelector('[data-export]').onclick = () => download('lingua-tavern-cards.json', JSON.stringify({ app: 'lingua-tavern', version: 2, cards, known: [...loadKnown(storage)] }, null, 2), 'application/json');
    app.querySelector('[data-export-csv]').onclick = () => {
        const quote = (value) => `"${String(value ?? '').replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`;
        const rows = [
            ['Слово', 'Перевод', 'Произношение', 'Предложение из книги', 'Источник'],
            ...cards.map((card) => [card.word, card.translation || card.meaning, card.pronunciation, card.contextSentence || card.context, card.sourceTitle]),
        ];
        // BOM keeps Cyrillic readable when the file is opened in Excel; Anki reads UTF-8 either way.
        download('lingua-tavern-anki.csv', `﻿${rows.map((row) => row.map(quote).join(';')).join('\n')}`, 'text/csv;charset=utf-8');
    };
    app.querySelector('[data-import]').onchange = async (event) => {
        const status = app.querySelector('[data-cards-status]');
        try {
            const file = event.target.files?.[0];
            if (!file) return;
            const data = JSON.parse(await file.text());
            if (data.app !== 'lingua-tavern' || !Array.isArray(data.cards)) throw new Error('Файл не является резервной копией Lingua Tavern.');
            const existing = new Map(cards.map((card) => [card.id, card]));
            let added = 0;
            for (const card of data.cards) {
                if (!card?.id || !card?.word) continue;
                const old = existing.get(card.id);
                // Never overwrite progress that is further along than the backup.
                if (old && (old.last || 0) >= (card.last || 0)) continue;
                await storage.saveCard(card);
                added += 1;
            }
            if (Array.isArray(data.known)) {
                const merged = loadKnown(storage);
                for (const key of data.known) if (typeof key === 'string') merged.add(key);
                storage.setSetting('knownWords', [...merged]);
            }
            if (isCurrentTab('cards', version)) {
                await renderCards(version);
                setStatus(app.querySelector('[data-cards-status]'), `Импортировано карточек: ${added}.`);
            }
        } catch (error) { setStatus(status, error.message, true); }
    };
}

function startReview(cards) {
    sessionQueue = buildQueue(cards, { newLimit: 20 });
    sessionIndex = 0;
    answerShown = false;
    showReviewCard();
}

const REVIEW_GRADES = [['again', 'Снова'], ['hard', 'Трудно'], ['good', 'Хорошо'], ['easy', 'Легко']];

function showReviewCard() {
    const card = sessionQueue[sessionIndex];
    const leave = () => selectTab(activeTab === 'practice' ? 'practice' : 'cards');
    if (!card) {
        const done = sessionQueue.length > 0;
        app.innerHTML = `<section class="empty-state review-card"><p class="eyebrow">${done ? 'Сессия завершена' : 'Пока пусто'}</p><h1>${done ? 'Отличная работа!' : 'Повторять нечего'}</h1>${done ? `<p class="muted">Повторено карточек: ${sessionQueue.length}.</p>` : '<p class="muted">Добавьте слова из книги — новые карточки появятся здесь.</p>'}<button class="button" data-back>Готово</button></section>`;
        app.querySelector('[data-back]').onclick = leave;
        return;
    }
    const contextSentence = card.contextSentence || card.context || '';
    const clozeWord = card.contextWord || card.word;
    const escapedWord = clozeWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const frontContext = contextSentence.replace(new RegExp(escapedWord, 'i'), '_____');
    const answer = card.translation || card.meaning || (contextSentence ? '' : 'Ответ не задан');
    app.innerHTML = `<section class="review-card"><p class="eyebrow">Карточка ${sessionIndex + 1} из ${sessionQueue.length}</p><h1>${esc(card.word)}</h1>${card.pronunciation ? `<p class="muted">${esc(card.pronunciation)}</p>` : ''}${contextSentence ? `<p class="review-context">${esc(answerShown ? contextSentence : frontContext)}</p>` : ''}${answerShown && card.sourceTitle ? `<small class="card-source">Источник: ${esc(card.sourceTitle)}</small>` : ''}${answerShown ? `<p class="review-answer">${esc(answer)}</p>${card.meaning && card.meaning !== answer ? `<p class="muted">${esc(card.meaning)}</p>` : ''}` : '<button class="button secondary" data-reveal>Показать ответ</button>'}<div class="button-row review-actions"><button class="text-button" data-speak-word>Слово</button>${contextSentence ? '<button class="text-button" data-speak-context>Предложение</button>' : ''}</div>${answerShown ? `<div class="button-row review-grades">${REVIEW_GRADES.map(([key, label]) => `<button class="button ${key === 'again' ? 'secondary' : ''}" data-grade="${key}">${label}</button>`).join('')}</div>` : ''}<button class="text-button" data-back>Завершить повторение</button></section>`;
    app.querySelector('[data-reveal]')?.addEventListener('click', () => { answerShown = true; showReviewCard(); });
    app.querySelector('[data-speak-word]').onclick = () => { void speech.speak(card.word, { lang: card.lang, rate: 0.85 }); };
    app.querySelector('[data-speak-context]')?.addEventListener('click', () => { void speech.speak(contextSentence, { lang: card.lang }); });
    app.querySelectorAll('[data-grade]').forEach((button) => {
        button.onclick = async () => {
            button.disabled = true;
            const grade = GRADES[button.dataset.grade];
            await storage.saveCard({ ...card, ...review(card, grade) });
            logActivity('review');
            sessionIndex += 1;
            answerShown = false;
            showReviewCard();
        };
    });
    app.querySelector('[data-back]').onclick = leave;
}

async function renderPractice(version = renderVersion) {
    const { language, level } = settings();
    const [books, cards] = await Promise.all([storage.getBooks(), storage.getCards()]);
    if (!isCurrentTab('practice', version)) return;
    const notes = storage.getSetting('writingNotes', []);
    const days = storage.getSetting('activityDays', {});
    const averageProgress = books.length ? Math.round(books.reduce((sum, book) => sum + (book.progress?.percent || 0), 0) / books.length) : 0;
    const lastBook = [...books].sort((a, b) => (b.progress?.savedAt || b.added || 0) - (a.progress?.savedAt || a.added || 0))[0];
    const writingPrompt = lastBook
        ? `Напишите 2–3 предложения о том, что вы прочитали в «${lastBook.title}»…`
        : 'Напишите 2–3 предложения о своём дне…';
    app.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Тренировка</p><h1>Практика</h1></div></section>
      <section class="stats-strip"><span><strong>${books.length}</strong> текстов</span><span><strong>${averageProgress}%</strong> прочитано</span><span><strong>${cards.length}</strong> карточек</span><span><strong>${Math.floor(readingSecondsToday(storage) / 60)}</strong> мин сегодня</span><span><strong>${streak(days)}</strong> дн. подряд</span></section>
      <section class="practice-panel"><div class="section-title"><h2>Фраза для повторения</h2><button class="text-button" data-next>Другая</button></div><p class="practice-sentence" data-sentence>Загружаем банк…</p><p class="muted" data-translation></p><div class="button-row"><button class="button secondary" data-speak>Озвучить</button><button class="button secondary" data-listen ${speech.asrSupported() ? '' : 'hidden'}>Повторить голосом</button></div><p data-speech-result class="muted" aria-live="polite"></p></section>
      <section class="practice-panel"><h2>Короткое письмо</h2><textarea data-writing rows="4" placeholder="${esc(writingPrompt)}"></textarea><div class="button-row"><button class="button" data-check>Проверить с ИИ</button><button class="button secondary" data-save-writing>Сохранить заметку</button></div><p data-practice-status class="muted" aria-live="polite"></p><div data-writing-result class="writing-result" hidden></div></section>
      <section class="practice-panel"><h2>Карточки к повторению</h2><p class="muted">Слов в очереди: ${buildQueue(cards, { newLimit: 20 }).length}</p><button class="button secondary" data-card-review>Начать повторение</button></section>`;
    const sentence = app.querySelector('[data-sentence]');
    const translation = app.querySelector('[data-translation]');
    const levelNumber = language === 'zh' ? Number(level) || 3 : Math.max(1, EN_LEVELS.indexOf(level) + 1);
    let lastSentence = '';
    async function nextSentence() {
        try {
            const bank = await sentencesFor(language, levelNumber);
            if (!isCurrentTab('practice', version) || !sentence.isConnected) return;
            const item = shuffle(bank).find((entry) => entry.t !== lastSentence);
            if (!item) throw new Error('Встроенный банк предложений недоступен.');
            lastSentence = item.t;
            sentence.textContent = item.t;
            translation.textContent = [item.py, item.tr].filter(Boolean).join(' · ');
            setStatus(app.querySelector('[data-speech-result]'), '');
        } catch (error) {
            if (isCurrentTab('practice', version)) setStatus(app.querySelector('[data-practice-status]'), error.message, true);
        }
    }
    await nextSentence();
    if (!isCurrentTab('practice', version)) return;
    app.querySelector('[data-next]').onclick = nextSentence;
    app.querySelector('[data-speak]').onclick = () => {
        if (!speech.ttsSupported()) setStatus(app.querySelector('[data-speech-result]'), 'Озвучка не поддерживается этим браузером.', true);
        else void speech.speak(sentence.textContent, { lang: language });
    };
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
                setStatus(output, `Совпадение: ${score.score}%. Вы сказали: ${result.text}`);
                logActivity('speech');
            }
        } catch (error) {
            if (isCurrentTab('practice', version)) setStatus(output, error.message, true);
        } finally {
            if (isCurrentTab('practice', version)) button.disabled = false;
            if (stopListening === stopCapture) stopListening = null;
        }
    });
    const writing = app.querySelector('[data-writing]');
    app.querySelector('[data-save-writing]').onclick = () => {
        const status = app.querySelector('[data-practice-status]');
        const text = writing.value.trim();
        if (!text) { setStatus(status, 'Сначала напишите короткий текст.'); return; }
        const saved = storage.getSetting('writingNotes', []);
        saved.push({ text, date: Date.now(), source: lastBook?.title || '' });
        storage.setSetting('writingNotes', saved.slice(-100));
        logActivity('writing');
        setStatus(status, 'Заметка сохранена на этом устройстве.');
    };
    app.querySelector('[data-check]').onclick = async (event) => {
        const status = app.querySelector('[data-practice-status]');
        const result = app.querySelector('[data-writing-result]');
        const text = writing.value.trim();
        if (!text) { setStatus(status, 'Сначала напишите короткий текст.'); return; }
        if (!hasApiKey()) { setStatus(status, NO_KEY_HINT); return; }
        const button = event.currentTarget;
        button.disabled = true;
        setStatus(status, 'Проверяем…');
        try {
            const check = await checkWriting(text, llmContext());
            if (!isCurrentTab('practice', version)) return;
            setStatus(status, '');
            result.hidden = false;
            result.innerHTML = `<p class="writing-diff">${diffHtml(text, check.corrected)}</p>${check.natural ? `<p><strong>Естественнее:</strong> ${esc(check.natural)}</p>` : ''}${check.errors.length ? `<ul>${check.errors.map((e) => `<li><del class="lt-del">${esc(e.wrong)}</del> → <ins class="lt-ins">${esc(e.right)}</ins><br><small class="muted">${esc(e.why)}</small></li>`).join('')}</ul>` : ''}${check.praise ? `<p>${esc(check.praise)}</p>` : ''}${check.tip ? `<p class="muted">${esc(check.tip)}</p>` : ''}<p class="muted">Оценка: ${check.score}/5</p>`;
            logActivity('writing');
        } catch (error) { setStatus(status, error.message, true); }
        finally { button.disabled = false; }
    };
    app.querySelector('[data-card-review]').onclick = () => startReview(cards);
}

function renderSettings() {
    nav.hidden = true;
    const { language, level, theme } = settings();
    app.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Персонализация</p><h1>Настройки</h1></div><button class="button secondary" data-close>Готово</button></section>
      <form class="settings-form">
        <label>Язык чтения<select name="language"><option value="en">English</option><option value="zh">中文</option></select></label>
        <label>Уровень (CEFR / HSK)<select name="level"></select></label>
        <label>Тема<select name="theme"><option value="light">Светлая</option><option value="sepia">Сепия</option><option value="dark">Тёмная</option></select></label>
        <label>Ваш родной язык (для объяснений ИИ)<select name="native"><option value="ru">Русский</option><option value="uk">Українська</option><option value="kk">Қазақша</option><option value="en">English</option></select></label>
        <h2>OpenAI-совместимый API <span class="muted">(необязательно)</span></h2>
        <label>Провайдер<select name="preset"><option value="">Свой адрес</option>${Object.entries(API_PRESETS).map(([key, preset]) => `<option value="${key}">${esc(preset.label)}</option>`).join('')}</select></label>
        <label>API Base URL<input name="apiBase" type="url" autocomplete="url" placeholder="https://api.openai.com/v1"></label>
        <label>Model<input name="apiModel" autocomplete="off" placeholder="gpt-4o-mini"></label>
        <label>API Key<input name="apiKey" type="password" autocomplete="off" placeholder="Хранится только в этом браузере"></label>
        <p class="muted">Ключ сохраняется в localStorage этого браузера и уходит только на указанный адрес. Не вводите его на чужих устройствах. Читать, учить слова и повторять карточки можно без ключа и сети.</p>
        <div class="button-row"><button class="button secondary" type="button" data-test-api>Проверить подключение</button><button class="button" type="submit">Сохранить</button></div>
        <p data-settings-status class="muted" aria-live="polite"></p>
      </form>`;
    const form = app.querySelector('form');
    const fillLevels = (lang, value) => {
        const options = lang === 'zh' ? [1, 2, 3, 4, 5, 6].map((n) => [n, `HSK ${n}`]) : EN_LEVELS.map((l) => [l, l]);
        form.elements.level.replaceChildren(...options.map(([val, label]) => new Option(label, String(val))));
        form.elements.level.value = String(value);
    };
    form.elements.language.value = language;
    form.elements.theme.value = theme;
    form.elements.native.value = storage.getSetting('native', 'ru');
    fillLevels(language, level);
    form.elements.apiBase.value = storage.getSetting('apiBase', 'https://api.openai.com/v1');
    form.elements.apiModel.value = storage.getSetting('apiModel', 'gpt-4o-mini');
    form.elements.apiKey.value = storage.getSetting('apiKey', '');
    const matchPreset = () => {
        const base = form.elements.apiBase.value.trim().replace(/\/+$/, '');
        form.elements.preset.value = Object.entries(API_PRESETS).find(([, preset]) => preset.apiBase === base)?.[0] || '';
    };
    matchPreset();
    form.elements.apiBase.oninput = matchPreset;
    form.elements.preset.onchange = () => {
        const preset = API_PRESETS[form.elements.preset.value];
        if (!preset) return;
        form.elements.apiBase.value = preset.apiBase;
        form.elements.apiModel.value = preset.apiModel;
    };
    form.elements.language.onchange = () => {
        const next = form.elements.language.value;
        fillLevels(next, next === 'zh' ? Number(storage.getSetting('levelZh', 3)) || 3 : String(storage.getSetting('levelEn', 'B1')).toUpperCase());
    };
    app.querySelector('[data-close]').onclick = () => { settingsScreen = false; nav.hidden = false; render(); };
    form.onsubmit = (event) => {
        event.preventDefault();
        const status = app.querySelector('[data-settings-status]');
        try {
            const lang = form.elements.language.value;
            storage.setSetting('language', lang);
            storage.setSetting(lang === 'zh' ? 'levelZh' : 'levelEn', lang === 'zh' ? Number(form.elements.level.value) : form.elements.level.value);
            storage.setSetting('native', form.elements.native.value);
            for (const key of ['theme', 'apiBase', 'apiModel', 'apiKey']) storage.setSetting(key, form.elements[key].value.trim());
        } catch (error) { setStatus(status, error.message, true); return; }
        settingsScreen = false;
        nav.hidden = false;
        render();
    };
    app.querySelector('[data-test-api]').onclick = async (event) => {
        const status = app.querySelector('[data-settings-status]');
        const button = event.currentTarget;
        button.disabled = true;
        setStatus(status, 'Проверяем…');
        try {
            const response = await chatCompletion([{ role: 'user', content: 'Reply with OK.' }], { maxTokens: 16, settings: {
                apiBase: form.elements.apiBase.value.trim(),
                apiModel: form.elements.apiModel.value.trim(),
                apiKey: form.elements.apiKey.value.trim(),
            } });
            setStatus(status, `Подключение работает: ${response.slice(0, 80)}`);
        } catch (error) { setStatus(status, error.message, true); }
        finally { button.disabled = false; }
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

for (const dialog of document.querySelectorAll('dialog.bottom-sheet')) {
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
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
    document.documentElement.dataset.theme = settings().theme;
    await loadData(settings().language, new URL('../data/', import.meta.url).href);
    if (location.search) {
        const params = new URLSearchParams(location.search);
        if (params.has('share') || params.has('text') || params.has('url') || params.has('title')) {
            const cleanUrl = `${location.pathname}${location.hash}`;
            history.replaceState(null, '', cleanUrl);
            const shared = await processShareTarget(params, storage, settings().language);
            startupSharedBook = shared.book;
            startupShareNotice = shared.notice;
            startupSharedUrl = shared.sharedUrl || '';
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
