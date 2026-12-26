// Margin side panel: the conversation, the reading list, settings and voice.

import { loadSettings, saveSettings, Docs, Files, Chats } from './src/store.js';
import { PROVIDERS, listModels, streamChat, ProviderError, isAbort, isConfigured, effortOptions, chosenEffort } from './src/providers.js';
import * as chatgpt from './src/chatgpt-auth.js';
import { signInWithOpenRouter } from './src/openrouter-auth.js';
import { importFromTab, importFromUrl, importFile, findFilesInTab, renderPageImage, UNIT_LABEL } from './src/documents.js';
import { stablePrompt, stylePrompt, turnContext, quickActions } from './src/prompts.js';
import { renderMarkdown } from './src/markdown.js';
import { VoiceSession, dictate, micPermission, voiceApi, browserSttAvailable, listBrowserVoices, readAloud } from './src/voice.js';

const $ = (id) => document.getElementById(id);
const READER_URL = chrome.runtime.getURL('reader.html');
const KIND_LABEL = { pdf: 'PDF', pptx: 'Slides', docx: 'Doc', web: 'Web', text: 'Text' };
const EFFORT_LABEL = { none: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' };
const effortName = (level) => EFFORT_LABEL[level] || level;

const state = {
  settings: null,
  doc: null,
  chat: { messages: [] },
  busy: false,
  controller: null,
  windowId: null,
  tab: null, // the active tab in this window
  reader: null, // { tabId, docId, page, pages, selection } reported by the Margin reader
  selection: '', // text pinned from the right-click menu or the reader's Ask button
  ignoredSelection: '',
  imageOverride: null, // null follows the setting; true/false after the user toggles the chip
  dismissed: new Set(),
  problem: null, // { message, action } shown as a card under the thread
  voice: null,
  dictation: null,
  stopReading: null,
  providerTab: 'chatgpt',
  panelError: '',
  panelBusy: '',
  modelFilter: '',
  draft: null, // { id, apiKey, baseUrl } typed into a provider form but not (yet) accepted
  lastAction: 0,
};

// ================================================================ utilities

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value; // only ever sanitized markdown
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child != null && child !== false) node.append(child);
  }
  return node;
}

let toastTimer;
function toast(message, ms = 4500) {
  const box = $('toast');
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), ms);
}

function setStatus(text) {
  $('status').hidden = !text;
  $('status').textContent = text || '';
}

async function withStatus(text, task) {
  setStatus(text);
  try {
    return await task(setStatus);
  } catch (err) {
    toast(err.message || String(err), 7000);
    return null;
  } finally {
    setStatus('');
  }
}

const persist = () => saveSettings(state.settings);
const stripHash = (url) => (url || '').split('#')[0];
const activeProvider = () => {
  const id = state.settings.activeProvider;
  return id && isConfigured(id, state.settings) ? id : '';
};
const providerCfg = (id) => state.settings.providers[id];
const currentPage = () => (state.doc && state.reader?.docId === state.doc.id ? state.reader.page : null);

function currentSelection() {
  if (state.selection) return state.selection;
  const fromReader = state.doc && state.reader?.docId === state.doc.id ? state.reader.selection : '';
  return fromReader && fromReader !== state.ignoredSelection ? fromReader : '';
}

function wantsImage() {
  const doc = state.doc;
  const page = currentPage();
  if (!doc || doc.kind !== 'pdf' || !doc.hasFile || !page) return false;
  if (state.imageOverride != null) return state.imageOverride;
  const mode = state.settings.tutor.pageImage;
  if (mode !== 'auto') return mode === 'always';
  // Slides and figure-heavy pages carry little text; that is when the picture matters.
  return (doc.segments.find((s) => s.n === page)?.text || '').length < 600;
}

// ================================================================= rendering

function renderHeader() {
  const doc = state.doc;
  $('doc-kind').textContent = doc ? KIND_LABEL[doc.kind] || 'Doc' : '';
  $('doc-kind').hidden = !doc;
  $('doc-title').textContent = doc ? doc.title : 'Nothing loaded';
}

function offerableTab() {
  const tab = state.tab;
  if (!tab?.url || !/^(https?|file):/i.test(tab.url)) return null;
  if (state.doc?.url && stripHash(state.doc.url) === stripHash(tab.url)) return null;
  if (state.dismissed.has(stripHash(tab.url))) return null;
  return tab;
}

function renderOffer() {
  const tab = offerableTab();
  $('offer').hidden = !tab;
  if (tab) $('offer-title').textContent = tab.title || tab.url;
}

function userTurn(msg) {
  const unit = UNIT_LABEL[state.doc?.unit] || 'p.';
  const tags = [msg.voice && 'spoken', msg.hasImage && 'page image sent'].filter(Boolean).join(' · ');
  return el(
    'div',
    { class: 'turn user' },
    msg.page && el('button', { class: 'where', type: 'button', dataset: { page: msg.page }, title: 'Go to this page', text: `${unit} ${msg.page}` }),
    msg.selection && el('div', { class: 'quote', text: msg.selection }),
    el('div', { class: 'body', text: msg.text }),
    tags && el('div', { class: 'tags', text: tags }),
  );
}

function assistantBody(msg) {
  if (!msg.text) return '<span class="dots"><i></i><i></i><i></i></span>';
  return renderMarkdown(msg.text, { citations: Boolean(state.doc) });
}

function assistantTurn(msg, index) {
  return el(
    'div',
    { class: 'turn assistant', dataset: { index } },
    el('div', { class: 'body', html: assistantBody(msg) }),
    msg.note && el('div', { class: 'note', text: msg.note }),
    !msg.pending &&
      el(
        'div',
        { class: 'meta' },
        el('button', { type: 'button', dataset: { act: 'copy' }, text: 'Copy' }),
        el('button', { type: 'button', dataset: { act: 'speak' }, text: 'Read aloud' }),
        msg.model && el('span', { text: msg.model }),
      ),
  );
}

