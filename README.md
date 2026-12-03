# Lingua Tavern

Offline-first mobile PWA for reading English and Chinese books, learning vocabulary, and practising without SillyTavern. The app is in the repository root (`index.html`) and the current working branch is `pwa`.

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
- **Слова и карточки (Words/Cards):** review saved words, see their book sentence, export a backup or Anki CSV, and import a JSON backup.
- **Практика (Practice):** listen to and repeat an offline sentence, write a short note, and optionally request AI feedback.
- Use the **Настройки (Settings)** button in the header to change language, level, theme, or optional OpenAI-compatible API settings.
- On browsers that support Web Share Target, install the PWA and share text to it from another app. Shared text opens in the reader; a shared URL prompts you to paste the article text because other sites commonly block cross-origin fetching.

Reading, local word levels, saved cards, speech synthesis (when supported), and the sentence bank do not require an AI key. Arbitrary sentence translation sends the selected sentence to MyMemory when online; the app stores the result locally. Dictionary definitions may use `dictionaryapi.dev` when online. The optional API key is stored in this browser's local storage; avoid entering it on shared devices.
