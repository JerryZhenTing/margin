// Getting reading material into Margin: PDFs, slide decks, Word files and web
// pages, from the current tab, a link, or a file. Everything is parsed locally
// in the browser and stored in IndexedDB.
//
// A document is { id, title, url, kind, unit, segments: [{ n, text }], ... }.
// For PDFs a segment is a page, for decks a slide, otherwise a ~3,500-character
// part of the text.

import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { unzip, readText } from './zip.js';
import { Docs, Files } from './store.js';

const vendor = (path) => chrome.runtime.getURL(`vendor/pdfjs/${path}`);
pdfjs.GlobalWorkerOptions.workerSrc = vendor('pdf.worker.min.mjs');

export function openPdf(data) {
  return pdfjs.getDocument({
    data,
    cMapUrl: vendor('cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: vendor('standard_fonts/'),
    wasmUrl: vendor('wasm/'),
    iccUrl: vendor('iccs/'),
  }).promise;
}

export const UNIT_LABEL = { page: 'p.', slide: 'slide', part: 'part' };

// ------------------------------------------------------------------ parsing

function tidy(text) {
  return text
    .replace(/\u00ad/g, '')
    .replace(/([A-Za-z])-\n([a-z])/g, '$1$2') // re-join words hyphenated across lines
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function parsePdf(buffer, fallbackTitle) {
  const pdf = await openPdf(new Uint8Array(buffer.slice(0)));
  const segments = [];
  let headline = '';
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        text += item.str + (item.hasEOL ? '\n' : '');
      }
      segments.push({ n, text: tidy(text) });
      if (n === 1) headline = largestText(content.items);
      page.cleanup();
    }
    const meta = await pdf.getMetadata().catch(() => null);
    const metaTitle = (meta?.info?.Title || '').trim();
    const usable = metaTitle.length > 3 && !/^(untitled|microsoft word|powerpoint|slide \d|.*\.(docx?|pptx?|tex|dvi|pdf))/i.test(metaTitle);
    return { kind: 'pdf', unit: 'page', segments, title: usable ? metaTitle : headline || fallbackTitle };
  } finally {
    pdf.loadingTask.destroy().catch(() => {});
  }
}

/** Best guess at a title: the largest text on the first page. */
function largestText(items) {
  let max = 0;
  for (const item of items) if (item.str?.trim().length > 2) max = Math.max(max, item.height || 0);
  if (!max) return '';
  const parts = [];
  for (const item of items) {
    if (item.str?.trim() && Math.abs((item.height || 0) - max) < 0.5) parts.push(item.str.trim());
    else if (parts.length && item.str?.trim()) break;
  }
  const title = parts.join(' ').replace(/\s+/g, ' ');
  return title.length >= 6 && title.length <= 200 ? title : '';
}

const xml = (text) => new DOMParser().parseFromString(text, 'application/xml');

function paragraphs(node) {
  const out = [];
  for (const p of node.getElementsByTagNameNS('*', 'p')) {
    let line = '';
    for (const el of p.getElementsByTagNameNS('*', '*')) {
      if (el.localName === 't') line += el.textContent;
      else if (el.localName === 'br' || el.localName === 'tab') line += ' ';
    }
    if (line.trim()) out.push(line.trim());
  }
  return out;
}