function emptyState() {
  const connected = Boolean(activeProvider());
  const doc = state.doc;
  if (connected && doc) {
    const long = doc.chars > state.settings.tutor.contextBudget;
    return el(
      'div',
      { class: 'empty' },
      el('h1', { text: 'Ready when you are.' }),
      el('p', {
        text: `${doc.title}: ${doc.segments.length} ${doc.unit}${doc.segments.length === 1 ? '' : 's'} loaded${
          long ? '. It is long, so Margin sends the most relevant parts with each question' : ''
        }. Ask by typing, or press Talk and just speak.`,
      }),
      doc.kind === 'pdf' &&
        doc.hasFile &&
        !currentPage() &&
        el(
          'p',
          {},
          el('button', { class: 'btn small', type: 'button', dataset: { act: 'reader' }, text: 'Open in the Margin reader' }),
          el('span', { class: 'hint', text: '  so answers follow the page you’re on' }),
        ),
    );
  }
  const tab = offerableTab();
  return el(
    'div',
    { class: 'empty' },
    el('h1', { text: 'Ask while you read.' }),
    el('p', { text: 'Margin sits beside your paper or slides and answers out loud or in writing.' }),
    el(
      'ol',
      { class: 'steps' },
      el(
        'li',
        { class: connected ? 'done' : '' },
        el('b', { text: 'Connect a model' }),
        el('span', { text: 'Your ChatGPT plan, a Claude key, or any other model.' }),
        !connected && el('button', { class: 'btn small primary', type: 'button', dataset: { act: 'connect' }, text: 'Connect' }),
      ),
      el(
        'li',
        { class: doc ? 'done' : '' },
        el('b', { text: 'Load what you’re reading' }),
        el('span', { text: 'A PDF, a slide deck, an article. From this tab, a link or a file.' }),
        !doc &&
          el(
            'span',
            { class: 'button-row' },
            tab && el('button', { class: 'btn small primary', type: 'button', dataset: { act: 'read-tab' }, text: 'Read this tab' }),
            el('button', { class: 'btn small', type: 'button', dataset: { act: 'add' }, text: 'Add something else' }),
          ),
      ),
      el('li', {}, el('b', { text: 'Ask' }), el('span', { text: 'Type a question, or press Talk for a spoken back-and-forth. Select text in the document to ask about exactly that.' })),
    ),
  );
}

function nearBottom() {
  const t = $('thread');
  return t.scrollHeight - t.scrollTop - t.clientHeight < 90;
}

function scrollToEnd() {
  const t = $('thread');
  t.scrollTo({ top: t.scrollHeight, behavior: 'instant' });
}

function renderThread({ keepScroll = false } = {}) {
  const thread = $('thread');
  const stick = !keepScroll || nearBottom();
  const nodes = state.chat.messages.map((m, i) => (m.role === 'user' ? userTurn(m) : assistantTurn(m, i)));
  if (!nodes.length) nodes.push(emptyState());
  if (state.problem) {
    const { message, action } = state.problem;
    const label = { settings: 'Open settings', signin: 'Sign in again', 'manage-usage': 'Manage usage' }[action];
    nodes.push(
      el('div', { class: 'problem' }, el('div', { text: message }), label && el('button', { class: 'btn small', type: 'button', dataset: { act: `fix-${action}` }, text: label })),
    );
  }
  thread.replaceChildren(...nodes);
  if (stick) scrollToEnd();
}

let frame = 0;
function renderStreaming() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const index = state.chat.messages.length - 1;
    const msg = state.chat.messages[index];
    const body = $('thread').querySelector(`.turn.assistant[data-index="${index}"] .body`);
    if (!msg || !body) return;
    const stick = nearBottom();
    body.innerHTML = assistantBody(msg);
    if (stick) scrollToEnd();
  });
}

function renderComposer() {
  const doc = state.doc;
  const page = currentPage();
  const id = activeProvider();

  // Suggested prompts, only before the conversation gets going.
  const quick = $('quick');
  quick.replaceChildren(
    ...(state.chat.messages.length < 2 && !state.busy
      ? quickActions(doc, page).map((a) => el('button', { type: 'button', text: a.label, onclick: () => send(a.prompt) }))
      : []),
  );

  const chips = [];
  if (doc && page) {
    chips.push(el('span', { class: 'chip', title: 'Where you are in the reader' }, el('span', { text: `${UNIT_LABEL[doc.unit]} ${page} of ${state.reader.pages || doc.segments.length}` })));
    if (doc.kind === 'pdf' && doc.hasFile) {
      const on = wantsImage();
      chips.push(
        el('button', {
          class: `chip${on ? ' on' : ''}`,
          type: 'button',
          title: 'Send a picture of this page with your question, so the model can see figures and equations',
          text: on ? 'page image: on' : 'page image: off',
          onclick: () => {
            state.imageOverride = !on;
            renderComposer();
          },
        }),
      );
    }
  }
  const selection = currentSelection();
  if (selection) {
    chips.push(
      el(
        'span',
        { class: 'chip on', title: selection.slice(0, 600) },
        el('span', { text: `“${selection.replace(/\s+/g, ' ').slice(0, 48)}${selection.length > 48 ? '…' : ''}”` }),
        el('button', {
          class: 'x',
          type: 'button',
          'aria-label': 'Remove selection',
          text: '×',
          onclick: () => {
            state.ignoredSelection = selection;
            state.selection = '';
            renderComposer();
          },
        }),
      ),
    );
  }
  $('chips').replaceChildren(...chips);

  // The provider name is dropped by CSS when the panel is narrow; the model ID is what matters.
  const modelButton = $('model-button');
  if (id) {
    const model = providerCfg(id).model || 'choose a model';
    modelButton.replaceChildren(el('span', { class: 'provider', text: `${PROVIDERS[id].label} · ` }), el('span', { text: model }));
    modelButton.title = `${PROVIDERS[id].label} · ${model}. Click to change.`;
  } else {
    modelButton.textContent = 'Connect a model';
    modelButton.title = 'Choose a model';
  }
  const effortSelect = $('effort-select');
  effortSelect.hidden = !id || !fillEffortSelect(effortSelect, id, 'effort: ');
  $('plan-note').hidden = id !== 'chatgpt';
  $('composer').classList.toggle('busy', state.busy);
  $('send-button').title = state.busy ? 'Stop' : 'Send';
  $('send-button').disabled = !state.busy && !$('input').value.trim();
  $('input').placeholder = doc ? `Ask about “${doc.title.slice(0, 40)}${doc.title.length > 40 ? '…' : ''}”` : 'Ask anything, or load something to read';
}

/**
 * Fills a <select> with the effort levels the provider's selected model offers.
 * Returns false when that model has no effort setting.
 */
function fillEffortSelect(select, id, prefix = '') {
  const { levels, standard } = effortOptions(id, state.settings);
  if (!levels.length) return false;
  const chosen = chosenEffort(id, state.settings);
  // When the model's own default level is known, that level stands for "send nothing";
  // otherwise a separate "default" entry does.
  const knownDefault = levels.includes(standard) ? standard : '';
  const value = chosen === knownDefault ? '' : chosen;
  select.replaceChildren(
    ...(knownDefault ? [] : [el('option', { value: '', text: `${prefix}default` })]),
    ...levels.map((level) =>
      el('option', { value: level === knownDefault ? '' : level, text: `${prefix}${effortName(level)}${level === knownDefault && !prefix ? ' (model default)' : ''}` }),
    ),
  );
  select.value = value;
  select.classList.toggle('set', Boolean(value));
  return true;
}

