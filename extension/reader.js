// Margin reader: shows a PDF from the library and keeps the side panel informed
// of the page in view and the text selected, so "explain this" means something.

import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';
import { Docs, Files } from './src/store.js';
import { openPdf } from './src/documents.js';

// The viewer component reads the library from a global.
globalThis.pdfjsLib = pdfjsLib;
const { EventBus, PDFViewer, PDFLinkService, LinkTarget } = await import('./vendor/pdfjs/web/pdf_viewer.mjs');

const $ = (id) => document.getElementById(id);
const docId = new URLSearchParams(location.search).get('doc');
const self = await chrome.tabs.getCurrent();

function fail(text) {
  $('title').textContent = 'Margin reader';
  $('message').textContent = text;
  $('message').hidden = false;
}

const doc = docId ? await Docs.get(docId) : null;
const file = doc ? await Files.get(docId) : null;

if (!doc || !file) {
  fail('This document is no longer in your Margin library. Load it again from the side panel.');
} else {
  start().catch((err) => fail(`This PDF could not be opened (${err.message}).`));
}

async function start() {
  document.title = `${doc.title} · Margin`;
  $('title').textContent = doc.title;

  const container = $('container');
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK });
  const viewer = new PDFViewer({
    container,
    viewer: $('viewer'),
    eventBus,
    linkService,
    imageResourcesPath: 'vendor/pdfjs/web/images/',
  });
  linkService.setViewer(viewer);

  const pdf = await openPdf(new Uint8Array(await file.arrayBuffer()));
  viewer.setDocument(pdf);
  linkService.setDocument(pdf, null);

  let page = 1;
  let selection = '';
  const pages = pdf.numPages;
  const clamp = (n) => Math.min(pages, Math.max(1, Math.round(n) || 1));
  const hashPage = () => Number(/page=(\d+)/.exec(location.hash)?.[1]) || 0;

  $('count').textContent = `/ ${pages}`;
  $('page').max = String(pages);

  const report = () => {
    chrome.runtime.sendMessage({ type: 'reader-state', docId, page, pages, selection }).catch(() => {});
  };

  let saveTimer;
  const remember = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const latest = await Docs.get(docId);
      if (latest) await Docs.put({ ...latest, lastPage: page, openedAt: Date.now() });
    }, 800);
  };

  const goTo = (n, flash = false) => {
    viewer.currentPageNumber = clamp(n);
    if (!flash) return;
    const node = container.querySelector(`.page[data-page-number="${clamp(n)}"]`);
    node?.classList.add('flash');
    setTimeout(() => node?.classList.remove('flash'), 1200);
  };

  eventBus.on('pagesinit', () => {
    viewer.currentScaleValue = 'auto';
    const first = hashPage() || doc.lastPage;
    if (first) goTo(first);
    page = viewer.currentPageNumber;
    $('page').value = String(page);
    report();
  });
  eventBus.on('pagechanging', ({ pageNumber }) => {
    page = pageNumber;
    $('page').value = String(page);
    report();
    remember();
  });

  $('page').addEventListener('change', (e) => goTo(e.target.value));
  $('zoom-in').addEventListener('click', () => (viewer.currentScale = Math.min(5, viewer.currentScale * 1.15)));
  $('zoom-out').addEventListener('click', () => (viewer.currentScale = Math.max(0.25, viewer.currentScale / 1.15)));
  $('zoom-fit').addEventListener('click', () => (viewer.currentScaleValue = 'page-width'));
  window.addEventListener('hashchange', () => hashPage() && goTo(hashPage(), true));

  // --- selection: reported to the panel, with an "Ask about this" button beside it
  const askButton = $('ask-selection');
  let selectionTimer;
  document.addEventListener('selectionchange', () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      const sel = getSelection();
      const inside = sel.rangeCount && container.contains(sel.getRangeAt(0).commonAncestorContainer);
      const text = inside ? String(sel).replace(/\s+\n/g, '\n').trim().slice(0, 6000) : '';
      if (text !== selection) {
        selection = text;
        report();
      }
      if (!text) {
        askButton.hidden = true;
        return;
      }
      const rects = sel.getRangeAt(0).getClientRects();
      const last = rects[rects.length - 1];
      if (!last) return;
      askButton.hidden = false;
      askButton.style.left = `${Math.min(window.innerWidth - 150, Math.max(8, last.right - 60))}px`;
      askButton.style.top = `${Math.min(window.innerHeight - 44, last.bottom + 8)}px`;
    }, 180);
  });
  container.addEventListener('scroll', () => (askButton.hidden = true), { passive: true });

  const openPanel = () => {
    // Must be called directly from the click for Chrome to allow it.
    chrome.sidePanel.open({ windowId: self.windowId }).catch(() => {});
    setTimeout(() => chrome.runtime.sendMessage({ type: 'reader-ask', docId, text: selection }).catch(() => {}), 150);
  };
  askButton.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
  askButton.addEventListener('click', () => {
    openPanel();
    askButton.hidden = true;
  });
  $('ask-panel').addEventListener('click', openPanel);

  // --- requests from the side panel
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'reader-ping' && document.visibilityState === 'visible') report();
    else if (message?.type === 'reader-goto' && message.docId === docId) goTo(message.page, true);
  });
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && report());
}