async function parsePptx(entries, fallbackTitle) {
  // Slide order comes from presentation.xml, not from the file names.
  const rels = xml((await readText(entries, 'ppt/_rels/presentation.xml.rels')) || '<x/>');
  const targets = new Map();
  for (const r of rels.getElementsByTagNameNS('*', 'Relationship')) {
    targets.set(r.getAttribute('Id'), r.getAttribute('Target'));
  }
  const presentation = xml((await readText(entries, 'ppt/presentation.xml')) || '<x/>');
  let paths = [...presentation.getElementsByTagNameNS('*', 'sldId')]
    .map((el) => targets.get(el.getAttribute('r:id') || el.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')))
    .filter(Boolean)
    .map((t) => `ppt/${t.replace(/^\/?(ppt\/)?/, '')}`);
  if (!paths.length) {
    paths = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  }

  const segments = [];
  for (const [index, path] of paths.entries()) {
    const slide = await readText(entries, path);
    if (slide == null) continue;
    let text = paragraphs(xml(slide)).join('\n');
    // Speaker notes often carry the actual explanation.
    const relPath = path.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels');
    const slideRels = await readText(entries, relPath);
    const notesTarget = slideRels && /Target="\.\.\/(notesSlides\/notesSlide\d+\.xml)"/.exec(slideRels)?.[1];
    if (notesTarget) {
      const notes = await readText(entries, `ppt/${notesTarget}`);
      const noteText = notes ? paragraphs(xml(notes)).filter((l) => !/^\d+$/.test(l)).join('\n') : '';
      if (noteText) text += `\n[Speaker notes]\n${noteText}`;
    }
    segments.push({ n: index + 1, text: tidy(text) });
  }
  const first = segments[0]?.text.split('\n')[0] || '';
  return { kind: 'pptx', unit: 'slide', segments, title: first.length > 3 && first.length < 160 ? first : fallbackTitle };
}

async function parseDocx(entries, fallbackTitle) {
  const body = await readText(entries, 'word/document.xml');
  if (body == null) throw new Error('This Word file has no readable text.');
  const text = paragraphs(xml(body)).join('\n\n');
  return { kind: 'docx', unit: 'part', segments: splitParts(text), title: fallbackTitle };
}

/** Splits long text into parts at paragraph boundaries. */
export function splitParts(text, size = 3500) {
  const segments = [];
  let current = '';
  for (const para of tidy(text).split(/\n{2,}/)) {
    if (current && current.length + para.length > size) {
      segments.push({ n: segments.length + 1, text: current });
      current = '';
    }
    current += (current ? '\n\n' : '') + para;
    while (current.length > size * 2) {
      segments.push({ n: segments.length + 1, text: current.slice(0, size) });
      current = current.slice(size);
    }
  }
  if (current.trim()) segments.push({ n: segments.length + 1, text: current });
  return segments;
}

const BLOCK_TAGS = new Set(
  'P DIV SECTION ARTICLE MAIN ASIDE HEADER FOOTER LI UL OL TR TABLE BLOCKQUOTE PRE BR FIGCAPTION FIGURE DT DD HR'.split(' '),
);

/** Flattens HTML to readable text, keeping headings and list structure. */
export function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,noscript,template,svg,nav').forEach((el) => el.remove());
  let out = '';
  (function walk(node) {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue.replace(/\s+/g, ' ');
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName;
        const heading = /^H[1-6]$/.test(tag);
        if (heading) out += '\n\n## ';
        else if (BLOCK_TAGS.has(tag)) out += '\n';
        if (tag === 'LI') out += '- ';
        walk(child);
        if (heading || tag === 'P') out += '\n\n';
        else if (BLOCK_TAGS.has(tag)) out += '\n';
      }
    }
  })(doc.body);
  return tidy(out.replace(/\n[ \t]+/g, '\n'));
}

function parseHtml(html, url, fallbackTitle) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const pdfUrl = doc.querySelector('meta[name="citation_pdf_url"]')?.content || '';
  let article = null;
  try {
    // Readability is loaded as a classic script by the host page.
    article = new globalThis.Readability(doc.cloneNode(true)).parse();
  } catch {
    /* fall through to the whole body */
  }
  const text = article?.content ? htmlToText(article.content) : htmlToText(doc.body?.innerHTML || '');
  return {
    kind: 'web',
    unit: 'part',
    segments: splitParts(text),
    title: (article?.title || doc.title || fallbackTitle).trim(),
    pdfUrl: pdfUrl ? new URL(pdfUrl, url).href : '',
  };
}

// ---------------------------------------------------------------- importing

const startsWith = (bytes, signature) => signature.every((b, i) => bytes[i] === b);

function nameFromUrl(url) {
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    return last.replace(/\.(pdf|pptx|docx|html?|txt|md)$/i, '') || u.hostname;
  } catch {
    return 'Document';
  }
}