async function setEffort(id, value) {
  providerCfg(id).effort = value;
  await persist();
  renderComposer();
  if ($('settings-sheet').open) renderProviders();
}

function renderAll() {
  renderHeader();
  renderOffer();
  renderThread();
  renderComposer();
}

function autosize() {
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(160, input.scrollHeight)}px`;
}

// ================================================================= documents

async function setDoc(doc) {
  if (state.busy) stop();
  state.doc = doc;
  state.reader = null;
  state.selection = '';
  state.imageOverride = null;
  state.problem = null;
  state.chat = await Chats.get(doc ? doc.id : 'general');
  await chrome.storage.local.set({ lastDocId: doc?.id || '' });
  renderAll();
  if (doc) chrome.runtime.sendMessage({ type: 'reader-ping' }).catch(() => {});
}

function openReader(doc, { page = null, tabId = null } = {}) {
  const url = `${READER_URL}?doc=${doc.id}${page ? `#page=${page}` : ''}`;
  if (tabId != null) return chrome.tabs.update(tabId, { url });
  return chrome.tabs.create({ url, windowId: state.windowId });
}

async function loadTab(tab = state.tab) {
  if (!tab) return;
  const doc = await withStatus('Reading this tab…', (status) => importFromTab(tab, { onStatus: status }));
  if (!doc) return;
  await setDoc(doc);
  if (doc.kind === 'pdf' && doc.hasFile && state.settings.tutor.openPdfInReader) await openReader(doc, { tabId: tab.id });
}

async function loadUrl(url) {
  const doc = await withStatus('Fetching the link…', (status) => importFromUrl(url, { onStatus: status }));
  if (!doc) return;
  await setDoc(doc);
  if (doc.kind === 'pdf' && doc.hasFile && state.settings.tutor.openPdfInReader) await openReader(doc);
}

async function loadFiles(files) {
  let last = null;
  for (const file of files) {
    const doc = await withStatus(`Reading ${file.name}…`, (status) => importFile(file, { onStatus: status }));
    if (doc) last = doc;
  }
  if (!last) return;
  await setDoc(last);
  if (last.kind === 'pdf' && state.settings.tutor.openPdfInReader) await openReader(last);
}

async function gotoPage(page) {
  const doc = state.doc;
  if (!doc || !page) return;
  if (state.reader?.docId === doc.id) {
    chrome.runtime.sendMessage({ type: 'reader-goto', docId: doc.id, page }).catch(() => {});
    chrome.tabs.update(state.reader.tabId, { active: true }).catch(() => {});
  } else if (doc.kind === 'pdf' && doc.hasFile) {
    await openReader(doc, { page });
  } else {
    toast(`That is ${UNIT_LABEL[doc.unit]} ${page} of this document.`);
  }
}

async function renderLibrary() {
  const docs = await Docs.list();
  const box = $('library');
  if (!docs.length) {
    box.replaceChildren(el('p', { class: 'none', text: 'Nothing here yet. Things you load are kept so you can come back to them, with their conversation.' }));
    return;
  }
  box.replaceChildren(
    ...docs.map((doc) =>
      el(
        'div',
        { class: `lib-item${doc.id === state.doc?.id ? ' current' : ''}` },
        el(
          'button',
          {
            class: 'lib-open',
            type: 'button',
            onclick: async () => {
              $('add-sheet').close();
              doc.openedAt = Date.now();
              await Docs.put(doc);
              await setDoc(doc);
            },
          },
          el('span', { class: 'lib-title', text: doc.title }),
          el('span', { class: 'lib-meta', text: `${KIND_LABEL[doc.kind] || 'Doc'} · ${doc.segments.length} ${doc.unit}${doc.segments.length === 1 ? '' : 's'} · ${new Date(doc.addedAt).toLocaleDateString()}` }),
        ),
        doc.kind === 'pdf' &&
          doc.hasFile &&
          el('button', {
            class: 'icon-btn',
            type: 'button',
            title: 'Open in the Margin reader',
            html: '<svg viewBox="0 0 20 20"><path d="M3 5.5c2.5-1 4.5-1 7 .5 2.5-1.5 4.5-1.5 7-.5v9.5c-2.5-1-4.5-1-7 .5-2.5-1.5-4.5-1.5-7-.5zM10 6v9.5"/></svg>',
            onclick: async () => {
              $('add-sheet').close();
              await setDoc(doc);
              await openReader(doc);
            },
          }),
        doc.hasFile &&
          el('button', {
            class: 'icon-btn',
            type: 'button',
            title: 'Save the file to your computer',
            html: '<svg viewBox="0 0 20 20"><path d="M10 3v10M5.5 9 10 13.5 14.5 9M4 17h12"/></svg>',
            onclick: () => saveFile(doc),
          }),
        el('button', {
          class: 'icon-btn',
          type: 'button',
          title: 'Remove from library',
          html: '<svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l.7 10h6.6L14 6"/></svg>',
          onclick: async () => {
            if (!confirm(`Remove “${doc.title}” and its conversation?`)) return;
            await Docs.remove(doc.id);
            if (state.doc?.id === doc.id) await setDoc(null);
            renderLibrary();
          },
        }),
      ),
    ),
  );
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function saveFile(doc) {
  const blob = await Files.get(doc.id);
  if (!blob) return toast('The original file is no longer stored.');
  const ext = { pdf: 'pdf', pptx: 'pptx', docx: 'docx' }[doc.kind] || 'bin';
  const name = doc.fileName && /\.[a-z0-9]+$/i.test(doc.fileName) ? doc.fileName : `${doc.title.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80)}.${ext}`;
  download(blob, name);
}

async function openAddSheet() {
  const tab = state.tab;
  $('add-tab').disabled = !tab || !/^(https?|file):/i.test(tab.url || '');
  $('add-scan').disabled = !tab || !/^https?:/i.test(tab.url || '');
  $('add-tab-title').textContent = tab?.title || '';
  $('scan-results').hidden = true;
  await renderLibrary();
  $('add-sheet').showModal();
}

async function scanTab() {
  const box = $('scan-results');
  box.hidden = false;
  box.replaceChildren(el('div', { class: 'none', text: 'Looking…' }));
  let links = [];
  try {
    links = await findFilesInTab(state.tab);
  } catch {
    links = [];
  }
  if (!links.length) {
    box.replaceChildren(el('div', { class: 'none', text: 'No PDF, slide or document links found on this page.' }));
    return;
  }
  box.replaceChildren(
    ...links.map((link) =>
      el(
        'button',
        {
          type: 'button',
          onclick: () => {
            $('add-sheet').close();
            loadUrl(link.url);
          },
        },
        link.label,
        el('small', { text: link.url }),
      ),
    ),
  );
}

// =================================================================== sending

function apiMessages(excerpts, image) {
  const recent = state.chat.messages.slice(-40);
  while (recent.length && recent[0].role !== 'user') recent.shift();
  return recent.map((m, i) => {
    if (m.role === 'assistant') return { role: 'assistant', text: m.text };
    const last = i === recent.length - 1;
    return {
      role: 'user',
      text: [m.ctx, last ? excerpts : '', m.text].filter(Boolean).join('\n\n'),
      images: last && image ? [image] : undefined,
    };
  });
}

/** Selected text on the page itself, for web documents open in the active tab. */
async function pageSelection() {
  const tab = state.tab;
  if (!tab || !state.doc?.url || stripHash(tab.url) !== stripHash(state.doc.url)) return '';
  try {
    const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => String(getSelection() || '') });
    return (injection?.result || '').trim();
  } catch {
    return '';
  }
}

function needProvider() {
  if (activeProvider()) return false;
  openSettings();
  toast('Connect a model to start.');
  return true;
}

async function send(text, { voice = false } = {}) {
  text = text.trim();
  if (!text || state.busy) return;
  if (needProvider()) return state.voice?.abandonReply();

  const id = activeProvider();
  const doc = state.doc;
  const budget = state.settings.tutor.contextBudget;
  const page = currentPage();
  state.busy = true;
  state.problem = null;
  state.stopReading?.();
  const controller = new AbortController();
  state.controller = controller;
  renderComposer();

  const selection = currentSelection() || (await pageSelection());
  const { ctx, excerpts } = turnContext(doc, { page, selection, question: text, budget });
  const image = wantsImage() ? await renderPageImage(doc, page) : null;

  const question = { role: 'user', text, ctx, page, selection: selection ? selection.slice(0, 280) : '', hasImage: Boolean(image), voice, at: Date.now() };
  const effort = chosenEffort(id, state.settings);
  const answer = { role: 'assistant', text: '', pending: true, model: `${PROVIDERS[id].label} · ${providerCfg(id).model || ''}${effort ? ` · ${effortName(effort)} effort` : ''}`, at: Date.now() };
  state.chat.messages.push(question);
  const messages = apiMessages(excerpts, image);
  state.chat.messages.push(answer);
  state.selection = '';
  if (selection) state.ignoredSelection = selection;
  renderThread();
  renderComposer();

  if (voice) state.voice?.beginReply();
  let failure = null;
  try {
    const stream = streamChat(id, state.settings, {
      stable: stablePrompt(doc, budget),
      style: stylePrompt({ voice, tutorStyle: state.settings.tutor.style, lang: state.settings.voice.lang }),
      messages,
      signal: controller.signal,
    });
    for (;;) {
      const { value, done } = await stream.next();
      if (done) {
        if (value?.note) answer.note = value.note;
        break;
      }
      answer.text += value;
      if (voice) state.voice?.feed(value);
      renderStreaming();
    }
  } catch (err) {
    if (isAbort(err) || controller.signal.aborted) {
      if (answer.text) answer.note = 'Stopped.';
    } else {
      failure = err;
    }
  }

  delete answer.pending;
  if (!answer.text) {
    // Nothing came back: take the turn out again so the history stays well-formed.
    state.chat.messages.splice(state.chat.messages.indexOf(question), 2);
    if (failure && !voice && !$('input').value) $('input').value = text;
  }
  if (failure) {
    state.problem = {
      message: failure.message || String(failure),
      action: failure instanceof ProviderError ? failure.action : undefined,
    };
    if (failure.action === 'signin') await syncChatgpt();
    if (voice) state.voice?.abandonReply();
  } else if (voice && !controller.signal.aborted) {
    state.voice?.endReply();
  }

  state.busy = false;
  state.controller = null;
  await Chats.put(doc ? doc.id : 'general', state.chat);
  renderThread({ keepScroll: true });
  renderComposer();
  autosize();
}

function stop() {
  state.controller?.abort();
}

// ==================================================================== voice

const VOICE_LABELS = { listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', muted: 'Muted · tap to resume', idle: '' };

/** Chrome will not show the microphone prompt inside a side panel, so ask in a tab. */
async function ensureMic() {
  if ((await micPermission()) === 'granted') return true;
  const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('mic.html'), windowId: state.windowId });
  return new Promise((resolve) => {
    const finish = (granted) => {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(granted);
    };
    const onMessage = (message) => message?.type === 'mic-permission' && finish(Boolean(message.granted));
    const onRemoved = async (tabId) => tabId === tab.id && finish((await micPermission()) === 'granted');
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

function voiceNeedsApi() {
  const v = state.settings.voice;
  const usesApi = v.stt === 'api' || v.tts === 'api' || !browserSttAvailable;
  if (!usesApi || voiceApi(state.settings).ready) return false;
  toast(
    browserSttAvailable
      ? 'API voice needs an OpenAI key or a voice endpoint. Add one in Settings, or switch voice to Chrome built-in.'
      : 'This browser has no built-in speech recognition. Add an OpenAI key or a voice endpoint under Settings → Voice.',
    7000,
  );
  openSettings();
  return true;
}

async function startVoice() {
  if (state.voice || needProvider() || voiceNeedsApi()) return;
  state.dictation?.cancel();
  if (!(await ensureMic())) return toast('Margin needs the microphone for voice chat. Allow it and try again.');

  const caption = $('voice-caption');
  const session = new VoiceSession(
    state.settings,
    {
      state: (s) => {
        $('voice').dataset.state = s;
        $('voice-state').textContent = VOICE_LABELS[s] ?? s;
        $('voice-mute').textContent = s === 'muted' ? 'Unmute' : 'Mute';
        if (s !== 'listening') $('orb').style.setProperty('--level', '0');
      },
      interim: (text) => {
        caption.textContent = text;
        caption.classList.add('me');
      },
      caption: (text) => {
        caption.textContent = text;
        caption.classList.remove('me');
      },
      level: (level) => {
        if (session.state === 'listening') $('orb').style.setProperty('--level', Math.min(1, level * 7).toFixed(2));
      },
      utterance: (text) => send(text, { voice: true }),
      interrupt: () => stop(),
      error: (message, code) => {
        toast(message, 8000);
        if (code !== 'tts') stopVoice();
      },
    },
    { hint: state.doc ? `Discussion of: ${state.doc.title}` : '' },
  );
  try {
    await session.start();
  } catch (err) {
    session.stop();
    return toast(err.name === 'NotAllowedError' ? 'Microphone access is blocked. Allow it for Margin in Chrome’s site settings.' : `Could not start the microphone: ${err.message}`);
  }
  state.voice = session;
  $('voice-barge').checked = state.settings.voice.bargeIn;
  $('composer').hidden = true;
  $('voice').hidden = false;
}

function stopVoice() {
  const session = state.voice;
  if (!session) return;
  state.voice = null;
  stop();
  session.stop();
  $('voice').hidden = true;
  $('composer').hidden = false;
  renderComposer();
}

function orbTapped() {
  const session = state.voice;
  if (!session) return;
  if (session.state === 'speaking' || session.state === 'thinking') session.interrupt();
  else session.setMuted(!session.muted);
}

async function toggleDictation() {
  if (state.dictation) return state.dictation.cancel();
  if (voiceNeedsApi()) return;
  if (!(await ensureMic())) return toast('Margin needs the microphone to dictate.');
  const input = $('input');
  const before = input.value ? `${input.value.trimEnd()} ` : '';
  const show = (text) => {
    input.value = before + text;
    autosize();
    renderComposer();
  };
  const session = dictate(state.settings, { onInterim: (text) => show(text === '…' ? '' : text), hint: state.doc?.title || '' });
  state.dictation = session;
  $('mic-button').classList.add('active');
  session.result
    .then(show, (err) => toast(`Dictation stopped: ${err.message}`))
    .finally(() => {
      state.dictation = null;
      $('mic-button').classList.remove('active');
      input.focus();
    });
}

// ================================================================= settings

async function syncChatgpt() {
  const status = await chatgpt.status();
  Object.assign(providerCfg('chatgpt'), {
    signedIn: status.signedIn,
    email: status.email,
    planEnabled: status.planEnabled,
    savedAccount: status.savedAccount,
  });
}

function pickDefaultModel(id, models) {
  const ids = models.map((m) => m.id);
  const firstMatch = (...patterns) => {
    for (const p of patterns) {
      const hit = ids.filter((m) => p.test(m)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
      if (hit) return hit;
    }
    return ids[0] || '';
  };
  if (id === 'anthropic') return ids.includes('claude-opus-5-6') ? 'claude-opus-5-6' : firstMatch(/^claude-opus/, /^claude-sonnet/);
  if (id === 'openai') return firstMatch(/^gpt-[\d.]+$/, /^gpt-[\d.]+-(?!.*(mini|nano))/, /^gpt-/);
  if (id === 'gemini') return firstMatch(/^gemini-[\d.]+-pro$/, /^gemini-[\d.]+-pro/, /^gemini-[\d.]+-flash$/, /^gemini/);
  return ids[0] || ''; // ChatGPT and OpenRouter list their recommended models first
}

/** Reloads a provider's model list. `keepModel` leaves a hand-typed model ID alone even if it is not listed. */
async function refreshModels(id, { keepModel = false } = {}) {
  const cfg = providerCfg(id);
  const models = await listModels(id, state.settings);
  cfg.models = models.slice(0, 800);
  cfg.effortsChecked = true;
  if (!cfg.model || (!keepModel && !models.some((m) => m.id === cfg.model))) cfg.model = pickDefaultModel(id, models);
  await persist();
}

async function connect(id, work, options) {
  state.panelError = '';
  state.panelBusy = 'Connecting…';
  renderProviders();
  const before = structuredClone(providerCfg(id));
  try {
    await work();
    await refreshModels(id, options);
    state.settings.activeProvider = id;
    state.draft = null;
    await persist();
  } catch (err) {
    // Keep whatever worked before; a mistyped key should not replace a good one.
    state.settings.providers[id] = before;
    state.panelError = err.message || String(err);
  }
  state.panelBusy = '';
  renderProviders();
  renderAll();
}

function modelList(id) {
  const cfg = providerCfg(id);
  const all = cfg.models || [];
  const filter = state.modelFilter.toLowerCase();
  const shown = all.filter((m) => !filter || m.id.toLowerCase().includes(filter) || (m.label || '').toLowerCase().includes(filter));
  const isActive = state.settings.activeProvider === id;
  return [
    all.length > 12 &&
      el('input', {
        type: 'text',
        placeholder: `Filter ${all.length} models`,
        value: state.modelFilter,
        spellcheck: 'false',
        style: 'margin-bottom:8px',
        oninput: (e) => {
          state.modelFilter = e.target.value;
          const list = $('provider-panel').querySelector('.models');
          list?.replaceWith(modelRows(id, all.filter((m) => m.id.toLowerCase().includes(state.modelFilter.toLowerCase()) || (m.label || '').toLowerCase().includes(state.modelFilter.toLowerCase()))));
        },
      }),
    all.length ? modelRows(id, shown) : el('p', { text: 'No models listed. Type a model name below.' }),
    el(
      'form',
      {
        class: 'inline-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const value = e.target.elements.model.value.trim();
          if (!value) return;
          cfg.model = value;
          state.settings.activeProvider = id;
          await persist();
          renderProviders();
          renderComposer();
        },
      },
      el('input', { name: 'model', type: 'text', placeholder: 'Or type a model ID', value: all.some((m) => m.id === cfg.model) ? '' : cfg.model || '', spellcheck: 'false' }),
      el('button', { class: 'btn', type: 'submit', text: 'Use' }),
    ),
    effortField(id),
    el(
      'div',
      { class: 'button-row' },
      !isActive && cfg.model && el('button', { class: 'btn small primary', type: 'button', text: `Use ${PROVIDERS[id].label}`, onclick: () => chooseModel(id, cfg.model) }),
      el('button', { class: 'btn small', type: 'button', text: 'Refresh models', onclick: () => connect(id, async () => {}, { keepModel: true }) }),
    ),
  ];
}

/** The effort picker for a provider's selected model, with what is known about its levels. */
function effortField(id) {
  const cfg = providerCfg(id);
  if (!cfg.model) return null;
  const { levels, known, standard } = effortOptions(id, state.settings);
  if (!levels.length) return el('p', { class: 'hint', text: `${cfg.model} has no effort setting.` });
  const select = el('select', { 'aria-label': 'Effort', onchange: (e) => setEffort(id, e.target.value) });
  fillEffortSelect(select, id);
  const hint = known
    ? `${cfg.model} offers: ${levels.map(effortName).join(', ')}.${standard ? ` Its default is ${effortName(standard)}.` : ''} Higher levels think longer, so they are slower and use more of your usage.`
    : 'How hard the model thinks before answering. This provider does not say which levels each model takes; if one is refused, Margin answers at the model’s default and tells you.';
  return el('div', {}, el('label', { class: 'field' }, el('span', { text: 'Effort' }), select), el('p', { class: 'hint', text: hint }));
}

/** "low–max": the span of effort levels a model offers, for the model list. */
function effortSpan(model) {
  if (!Array.isArray(model.efforts)) return '';
  if (!model.efforts.length) return 'no effort setting';
  return model.efforts.length === 1 ? `effort: ${effortName(model.efforts[0])}` : `effort: ${effortName(model.efforts[0])}–${effortName(model.efforts.at(-1))}`;
}

function modelRows(id, models) {
  const cfg = providerCfg(id);
  const active = state.settings.activeProvider === id;
  return el(
    'div',
    { class: 'models', role: 'radiogroup' },
    models.map((m) =>
      el(
        'button',
        { type: 'button', role: 'radio', 'aria-checked': String(active && cfg.model === m.id), onclick: () => chooseModel(id, m.id) },
        el('span', { text: m.id }),
        el('small', { text: [m.label !== m.id && m.label, effortSpan(m)].filter(Boolean).join(' · ') }),
      ),
    ),
  );
}

async function chooseModel(id, model) {
  providerCfg(id).model = model;
  state.settings.activeProvider = id;
  await persist();
  renderProviders();
  renderAll();
}

function chatgptPanel() {
  const cfg = providerCfg('chatgpt');
  if (!cfg.signedIn) {
    return [
      el('p', { text: 'Use your ChatGPT plan here: questions in Margin count against the usage included in your plan or credits. No API key needed.' }),
      el('button', {
        class: 'siwc',
        type: 'button',
        'data-oai-siwc-button': true,
        text: 'Continue with ChatGPT',
        onclick: () => chatgptSignIn(false),
      }),
      cfg.savedAccount && el('p', {}, el('button', { class: 'linkish', type: 'button', text: `Use a different account${cfg.email ? ` (not ${cfg.email})` : ''}`, onclick: () => chatgptSignIn(true) })),
      el('p', { class: 'hint', text: 'A ChatGPT sign-in covers chat only. Voice then uses Chrome’s built-in speech, which is free.' }),
    ];
  }
  return [
    el('p', { class: 'connected', text: `Signed in${cfg.email ? ` as ${cfg.email}` : ''}` }),
    !cfg.planEnabled &&
      el(
        'p',
        { class: 'error-text' },
        'This sign-in did not allow plan usage, so Margin cannot send questions with it. ',
        el('button', { class: 'linkish', type: 'button', text: 'Sign in again and allow it', onclick: () => chatgptSignIn(false) }),
      ),
    ...(cfg.planEnabled ? modelList('chatgpt') : []),
    el(
      'p',
      {},
      el('a', { href: chatgpt.USAGE_URL, target: '_blank', rel: 'noopener', text: 'Manage usage' }),
      ' · ',
      el('button', {
        class: 'linkish',
        type: 'button',
        text: 'Sign out',
        onclick: async () => {
          const { revoked } = await chatgpt.signOut();
          await syncChatgpt();
          if (state.settings.activeProvider === 'chatgpt') state.settings.activeProvider = '';
          await persist();
          if (!revoked) toast('Signed out here, but OpenAI did not confirm it. You can disconnect Margin in ChatGPT settings.', 8000);
          renderProviders();
          renderAll();
        },
      }),
    ),
  ];
}

async function chatgptSignIn(newAccount) {
  state.panelError = '';
  state.panelBusy = 'Finish signing in in the tab that just opened…';
  renderProviders();
  try {
    await chatgpt.signIn({ newAccount });
    await syncChatgpt();
    if (providerCfg('chatgpt').planEnabled) {
      await refreshModels('chatgpt');
      state.settings.activeProvider = 'chatgpt';
      if (!state.settings.seen.chatgptWelcome) {
        state.settings.seen.chatgptWelcome = true;
        $('welcome').showModal();
      }
    }
    await persist();
  } catch (err) {
    if (err.code !== 'cancelled') state.panelError = err.message || String(err);
    await syncChatgpt();
  }
  state.panelBusy = '';
  renderProviders();
  renderAll();
}

function keyPanel(id) {
  const meta = PROVIDERS[id];
  const cfg = providerCfg(id);
  const connected = Array.isArray(cfg.models) && (id === 'custom' ? Boolean(cfg.baseUrl) : Boolean(cfg.apiKey));
  // What was typed stays in the form after a failed attempt, without being saved.
  const shown = state.draft?.id === id ? state.draft : cfg;
  const save = (e) => {
    e.preventDefault();
    const form = e.target.elements;
    const typed = { id, apiKey: form.apiKey.value.trim(), baseUrl: form.baseUrl ? form.baseUrl.value.trim().replace(/\/+$/, '') : undefined };
    state.draft = typed;
    connect(id, async () => {
      if (id !== 'custom' && !typed.apiKey) throw new Error('Paste a key first.');
      const target = providerCfg(id);
      if (typed.baseUrl !== undefined) target.baseUrl = typed.baseUrl;
      target.apiKey = typed.apiKey;
    });
  };
  return [
    el('p', { text: meta.blurb }),
    id === 'openrouter' &&
      !cfg.apiKey &&
      el('button', {
        class: 'btn primary',
        type: 'button',
        style: 'width:100%;margin-bottom:10px',
        text: 'Sign in with OpenRouter',
        onclick: () =>
          connect(id, async () => {
            providerCfg(id).apiKey = await signInWithOpenRouter();
          }),
      }),
    el(
      'form',
      { onsubmit: save },
      id === 'custom' && el('label', { class: 'field' }, el('span', { text: 'Endpoint (OpenAI-compatible)' }), el('input', { name: 'baseUrl', type: 'text', value: shown.baseUrl || '', placeholder: 'http://localhost:11434/v1', spellcheck: 'false' })),
      el(
        'label',
        { class: 'field' },
        el('span', {}, id === 'custom' ? 'API key (if the endpoint needs one)' : 'API key', meta.keyUrl && el('a', { href: meta.keyUrl, target: '_blank', rel: 'noopener', text: 'Get a key' })),
        el('input', { name: 'apiKey', type: 'password', value: shown.apiKey || '', autocomplete: 'off', placeholder: id === 'custom' ? 'Optional' : 'Paste your key' }),
      ),
      el('div', { class: 'button-row' }, el('button', { class: 'btn primary', type: 'submit', text: connected ? 'Update' : 'Connect' })),
    ),
    ...(connected ? modelList(id) : []),
    id === 'custom' && el('p', { class: 'hint', text: 'For Ollama, start it with OLLAMA_ORIGINS="chrome-extension://*" if requests are refused.' }),
    connected &&
      el(
        'p',
        {},
        el('button', {
          class: 'linkish',
          type: 'button',
          text: id === 'custom' ? 'Forget this endpoint' : 'Remove this key',
          onclick: async () => {
            Object.assign(cfg, { apiKey: '', model: id === 'anthropic' ? 'claude-opus-5-6' : '' });
            delete cfg.models;
            if (state.settings.activeProvider === id) state.settings.activeProvider = '';
            await persist();
            renderProviders();
            renderAll();
          },
        }),
      ),
  ];
}

function renderProviders() {
  const tabs = $('provider-tabs');
  tabs.replaceChildren(
    ...Object.entries(PROVIDERS).map(([id, meta]) =>
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': String(state.providerTab === id),
          onclick: () => {
            state.providerTab = id;
            state.panelError = '';
            state.modelFilter = '';
            state.draft = null;
            renderProviders();
          },
        },
        isConfigured(id, state.settings) && el('span', { class: 'dot', title: 'Connected' }),
        meta.label,
      ),
    ),
  );
  const id = state.providerTab;
  $('provider-panel').replaceChildren(
    ...[
      state.panelBusy && el('p', { text: state.panelBusy }),
      state.panelError && el('p', { class: 'error-text', text: state.panelError }),
      ...(id === 'chatgpt' ? chatgptPanel() : keyPanel(id)),
    ].filter(Boolean),
  );
}

/** Two-way binding between a form control and a settings path such as "voice.rate". */
function bind(id, path, { number = false, after } = {}) {
  const input = $(id);
  const keys = path.split('.');
  const leaf = keys.pop();
  const target = () => keys.reduce((obj, key) => obj[key], state.settings);
  const read = () => (input.type === 'checkbox' ? input.checked : number ? Number(input.value) : input.value.trim());
  const show = () => {
    const value = target()[leaf];
    if (input.type === 'checkbox') input.checked = Boolean(value);
    else input.value = value ?? '';
    after?.(value);
  };
  input.addEventListener(input.tagName === 'SELECT' || input.type === 'checkbox' || input.type === 'range' ? 'input' : 'change', async () => {
    target()[leaf] = read();
    after?.(target()[leaf]);
    await persist();
    renderComposer();
  });
  return show;
}

const settingBindings = [];

async function fillBrowserVoices() {
  const select = $('set-browser-voice');
  const voices = await listBrowserVoices(state.settings.voice.lang);
  select.replaceChildren(
    el('option', { value: '', text: 'Best available' }),
    ...voices.map((v) => el('option', { value: v.name, text: `${v.name} (${v.lang})`, selected: v.name === state.settings.voice.browserVoice })),
  );
}

function syncVoiceFields() {
  const v = state.settings.voice;
  $('voice-api').hidden = v.stt !== 'api' && v.tts !== 'api';
  $('field-browser-voice').hidden = v.tts !== 'browser';
}

function setupSettings() {
  settingBindings.push(
    bind('set-stt', 'voice.stt', { after: syncVoiceFields }),
    bind('set-tts', 'voice.tts', { after: syncVoiceFields }),
    bind('set-lang', 'voice.lang', { after: () => fillBrowserVoices() }),
    bind('set-browser-voice', 'voice.browserVoice'),
    bind('set-rate', 'voice.rate', { number: true, after: (v) => ($('out-rate').textContent = `${Number(v).toFixed(2)}×`) }),
    bind('set-silence', 'voice.silenceMs', { number: true, after: (v) => ($('out-silence').textContent = `${(v / 1000).toFixed(1)} s`) }),
    bind('set-barge', 'voice.bargeIn'),
    bind('set-voice-base', 'voice.apiBase'),
    bind('set-voice-key', 'voice.apiKey'),
    bind('set-stt-model', 'voice.sttModel'),
    bind('set-tts-model', 'voice.ttsModel'),
    bind('set-tts-voice', 'voice.ttsVoice'),
    bind('set-style', 'tutor.style'),
    bind('set-image', 'tutor.pageImage', {
      after: () => {
        state.imageOverride = null;
      },
    }),
    bind('set-reader', 'tutor.openPdfInReader'),
  );
  if (!browserSttAvailable) $('set-stt').querySelector('[value="browser"]').textContent = 'Chrome built-in (not available in this browser)';
}

function openSettings(tab) {
  if (tab) state.providerTab = tab;
  else if (state.settings.activeProvider) state.providerTab = state.settings.activeProvider;
  state.panelError = '';
  state.modelFilter = '';
  renderProviders();
  settingBindings.forEach((show) => show());
  syncVoiceFields();
  if (!$('settings-sheet').open) $('settings-sheet').showModal();
}

function exportChat() {
  const { messages } = state.chat;
  if (!messages.length) return toast('Nothing to export yet.');
  const unit = UNIT_LABEL[state.doc?.unit] || 'p.';
  const lines = [`# Notes: ${state.doc?.title || 'Margin conversation'}`, state.doc?.url ? `Source: ${state.doc.url}` : '', ''];
  for (const m of messages) {
    if (m.role === 'user') lines.push(`## ${m.page ? `[${unit} ${m.page}] ` : ''}${m.text}`, m.selection ? `> ${m.selection}\n` : '');
    else lines.push(m.text, '');
  }
  const name = `${(state.doc?.title || 'margin-notes').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 60)} - notes.md`;
  download(new Blob([lines.filter((l) => l !== '').join('\n\n')], { type: 'text/markdown' }), name);
}

