import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { addText, importFile, parseEpub, parseText, processShareTarget, progressPercent, saveProgress, textFromHtml } from '../src/reader.js';

function storedZip(files, method = 0) {
    const encoder = new TextEncoder();
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
        const nameBytes = encoder.encode(name);
        const data = content instanceof Uint8Array ? content : encoder.encode(content);
        const compressed = method === 8 ? deflateRawSync(data) : data;
        const local = new Uint8Array(30 + nameBytes.length + compressed.length);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, 0x04034b50, true);
        localView.setUint16(4, 20, true);
        localView.setUint16(8, method, true);
        localView.setUint16(26, nameBytes.length, true);
        localView.setUint32(18, compressed.length, true);
        localView.setUint32(22, data.length, true);
        local.set(nameBytes, 30);
        local.set(compressed, 30 + nameBytes.length);
        locals.push(local);

        const central = new Uint8Array(46 + nameBytes.length);
        const centralView = new DataView(central.buffer);
        centralView.setUint32(0, 0x02014b50, true);
        centralView.setUint16(4, 20, true);
        centralView.setUint16(6, 20, true);
        centralView.setUint16(10, method, true);
        centralView.setUint32(24, data.length, true);
        centralView.setUint32(20, compressed.length, true);
        centralView.setUint16(28, nameBytes.length, true);
        centralView.setUint32(42, offset, true);
        central.set(nameBytes, 46);
        centrals.push(central);
        offset += local.length;
    }
    const centralSize = centrals.reduce((total, part) => total + part.length, 0);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(8, centrals.length, true);
    endView.setUint16(10, centrals.length, true);
    endView.setUint32(12, centralSize, true);
    endView.setUint32(16, offset, true);
    return new Blob([...locals, ...centrals, end]).arrayBuffer();
}

test('TXT and pasted text become clean chapter records', () => {
    const parsed = parseText('\uFEFFFirst paragraph.\r\n\r\n\r\nSecond paragraph.', 'story.txt');
    assert.equal(parsed.title, 'story');
    assert.equal(parsed.chapters.length, 2);
    assert.equal(parsed.chapters[1].content, 'Second paragraph.');
    assert.throws(() => parseText('   '), /нет текста/);
});

test('EPUB deflate-compressed chapters are decompressed', async () => {
    const bytes = await storedZip({
        'OPS/package.opf': '<package><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>',
        'OPS/chapter.xhtml': '<p>Compressed chapter text.</p>',
    }, 8);
    const book = await parseEpub(bytes);
    assert.equal(book.chapters[0].content, 'Compressed chapter text.');
});

test('HTML extraction removes markup and keeps paragraph boundaries', () => {
    assert.equal(textFromHtml('<p>Hello&nbsp;world &amp; you.</p><script>hidden()</script><p>Next</p>'), 'Hello world & you.\n\nNext');
});

test('EPUB import follows the package spine and extracts XHTML', async () => {
    const bytes = await storedZip({
        'OPS/book.opf': '<package><manifest><item id="c1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        'OPS/chapter.xhtml': '<html><body><h1>Chapter one</h1><p>Read a book.</p></body></html>',
    });
    const book = await parseEpub(bytes, 'sample.epub');
    assert.equal(book.title, 'sample');
    assert.equal(book.chapters.length, 1);
    assert.match(book.chapters[0].content, /Chapter one/);
    assert.match(book.chapters[0].content, /Read a book\./);
});

test('EPUB keeps safe chapter formatting, local images, and scoped book styles', async () => {
    const bytes = await storedZip({
        'OPS/book.opf': '<package><manifest><item id="cover" href="images/plate.png" media-type="image/png" properties="cover-image"/><item id="style" href="styles/book.css" media-type="text/css"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
        'OPS/styles/book.css': 'p.note { color: #345; text-align: center; background-image: url(https://tracker.test/pixel); } @import url("bad.css");',
        'OPS/chapter.xhtml': '<html><body><h2 class="chapter-title">A title</h2><p class="note">A <em>beautiful</em> sentence.</p><figure><img src="images/plate.png" alt="A plate"/><img src="images/icon.svg" alt="SVG art"/><figcaption>Plate one</figcaption></figure><script>alert(1)</script><img src="https://tracker.test/remote.png"/></body></html>',
        'OPS/images/plate.png': new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        'OPS/images/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><path d="M1 1" fill="url(https://tracker.test/x)"/><use href="https://tracker.test/x"/></svg>',
    });
    const book = await parseEpub(bytes, 'styled.epub');
    const chapter = book.chapters[0];
    assert.equal(book.cover, 'data:image/png;base64,iVBORw0KGgo=');
    assert.match(chapter.html, /<h2 class="chapter-title">A title<\/h2>/);
    assert.match(chapter.html, /<em>beautiful<\/em>/);
    assert.match(chapter.html, /data:image\/png;base64,iVBORw0KGgo=/);
    assert.doesNotMatch(chapter.html, /<script|tracker\.test|https:/i);
    const svgDataUrl = chapter.html.match(/src="(data:image\/svg\+xml;base64,[^"]+)"/)?.[1];
    assert.ok(svgDataUrl);
    const safeSvg = Buffer.from(svgDataUrl.split(',')[1], 'base64').toString();
    assert.doesNotMatch(safeSvg, /<script|tracker\.test|https:/i);
    assert.match(book.stylesheet, /\.reader-book-content p\.note\{color:#345;text-align:center\}/);
    assert.doesNotMatch(book.stylesheet, /url\(|@import|tracker\.test/i);
});

test('import and progress save round-trip through the storage interface', async () => {
    const data = new Map();
    const store = {
        async saveBook(book) { data.set(book.id, book); },
        async getBook(id) { return data.get(id); },
    };
    const book = await importFile({ name: 'notes.txt', type: 'text/plain', text: async () => 'A short text.' }, store);
    assert.equal(book.title, 'notes');
    const updated = await saveProgress(book, { chapter: 0, percent: 37, scrollTop: 140 }, store);
    assert.equal(progressPercent(updated), 37);
    assert.equal((await store.getBook(book.id)).progress.scrollTop, 140);
    assert.equal(progressPercent({ progress: { percent: 180 } }), 100);
    assert.equal((await addText('Pasted text.', 'Clipboard', store)).title, 'Clipboard');
});

test('share target saves shared text and asks for pasted content for link-only shares', async () => {
    const records = new Map();
    const store = {
        async saveBook(book) { records.set(book.id, book); },
    };
    const shared = await processShareTarget('?share=1&title=Shared%20article&text=Read%20this%20story&url=https%3A%2F%2Fexample.test%2Fstory', store);
    assert.equal(shared.book.title, 'Shared article');
    assert.equal(shared.book.chapters[0].content, 'Read this story');
    assert.equal(shared.book.sourceUrl, 'https://example.test/story');
    assert.equal(records.get(shared.book.id).sourceUrl, 'https://example.test/story');
    const linkOnly = await processShareTarget('?share=1&url=https%3A%2F%2Fexample.test%2Fstory', store);
    assert.equal(linkOnly.book, null);
    assert.match(linkOnly.notice, /вставьте/i);
});