/** Parses raw bytes of any supported format. */
async function parseBytes(buffer, { name = '', contentType = '', url = '' }) {
  const head = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));
  const fallbackTitle = name.replace(/\.[a-z0-9]+$/i, '') || nameFromUrl(url);

  if (startsWith(head, [0x25, 0x50, 0x44, 0x46])) return parsePdf(buffer, fallbackTitle); // %PDF
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) {
    const entries = unzip(buffer);
    if (entries.has('ppt/presentation.xml')) return parsePptx(entries, fallbackTitle);
    if (entries.has('word/document.xml')) return parseDocx(entries, fallbackTitle);
    throw new Error('This archive is not a PowerPoint or Word file.');
  }
  if (/\.(ppt|doc)$/i.test(name) || startsWith(head, [0xd0, 0xcf, 0x11, 0xe0])) {
    throw new Error('Old .ppt/.doc files are not supported. Save as .pptx, .docx or PDF and try again.');
  }
  const text = new TextDecoder().decode(buffer);
  if (/html/i.test(contentType) || /\.html?$/i.test(name) || /^\s*<(!doctype|html)/i.test(text.slice(0, 200))) {
    return parseHtml(text, url, fallbackTitle);
  }
  if (text.includes('\u0000')) throw new Error('This file type is not supported. Use PDF, PPTX, DOCX, HTML or text.');
  return { kind: 'text', unit: 'part', segments: splitParts(text), title: fallbackTitle };
}

async function store(parsed, { url = '', fileName = '', blob = null }) {
  const chars = parsed.segments.reduce((sum, s) => sum + s.text.length, 0);
  const doc = {
    id: crypto.randomUUID(),
    title: parsed.title || nameFromUrl(url) || fileName || 'Untitled',
    url,
    kind: parsed.kind,
    unit: parsed.unit,
    segments: parsed.segments,
    chars,
    addedAt: Date.now(),
    openedAt: Date.now(),
    hasFile: Boolean(blob),
    fileName: fileName || '',
    fileType: blob?.type || '',
  };
  await Docs.put(doc);
  if (blob) await Files.put(doc.id, blob);
  return doc;
}

/** Rewrites common "landing page" links to the file behind them. */
export function resolveUrl(input) {
  let url = input.trim();
  if (/^(\d{4}\.\d{4,5})(v\d+)?$/.test(url)) url = `https://arxiv.org/abs/${url}`; // bare arXiv ID
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  const u = new URL(url);
  if (/(^|\.)arxiv\.org$/.test(u.hostname) && u.pathname.startsWith('/abs/')) {
    return `https://arxiv.org/pdf/${u.pathname.slice(5)}`;
  }
  if (u.hostname === 'openreview.net' && u.pathname === '/forum' && u.searchParams.get('id')) {
    return `https://openreview.net/pdf?id=${encodeURIComponent(u.searchParams.get('id'))}`;
  }
  const drive = /^\/file\/d\/([^/]+)/.exec(u.pathname);
  if (u.hostname === 'drive.google.com' && drive) {
    return `https://drive.google.com/uc?export=download&id=${drive[1]}`;
  }
  if (/(^|\.)dropbox\.com$/.test(u.hostname) && u.searchParams.has('dl')) {
    u.searchParams.set('dl', '1');
    return u.href;
  }
  return u.href;
}

async function existing(url) {
  if (!url) return null;
  const found = (await Docs.list()).find((d) => d.url === url);
  if (found) {
    found.openedAt = Date.now();
    await Docs.put(found);
  }
  return found || null;
}

async function download(url) {
  let res;
  try {
    // Cookies are included so files behind a course-site or library login still load.
    res = await fetch(url, { credentials: 'include' });
  } catch (err) {
    throw new Error(`Could not download ${new URL(url).hostname} (${err.message}).`);
  }
  if (!res.ok) throw new Error(`Download failed: ${new URL(url).hostname} answered ${res.status}.`);
  const contentType = res.headers.get('content-type') || '';
  const disposition = res.headers.get('content-disposition') || '';
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
  return { buffer: await res.arrayBuffer(), contentType, name: name ? decodeURIComponent(name) : '' };
}