// ============================================================ browser events

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId: state.windowId });
  state.tab = tab || null;
  if (tab?.url?.startsWith(READER_URL)) {
    const id = new URL(tab.url).searchParams.get('doc');
    if (id && id !== state.doc?.id) {
      const doc = await Docs.get(id);
      if (doc) await setDoc(doc);
    }
    chrome.runtime.sendMessage({ type: 'reader-ping' }).catch(() => {});
  }
  renderOffer();
  if (!state.chat.messages.length) renderThread();
}

async function takePending() {
  const { pendingAction: action } = await chrome.storage.session.get('pendingAction');
  if (!action || action.at <= state.lastAction) return;
  if (action.windowId != null && action.windowId !== state.windowId) return;
  state.lastAction = action.at;
  await chrome.storage.session.remove('pendingAction');
  if (action.type === 'ask-selection') {
    state.selection = action.text.trim();
    state.ignoredSelection = '';
    renderComposer();
    $('input').focus();
  } else if (action.type === 'load-url') {
    await loadUrl(action.url);
  } else if (action.type === 'load-tab') {
    await refreshTab();
    await loadTab();
  } else if (action.type === 'toggle-voice') {
    if (state.voice) stopVoice();
    else await startVoice();
  }
}

function onRuntimeMessage(message, sender) {
  if (message?.type === 'reader-state' && sender.tab?.windowId === state.windowId) {
    if (message.docId !== state.doc?.id) return;
    const before = state.reader;
    state.reader = { tabId: sender.tab.id, docId: message.docId, page: message.page, pages: message.pages, selection: message.selection || '' };
    if (!before || before.page !== message.page) state.imageOverride = null;
    if (!before && !state.chat.messages.length) renderThread();
    renderComposer();
  } else if (message?.type === 'reader-ask' && sender.tab?.windowId === state.windowId) {
    state.selection = message.text || '';
    state.ignoredSelection = '';
    renderComposer();
    $('input').focus();
  }
}

