# Lingua Tavern

Offline-first mobile PWA for reading English and Chinese books, learning vocabulary, and practising without SillyTavern. The app is in the repository root (`index.html`).

## Run locally

From the repository directory:

```sh
python3 -m http.server 8000
```

Open <http://localhost:8000/> in a browser. This works on the computer running the server. To install it on a phone, deploy the static files to an HTTPS host such as GitHub Pages, Vercel, or Cloudflare Pages, open that HTTPS address on the phone, then choose **Install app** / **Add to Home Screen** in the browser menu. Service Workers and PWA installation require HTTPS or `localhost`.

The project has no build step or runtime package installation. To run its tests:

```sh
node --test
```

## Use the app

- **Читать (Read):** paste text, upload a TXT/EPUB, or open a saved book. EPUB keeps chapter typography, headings, lists, emphasis, tables, safe inline styles, and embedded images for offline reading. Reading position and books are stored on the device. Tap a word for its definition, translate its full sentence, or use **В карточки** to save it with its sentence and book title. Exact matches in the bundled exercise bank translate offline; other sentences use MyMemory on the first request and are cached locally for later offline access.
- The reader shows a cached CEFR profile for English chapters. **Просто читать** hides analysis/highlighting; use the speech controls to play, pause/resume, or stop at 0.85×, 1.0×, or 1.15×. Each paragraph also has **Слушать отсюда** to start there. Speech uses the device browser's installed voices when supported. Paragraph simplification and summaries are explicit AI actions.
- **Reader tools:** **☰** opens the table of contents (real chapter titles from EPUB) and your bookmarks; **Aa** changes font, size, line spacing, theme, word highlighting (above your level / by CEFR colours / saved only / off) and, for Chinese, pinyin over words; **📝** lists the words of the current chapter that are above your level, most frequent first, with one-tap *add to cards* / *I know it*. Words marked **Знаю** stop being highlighted everywhere.
- **Listening:** **▶** reads from the paragraph you are looking at, highlights and scrolls to the current paragraph, and continues into the next chapter. Each paragraph also has **Перевести** (free MyMemory translation) next to the optional AI actions.
- **Articles:** paste a link (or share one to the installed app) and press **Загрузить** — the text is extracted by r.jina.ai (the link is sent to that service), saved on the device and opened in the reader. Pasting Chinese text while English is selected switches the book to Chinese automatically.
- **Phrases:** select two or more words with your finger — an **Открыть** bar appears to translate the phrase or save it as a card. Tapping a single word opens the bottom sheet (definition, **Перевод**, **Предложение**, **В карточки**, speech, optional AI).
- **Слова и карточки (Words/Cards):** search saved words, review them (Снова / Трудно / Хорошо / Легко) with the book sentence as a cloze hint, mark words as learned, export a backup or Anki CSV (UTF-8, `;`-separated: word, translation, pronunciation, book sentence, source) and import a JSON backup (never overwrites newer progress).
- **Практика (Practice):** listen to and repeat an offline sentence, write a short note about what you read and optionally request AI feedback (corrections are shown as a diff). Streak and activity counters are kept on the device.
- Use the **Настройки (Settings)** button in the header to change language, level, theme, or optional OpenAI-compatible API settings (presets for OpenAI, OpenRouter, Groq, DeepSeek and Gemini; **Проверить подключение** tests the key).
- Long plain-text books are split into ~12 000-character parts so a chapter opens instantly on a phone.
- On browsers that support Web Share Target, install the PWA and share text to it from another app. Shared text opens in the reader; a shared URL prompts you to paste the article text because other sites commonly block cross-origin fetching.

Reading, local word levels, saved cards, speech synthesis (when supported), and the sentence bank do not require an AI key. Arbitrary sentence translation sends the selected sentence to MyMemory when online; the app stores the result locally. Dictionary definitions may use `dictionaryapi.dev` when online. The optional API key is stored in this browser's local storage; avoid entering it on shared devices.

## Deploy (GitHub Pages)

`.github/workflows/pages.yml` publishes the repository root to GitHub Pages on every push to `main`: enable **Settings → Pages → Source: GitHub Actions** once, then open the published HTTPS address on your phone and choose **Add to Home Screen**. When you change any cached file, bump `CACHE` in `sw.js` so installed copies pick up the update.

Icons live in `icons/` (192/512 PNG, a maskable icon and the iOS touch icon) and are generated from `icon.svg` / `icons/maskable.svg`.