/** Imports from a link. Follows paper landing pages to their PDF. */
export async function importFromUrl(input, { onStatus = () => {} } = {}) {
  const original = input.trim();
  let url = resolveUrl(original);
  const cached = (await existing(url)) || (await existing(original));
  if (cached) return cached;

  onStatus('Downloading…');
  let file = await download(url);
  let parsed = await parseBytes(file.buffer, { name: file.name, contentType: file.contentType, url });
  if (parsed.kind === 'web' && parsed.pdfUrl && parsed.pdfUrl !== url) {
    // A paper's abstract page: the PDF it advertises is what the student wants.
    try {
      onStatus('Found the paper’s PDF, downloading…');
      const pdfFile = await download(parsed.pdfUrl);
      const pdfParsed = await parseBytes(pdfFile.buffer, { name: pdfFile.name, contentType: pdfFile.contentType, url: parsed.pdfUrl });
      if (pdfParsed.kind === 'pdf') {
        if (!pdfParsed.title || pdfParsed.title === nameFromUrl(parsed.pdfUrl)) pdfParsed.title = parsed.title;
        url = parsed.pdfUrl;
        file = pdfFile;
        parsed = pdfParsed;
      }
    } catch {
      /* keep the web page */
    }
  }
  if (!parsed.segments.length || !parsed.segments.some((s) => s.text)) {
    if (parsed.kind !== 'pdf') throw new Error('No readable text was found at that link.');
  }
  const keepFile = parsed.kind !== 'web' && parsed.kind !== 'text';
  return store(parsed, {
    url,
    fileName: file.name || `${nameFromUrl(url)}.${parsed.kind === 'web' ? 'html' : parsed.kind}`,
    blob: keepFile ? new Blob([file.buffer], { type: file.contentType || 'application/octet-stream' }) : null,
  });
}

/** Imports a file the user picked or dropped. */
export async function importFile(file, { onStatus = () => {} } = {}) {
  onStatus(`Reading ${file.name}…`);
  const buffer = await file.arrayBuffer();
  const parsed = await parseBytes(buffer, { name: file.name, contentType: file.type });
  // The same file dropped twice should reopen its conversation, not start a second copy.
  const chars = parsed.segments.reduce((sum, s) => sum + s.text.length, 0);
  const again = (await Docs.list()).find((d) => !d.url && d.fileName === file.name && d.chars === chars);
  if (again) {
    again.openedAt = Date.now();
    await Docs.put(again);
    return again;
  }
  const keepFile = parsed.kind === 'pdf' || parsed.kind === 'pptx' || parsed.kind === 'docx';
  return store(parsed, { fileName: file.name, blob: keepFile ? file : null });
}

/** Runs inside the page: pulls out the readable article and useful metadata. */
function extractInPage() {
  const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content || '';
  let article = null;
  try {
    // eslint-disable-next-line no-undef
    article = new Readability(document.cloneNode(true)).parse();
  } catch {
    /* fall back to the whole body */
  }
  return {
    contentType: document.contentType,
    title: article?.title || document.title,
    html: article?.content || document.body?.innerHTML || '',
    pdfUrl: meta('citation_pdf_url'),
  };
}

/** Imports whatever the given tab is showing: a PDF or a web page. */
export async function importFromTab(tab, { onStatus = () => {} } = {}) {
  const url = tab.url || '';
  if (!/^(https?|file):/i.test(url)) {
    throw new Error('This tab can’t be read. Open a web page or PDF, or add a file instead.');
  }
  const cached = await existing(url);
  if (cached) return cached;

  let page = null;
  if (!/\.pdf($|[?#])/i.test(url)) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['vendor/readability/Readability.js'] });
      const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractInPage });
      page = injection?.result || null;
    } catch {
      page = null; // PDF viewer, restricted page, or a tab that is still loading
    }
  }

  if (page && page.contentType !== 'application/pdf' && page.html) {
    onStatus('Reading the page…');
    const text = htmlToText(page.html);
    // A paper's landing page (abstract only) that advertises its PDF: read the paper itself.
    if (page.pdfUrl && text.length < 8000) {
      try {
        return await importFromUrl(new URL(page.pdfUrl, url).href, { onStatus });
      } catch {
        /* fall back to the page */
      }
    }
    if (text.length >= 200) {
      return store(
        { kind: 'web', unit: 'part', segments: splitParts(text), title: (page.title || tab.title || '').trim() },
        { url },
      );
    }
    // Almost no text: probably a document viewer rather than an article. Try the file itself.
  }
  // Chrome's PDF viewer (or a page we could not script): fetch the bytes directly.
  try {
    return await importFromUrl(url, { onStatus });
  } catch (err) {
    if (url.startsWith('file:')) {
      throw new Error('Chrome blocks extensions from reading local files. Drop the file onto Margin instead.');
    }
    throw err;
  }
}