function wireEvents() {
  const input = $('input');
  input.addEventListener('input', () => {
    autosize();
    renderComposer();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  const submit = () => {
    if (state.busy) return stop();
    const text = input.value;
    if (!text.trim()) return;
    state.dictation?.cancel();
    input.value = '';
    autosize();
    send(text);
  };
  $('send-button').addEventListener('click', submit);
  $('mic-button').addEventListener('click', toggleDictation);
  $('voice-button').addEventListener('click', startVoice);
  $('model-button').addEventListener('click', () => openSettings());
  $('effort-select').addEventListener('change', (e) => setEffort(activeProvider(), e.target.value));
  $('settings-button').addEventListener('click', () => openSettings());
  $('doc-button').addEventListener('click', openAddSheet);
  $('add-button').addEventListener('click', openAddSheet);

  $('offer-read').addEventListener('click', () => loadTab());
  $('offer-dismiss').addEventListener('click', () => {
    if (state.tab?.url) state.dismissed.add(stripHash(state.tab.url));
    renderOffer();
  });

  // Reading sheet
  $('add-tab').addEventListener('click', () => {
    $('add-sheet').close();
    loadTab();
  });
  $('add-scan').addEventListener('click', scanTab);
  $('add-link').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = $('add-link-input').value.trim();
    if (!value) return;
    $('add-link-input').value = '';
    $('add-sheet').close();
    loadUrl(value);
  });
  $('add-file').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    $('add-sheet').close();
    loadFiles(files);
  });

  // Sheets and modal
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) dialog.close();
    });
  }
  $('settings-sheet').addEventListener('close', () => renderAll());

  // Thread actions (delegated)
  $('thread').addEventListener('click', async (e) => {
    const cite = e.target.closest('.cite, .where[data-page]');
    if (cite) return gotoPage(Number(cite.dataset.page));
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const index = Number(e.target.closest('.turn')?.dataset.index);
    const msg = state.chat.messages[index];
    if (act === 'copy' && msg) {
      await navigator.clipboard.writeText(msg.text);
      toast('Copied.', 1500);
    } else if (act === 'speak' && msg) {
      const button = e.target;
      if (state.stopReading) return state.stopReading();
      button.textContent = 'Stop reading';
      const done = () => {
        state.stopReading = null;
        if (button.isConnected) button.textContent = 'Read aloud';
      };
      const cancel = readAloud(state.settings, msg.text, done);
      state.stopReading = () => {
        cancel();
        done();
      };
    } else if (act === 'connect' || act === 'fix-settings') openSettings();
    else if (act === 'fix-signin') openSettings('chatgpt');
    else if (act === 'fix-manage-usage') chrome.tabs.create({ url: chatgpt.USAGE_URL });
    else if (act === 'add') openAddSheet();
    else if (act === 'read-tab') loadTab();
    else if (act === 'reader' && state.doc) openReader(state.doc, state.tab && stripHash(state.tab.url) === stripHash(state.doc.url) ? { tabId: state.tab.id } : {});
  });

  // Voice dock
  $('orb').addEventListener('click', orbTapped);
  $('voice-mute').addEventListener('click', () => state.voice?.setMuted(!state.voice.muted));
  $('voice-end').addEventListener('click', stopVoice);
  $('voice-barge').addEventListener('change', async (e) => {
    state.settings.voice.bargeIn = e.target.checked;
    await persist();
    if (state.voice) {
      // The session reads its settings once, so restart it with the new one.
      stopVoice();
      startVoice();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (!state.voice || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') stopVoice();
    else if (e.key === ' ' && !e.target.closest('input, textarea, select')) {
      e.preventDefault();
      orbTapped();
    }
  });

  $('voice-test').addEventListener('click', () => readAloud(state.settings, 'This is how I will sound when we talk through your reading.'));
  $('export-chat').addEventListener('click', exportChat);
  $('clear-chat').addEventListener('click', async () => {
    if (!state.chat.messages.length || !confirm('Clear this conversation?')) return;
    state.chat = { messages: [] };
    state.problem = null;
    await Chats.remove(state.doc ? state.doc.id : 'general');
    $('settings-sheet').close();
    renderAll();
  });

  // Drag and drop files anywhere on the panel
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    $('drop').hidden = false;
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) $('drop').hidden = true;
  });
  document.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('drop').hidden = true;
    document.querySelectorAll('dialog[open]').forEach((d) => d.close());
    loadFiles([...e.dataTransfer.files]);
  });

  // Browser-level events
  chrome.tabs.onActivated.addListener((info) => info.windowId === state.windowId && refreshTab());
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (tab.windowId === state.windowId && tab.active && (change.url || change.title || change.status === 'complete')) refreshTab();
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (state.reader?.tabId === tabId) {
      state.reader = null;
      renderComposer();
    }
  });
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.pendingAction?.newValue) takePending();
  });
}

async function init() {
  state.settings = await loadSettings();
  state.windowId = (await chrome.windows.getCurrent()).id;
  await syncChatgpt();
  if (!activeProvider()) {
    state.settings.activeProvider = Object.keys(PROVIDERS).find((id) => isConfigured(id, state.settings) && providerCfg(id).model) || '';
  }
  setupSettings();
  wireEvents();

  const { lastDocId } = await chrome.storage.local.get('lastDocId');
  const doc = lastDocId ? await Docs.get(lastDocId) : null;
  state.doc = doc || null;
  state.chat = await Chats.get(doc ? doc.id : 'general');
  renderAll();
  await refreshTab();
  if (state.doc) chrome.runtime.sendMessage({ type: 'reader-ping' }).catch(() => {});
  await takePending();
  fillBrowserVoices();
  $('input').focus();

  // Model lists saved by an earlier version carry no effort levels; fetch them once, quietly.
  const id = activeProvider();
  const saved = id ? providerCfg(id).models || [] : [];
  if (['anthropic', 'openrouter', 'chatgpt'].includes(id) && saved.length && !providerCfg(id).effortsChecked) {
    refreshModels(id, { keepModel: true }).then(renderComposer, () => {});
  }
}

init().catch((err) => {
  console.error(err);
  toast(`Margin failed to start: ${err.message}`, 10_000);
});