/** Lists links to documents (PDF, slides, Word) on the tab's page. */
export async function findFilesInTab(tab) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const seen = new Set();
      const out = [];
      for (const a of document.querySelectorAll('a[href]')) {
        const href = a.href;
        if (!/^https?:/i.test(href) || seen.has(href)) continue;
        const label = (a.textContent || a.title || '').replace(/\s+/g, ' ').trim();
        const isFile = /\.(pdf|pptx|docx)($|[?#])/i.test(href) || /\/pdf\/|[?&]format=pdf|\/download\b/i.test(href);
        const saysFile = /\b(pdf|slides?|lecture notes?|handout|paper)\b/i.test(label) && label.length < 80;
        if (!isFile && !saysFile) continue;
        seen.add(href);
        out.push({ url: href, label: label.slice(0, 120) || href.split('/').pop(), certain: isFile });
        if (out.length >= 80) break;
      }
      return out;
    },
  });
  return injection?.result || [];
}

// ------------------------------------------------- page images (for vision)

const pdfCache = new Map(); // docId -> Promise<PDFDocumentProxy>

/** Renders one PDF page to a JPEG data URL so vision models can read figures and equations. */
export async function renderPageImage(doc, pageNumber, maxSide = 1500) {
  if (doc.kind !== 'pdf' || !doc.hasFile) return null;
  if (!pdfCache.has(doc.id)) {
    if (pdfCache.size >= 2) {
      const [oldest, proxy] = pdfCache.entries().next().value;
      pdfCache.delete(oldest);
      proxy.then((p) => p.loadingTask.destroy()).catch(() => {});
    }
    pdfCache.set(
      doc.id,
      Files.get(doc.id).then(async (blob) => openPdf(new Uint8Array(await blob.arrayBuffer()))),
    );
  }
  try {
    const pdf = await pdfCache.get(doc.id);
    if (pageNumber < 1 || pageNumber > pdf.numPages) return null;
    const page = await pdf.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: maxSide / Math.max(base.width, base.height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    return canvas.toDataURL('image/jpeg', 0.82);
  } catch {
    pdfCache.delete(doc.id);
    return null;
  }
}

// --------------------------------------------------------------- retrieval

const STOP = new Set(
  'the a an and or of to in on for with is are was were be been by as at it this that these those from which what how why when where who does do did can could would should not no into than then there their its our your i we you they he she them his her about over under between also such may might will just more most some any each other only very'.split(
    ' ',
  ),
);

const tokens = (text) => (text.toLowerCase().match(/[a-z0-9][a-z0-9'-]+/g) || []).filter((t) => !STOP.has(t));

const indexes = new WeakMap();

function indexOf(doc) {
  let index = indexes.get(doc);
  if (!index) {
    const df = new Map();
    const rows = doc.segments.map((s) => {
      const tf = new Map();
      const toks = tokens(s.text);
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
      return { tf, length: toks.length };
    });
    const average = rows.reduce((sum, r) => sum + r.length, 0) / Math.max(1, rows.length);
    index = { df, rows, average };
    indexes.set(doc, index);
  }
  return index;
}

/**
 * Picks the segments most relevant to a question (BM25), always including
 * the pages around where the reader currently is. Returned in document order.
 */
export function retrieve(doc, query, { around = null, budget = 24000 } = {}) {
  const { df, rows, average } = indexOf(doc);
  const N = rows.length;
  const queryTokens = [...new Set(tokens(query))];
  const scored = rows.map((row, i) => {
    let score = 0;
    for (const t of queryTokens) {
      const f = row.tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * row.length) / (average || 1)));
    }
    return { i, score };
  });

  const chosen = new Set();
  let used = 0;
  const take = (i) => {
    if (i < 0 || i >= N || chosen.has(i)) return;
    const size = doc.segments[i].text.length;
    if (chosen.size && used + size > budget) return;
    chosen.add(i);
    used += size;
  };
  if (around != null) {
    const at = doc.segments.findIndex((s) => s.n === around);
    if (at >= 0) [at, at - 1, at + 1].forEach(take);
  }
  for (const { i, score } of scored.sort((a, b) => b.score - a.score)) {
    if (score <= 0 || used >= budget) break;
    take(i);
  }
  if (!chosen.size) [0, 1, 2].forEach(take); // nothing matched: fall back to the opening
  return [...chosen].sort((a, b) => a - b).map((i) => doc.segments[i]);
}
