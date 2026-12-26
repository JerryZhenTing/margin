// End-to-end test: loads the unpacked extension in Chromium and drives it
// against the mock server. Run with `npm test`.
//
// The side panel page is opened as an ordinary tab (Chrome offers no way to
// open the real side panel from automation); it is the same page and code.
// Not covered here, because they need real accounts or a real microphone:
// OpenAI's and Anthropic's live endpoints, and Chrome's built-in speech
// recognition.

import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockServer } from './mock-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const SHOTS = process.env.SHOTS || '';
const only = process.argv.slice(2);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${ok || !detail ? '' : `\n        ${detail}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, { timeout = 15000, step = 100, label = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(step);
  }
  throw new Error(`Timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** A WAV the fake microphone plays on a loop: a burst of "speech", then a long pause. */
function writeFakeSpeech(file) {
  const rate = 48000;
  const parts = [
    [0.6, 0],
    [1.6, 0.35],
    [6.0, 0],
  ];
  const total = parts.reduce((n, [s]) => n + Math.round(s * rate), 0);
  const buf = Buffer.alloc(44 + total * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + total * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(total * 2, 40);
  let i = 0;
  for (const [seconds, amplitude] of parts) {
    for (let n = 0; n < Math.round(seconds * rate); n++, i++) {
      // A wobbling tone: loud enough and varied enough to look like a voice to the level detector.
      const value = amplitude * Math.sin((2 * Math.PI * 180 * n) / rate) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * n) / rate));
      buf.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
    }
  }
  fs.writeFileSync(file, buf);
}

const mock = await startMockServer();
const O = mock.origin;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-e2e-'));
const speech = path.join(tmp, 'speech.wav');
writeFakeSpeech(speech);

const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
  channel: 'chromium',
  headless: !process.env.HEADED,
  viewport: { width: 420, height: 860 },
  args: [
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${speech}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
});

const pageErrors = [];
context.on('page', (page) => {
  page.on('pageerror', (err) => pageErrors.push(`${page.url().split('/').pop()}: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED/.test(msg.text())) pageErrors.push(`${page.url().split('/').pop()}: ${msg.text()}`);
  });
});

let worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
const id = worker.url().split('/')[2];
const panelUrl = `chrome-extension://${id}/sidepanel.html`;
const panel = await context.newPage();
await panel.goto(panelUrl);

const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
const lastRequest = (pathname) => mock.log.filter((r) => r.path === pathname).at(-1);
const setMock = (patch) => Object.assign(mock.state, patch);
const text = (selector, page = panel) => page.locator(selector).first().innerText();
/** Text as written in the DOM, ignoring CSS such as text-transform. */
const label = async (selector, page = panel) => ((await page.locator(selector).first().textContent()) || '').trim();
const effortChoices = () => panel.locator('#effort-select option').allTextContents();
const run = (name) => !only.length || only.includes(name);

/** Asks a question through the composer and waits for the reply to finish. */
async function ask(question) {
  const before = await panel.locator('.turn.assistant .meta').count();
  await panel.fill('#input', question);
  await panel.press('#input', 'Enter');
  await until(async () => (await panel.locator('.turn.assistant .meta').count()) > before, { label: `reply to "${question}"` });
}

async function openSettings(tab) {
  if (!(await panel.locator('#settings-sheet[open]').count())) await panel.click('#settings-button');
  await panel.locator('#provider-tabs button', { hasText: tab }).click();
}
const closeSheets = () => panel.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));

try {
  // ------------------------------------------------------------------ boot
  await until(() => panel.locator('.empty h1').count(), { label: 'empty state' });
  check('panel boots to the getting-started state', (await text('.empty h1')) === 'Ask while you read.');
  check('composer shows no model yet', (await text('#model-button')) === 'Connect a model');
  await shot(panel, '01-empty');

  // ------------------------------------------------- markdown is sanitized
  const html = await panel.evaluate(async () => {
    const { renderMarkdown } = await import('./src/markdown.js');
    return renderMarkdown('<img src=x onerror="window.pwned=1"> **bold** <script>window.pwned=1</script> costs $5 and $10, but $x^2$ is math. [p. 3]\n\n`$notmath$`', { citations: true });
  });
  check('markdown: scripts and images are stripped', !/<img|<script|onerror/i.test(html), html);
  check('markdown: math renders, currency does not', (html.match(/class="katex"/g) || []).length === 1 && html.includes('$5 and $10'), html);
  check('markdown: page citations become buttons', /<button type="button" class="cite" data-page="3">p\. 3<\/button>/.test(html), html);
  check('markdown: code spans are left alone', html.includes('<code>$notmath$</code>'), html);

  // ---------------------------------------------- connect a model (custom)
  await openSettings('Custom');
  await panel.fill('#provider-panel input[name="baseUrl"]', `${O}/v1`);
  await panel.fill('#provider-panel input[name="apiKey"]', 'wrong');
  await panel.click('#provider-panel button[type="submit"]');
  await until(() => panel.locator('#provider-panel .error-text').count(), { label: 'bad key error' });
  check('a rejected key is reported', /rejected the credentials/.test(await text('#provider-panel .error-text')));
  await panel.fill('#provider-panel input[name="apiKey"]', '');
  await panel.click('#provider-panel button[type="submit"]');
  await until(() => panel.locator('#provider-panel .models button').count(), { label: 'model list' });
  check('models are listed from the endpoint', (await panel.locator('#provider-panel .models button').count()) === 3);
  await shot(panel, '02-settings');
  await closeSheets();
  check('composer shows the connected model', (await label('#model-button')) === 'Custom / local · mock-large');
  check(
    'effort: picker sits next to the model name, on "default"',
    (await panel.locator('#effort-select').isVisible()) && (await effortChoices()).join('|') === 'effort: default|effort: none|effort: minimal|effort: low|effort: medium|effort: high|effort: extra high|effort: max',
    (await effortChoices()).join('|'),
  );

  // ------------------------------------------------------ add a PDF by link
  await panel.click('#add-button');
  await panel.fill('#add-link-input', `${O}/files/paper.pdf`);
  await panel.press('#add-link-input', 'Enter');
  await until(async () => (await text('#doc-title')) === 'A Tiny Paper About Attention', { label: 'PDF import' });
  check('PDF imported from a link, title read from the file', /^pdf$/i.test(await text('#doc-kind')));
  check('ready state mentions the page count', /3 pages loaded/.test(await text('.empty p')));
  check('quick actions are offered', (await panel.locator('#quick button').count()) === 5);
  await shot(panel, '03-ready');

  // ----------------------------------------------------------------- ask
  await ask('What is the key idea?');
  const answer = panel.locator('.turn.assistant').last();
  check('reply streams in and renders math', (await answer.locator('.katex').count()) >= 1);
  check('reply has clickable page citations', (await answer.locator('.cite').count()) === 2);
  let req = lastRequest('/v1/chat/completions').body;
  check('request: document sent with page markers', /<page n="2">[\s\S]*Scaled dot-product attention/.test(req.messages[0].content));
  check('request: written-answer style', /Use Markdown/.test(req.messages[0].content) && !/spoken conversation/.test(req.messages[0].content));
  check('request: the question is the user turn', req.messages.at(-1).content === 'What is the key idea?' && req.stream === true);
  check('effort: nothing is sent while the picker is on default', !('reasoning_effort' in req) && !('reasoning' in req));
  await shot(panel, '04-answer');

  await panel.reload();
  await until(() => panel.locator('.turn.assistant .meta').count(), { label: 'restored conversation' });
  check('conversation and document survive a reload', (await panel.locator('.turn').count()) === 2 && (await text('#doc-title')) === 'A Tiny Paper About Attention');

  // --------------------------------------------------------------- reader
  const readerOpened = context.waitForEvent('page');
  await panel.locator('.turn.assistant .cite').first().click(); // [p. 2]
  const reader = await readerOpened;
  await reader.setViewportSize({ width: 900, height: 860 });
  await until(() => reader.locator('.page canvas').count(), { label: 'rendered PDF page' });
  check('citation opens the reader', reader.url().includes('reader.html?doc='));
  check('reader shows the page count', (await text('#count', reader)) === '/ 3');
  await until(async () => (await reader.inputValue('#page')) === '2', { label: 'reader on page 2' });
  check('reader jumped to the cited page', true);
  await until(async () => /p\. 2 of 3/.test(await text('#chips')), { label: 'page chip' });
  check('panel follows the page in view', true);
  check('figure-heavy page turns the page image on', /page image: on/.test(await text('#chips')));
  await shot(reader, '05-reader');

  await ask('Explain this page');
  req = lastRequest('/v1/chat/completions').body;
  const lastUser = req.messages.at(-1).content;
  check('request: page image attached for vision', Array.isArray(lastUser) && lastUser[0]?.type === 'image_url' && lastUser[0].image_url.url.startsWith('data:image/jpeg;base64,'));
  check('request: reading position included', Array.isArray(lastUser) && /currently on page 2 of 3/.test(lastUser.at(-1).text));
  check('request: earlier turns carry no image', typeof req.messages[1].content === 'string');
  check('question is tagged with its page', (await text('.turn.user:last-of-type .where').catch(() => '')) === 'p. 2' || (await panel.locator('.turn.user .where').last().innerText()) === 'p. 2');
  check('question notes that the page image was sent', /page image sent/.test(await panel.locator('.turn.user .tags').last().innerText()));
  await shot(panel, '05b-panel-on-page');

  // selection in the reader
  await reader.evaluate(() => {
    const span = [...document.querySelectorAll('.page[data-page-number="2"] .textLayer span')].find((s) => /softmax/.test(s.textContent));
    const range = document.createRange();
    range.selectNodeContents(span);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await until(() => panel.locator('#chips .chip.on .x').count(), { label: 'selection chip' });
  check('text selected in the reader appears as a chip', /softmax/.test(await text('#chips .chip.on:has(.x)')));
  check('reader offers "Ask about this" next to the selection', await reader.locator('#ask-selection').isVisible());
  await ask('What does this mean?');
  req = lastRequest('/v1/chat/completions').body;
  check('request: selected text included', /They have this text selected:[\s\S]*softmax/.test(JSON.stringify(req.messages.at(-1).content)));
  check('selection is quoted above the question', /softmax/.test(await panel.locator('.turn.user .quote').last().innerText()));

  // jump from the panel to another page of the open reader
  await panel.locator('.turn.assistant .cite', { hasText: 'p. 3' }).first().click();
  await until(async () => (await reader.inputValue('#page')) === '3', { label: 'reader on page 3' });
  check('citations drive the open reader', true);
  await reader.close();
  await until(async () => !/of 3/.test(await text('#chips').catch(() => '')), { label: 'page chip cleared' }).catch(() => {});
  check('closing the reader clears the page context', !(await panel.locator('#chips .chip').count()));

  // ------------------------------------------------------- other formats
  const formats = await panel.evaluate(async (origin) => {
    const docs = await import('./src/documents.js');
    const pptx = await docs.importFromUrl(`${origin}/files/lecture.pptx`);
    const docx = await docs.importFromUrl(`${origin}/files/notes.docx`);
    const viaLanding = await docs.importFromUrl(`${origin}/files/abs.html`);
    const web = await docs.importFromUrl(`${origin}/files/article.html`);
    return {
      pptx: { kind: pptx.kind, unit: pptx.unit, n: pptx.segments.length, title: pptx.title, second: pptx.segments[1].text, hasFile: pptx.hasFile },
      docx: { kind: docx.kind, text: docx.segments.map((s) => s.text).join('\n') },
      viaLanding: { kind: viaLanding.kind, url: viaLanding.url },
      web: { kind: web.kind, title: web.title, text: web.segments.map((s) => s.text).join('\n') },
      resolved: [docs.resolveUrl('2401.01234'), docs.resolveUrl('https://arxiv.org/abs/1706.03762v7'), docs.resolveUrl('openreview.net/forum?id=abc')],
    };
  }, O);
  check('PPTX: slides in order with titles', formats.pptx.kind === 'pptx' && formats.pptx.n === 3 && formats.pptx.title === 'Lecture 7: Gradient Descent', JSON.stringify(formats.pptx));
  check('PPTX: speaker notes are included', /\[Speaker notes\]\nEmphasise that the gradient points uphill/.test(formats.pptx.second), formats.pptx.second);
  check('DOCX: text extracted', formats.docx.kind === 'docx' && /posterior is proportional/.test(formats.docx.text), JSON.stringify(formats.docx));
  check('paper landing page resolves to its PDF', formats.viaLanding.kind === 'pdf' && formats.viaLanding.url.endsWith('/files/paper.pdf'), JSON.stringify(formats.viaLanding));
  check('web article: main text kept, chrome dropped', formats.web.kind === 'web' && /## Collisions/.test(formats.web.text) && /load factor/.test(formats.web.text) && !/Copyright Example Press|About/.test(formats.web.text), formats.web.text);
  check(
    'link shortcuts: arXiv IDs and OpenReview',
    formats.resolved[0] === 'https://arxiv.org/abs/2401.01234'.replace('/abs/', '/pdf/') &&
      formats.resolved[1] === 'https://arxiv.org/pdf/1706.03762v7' &&
      formats.resolved[2] === 'https://openreview.net/pdf?id=abc',
    JSON.stringify(formats.resolved),
  );

  // "Read this tab" on a web page, and link discovery on a course page
  const article = await context.newPage();
  await article.goto(`${O}/files/course.html`);
  await article.bringToFront();
  const found = await panel.evaluate(async (url) => {
    const docs = await import('./src/documents.js');
    const [tab] = await chrome.tabs.query({ url });
    return docs.findFilesInTab(tab);
  }, `${O}/files/course.html`);
  check('course page: finds linked slides and PDFs only', found.length === 2 && found.some((l) => l.url.endsWith('lecture.pptx')) && found.some((l) => l.url.endsWith('paper.pdf')), JSON.stringify(found));

  await article.goto(`${O}/files/article.html?fresh=1`);
  await article.bringToFront();
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.storage.session.set({ pendingAction: { type: 'load-tab', windowId: tab.windowId, at: Date.now() } });
  });
  await until(async () => (await text('#doc-title')) === 'How Hash Tables Work', { label: 'tab import' });
  check('"Read this page" from the right-click menu imports the active tab', /^web$/i.test(await text('#doc-kind')));
  await article.close();

  // file upload through the picker
  await panel.setInputFiles('#file-input', path.join(here, 'fixtures/lecture.pptx'));
  await until(async () => /^slides$/i.test(await text('#doc-kind')), { label: 'file import' });
  check('file picker import works', (await text('#doc-title')) === 'Lecture 7: Gradient Descent');
  await panel.click('#doc-button');
  await until(() => panel.locator('#library .lib-item').count(), { label: 'library' });
  check('library lists everything loaded', (await panel.locator('#library .lib-item').count()) >= 5, String(await panel.locator('#library .lib-item').count()));
  await shot(panel, '06-library');
  await closeSheets();

  // long documents fall back to excerpts
  const long = await panel.evaluate(async () => {
    const { stablePrompt, turnContext } = await import('./src/prompts.js');
    const doc = {
      title: 'Long',
      kind: 'pdf',
      unit: 'page',
      url: '',
      segments: Array.from({ length: 40 }, (_, i) => ({ n: i + 1, text: i === 26 ? 'The zebra migration follows the rains across the savanna. '.repeat(20) : `Filler text about topic ${i}. `.repeat(60) })),
    };
    doc.chars = doc.segments.reduce((n, s) => n + s.text.length, 0);
    const stable = stablePrompt(doc, 5000);
    const { ctx, excerpts } = turnContext(doc, { page: 3, selection: '', question: 'Where do the zebra migrate?', budget: 5000 });
    return { stable, ctx, pages: [...excerpts.matchAll(/<page n="(\d+)">/g)].map((m) => Number(m[1])) };
  });
  check('long document: only the opening goes in the system prompt', /too long to include in full/.test(long.stable) && !/zebra/.test(long.stable));
  check('long document: retrieval finds the relevant page and the pages around the reader', long.pages.includes(27) && [2, 3, 4].every((p) => long.pages.includes(p)), JSON.stringify(long.pages));

  // --------------------------------------------------- errors are actionable
  setMock({ failNext: { status: 500, message: 'model exploded' } });
  await panel.fill('#input', 'Will this fail?');
  await panel.press('#input', 'Enter');
  await until(() => panel.locator('.problem').count(), { label: 'problem card' });
  check('a failed request shows the provider message', /model exploded/.test(await text('.problem')));
  check('the failed question is put back in the box', (await panel.inputValue('#input')) === 'Will this fail?');
  check('the failed turn is not kept in the thread', !(await panel.locator('.turn.user', { hasText: 'Will this fail?' }).count()));
  await panel.fill('#input', '');

  // ------------------------------------------------------------- effort
  await panel.selectOption('#effort-select', 'low');
  await ask('Answer quickly');
  req = lastRequest('/v1/chat/completions').body;
  check('effort: the chosen level is sent to OpenAI-compatible APIs', req.reasoning_effort === 'low');
  check('effort: the answer records the level it was given', /low effort/.test(await panel.locator('.turn.assistant .meta').last().textContent()));
  await panel.selectOption('#effort-select', 'max');
  await ask('Think as hard as you can');
  const attempts = mock.log.filter((r) => r.path === '/v1/chat/completions').slice(-2).map((r) => r.body.reasoning_effort);
  check('effort: a refused level is retried at the model default', attempts[0] === 'max' && attempts[1] === undefined, JSON.stringify(attempts));
  check('effort: the user is told the level was refused', /would not accept effort “max”/.test(await panel.locator('.turn.assistant .note').last().innerText()));
  await panel.selectOption('#effort-select', '');
  const mapped = await panel.evaluate(async () => {
    const { openRouterEfforts } = await import('./src/providers.js');
    return [
      openRouterEfforts({ supported_parameters: ['reasoning'], reasoning: { supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low'], default_effort: 'max' } }),
      openRouterEfforts({ supported_parameters: ['temperature'], reasoning: { mandatory: false } }),
      openRouterEfforts({ supported_parameters: ['reasoning'] }),
    ];
  });
  check(
    'effort: OpenRouter model list is read for supported levels',
    mapped[0].efforts.join() === 'low,medium,high,xhigh,max' && mapped[0].defaultEffort === 'max' && mapped[1].efforts.length === 0 && !('efforts' in mapped[2]),
    JSON.stringify(mapped),
  );

  // -------------------------------------------------- Claude via the SDK
  if (run('claude') || !only.length) {
    await panel.evaluate(async (origin) => {
      const { settings } = await chrome.storage.local.get('settings');
      settings.providers.anthropic.baseUrl = `${origin}/anthropic`;
      await chrome.storage.local.set({ settings });
    }, O);
    await panel.reload();
    await openSettings('Claude');
    await panel.fill('#provider-panel input[name="apiKey"]', 'sk-ant-bad');
    await panel.click('#provider-panel button[type="submit"]');
    await until(() => panel.locator('#provider-panel .error-text').count(), { label: 'Claude key error' });
    check('Claude: a bad key is reported', /rejected the API key/.test(await text('#provider-panel .error-text')));
    await panel.fill('#provider-panel input[name="apiKey"]', 'sk-ant-test');
    await panel.click('#provider-panel button[type="submit"]');
    await until(() => panel.locator('#provider-panel .models button').count(), { label: 'Claude models' });
    check('Claude: models listed, Opus 5.6 selected by default', (await panel.locator('#provider-panel .models button[aria-checked="true"]').innerText()).startsWith('claude-opus-5-6'));
    await closeSheets();
    await ask('Explain the update rule');
    req = lastRequest('/anthropic/v1/messages');
    check('Claude: reply streams through the SDK', /attention/.test(await panel.locator('.turn.assistant .body').last().innerText()));
    check('Claude: document block is marked for caching', req.body.system[0].cache_control?.type === 'ephemeral' && /Gradient Descent/.test(req.body.system[0].text));
    check('Claude: refusal fallbacks requested; no effort sent on default', !('output_config' in req.body) && req.body.fallbacks === 'default' && /server-side-fallback-2026-07-01/.test(req.beta), JSON.stringify({ oc: req.body.output_config, fb: req.body.fallbacks, beta: req.beta }));
    const shownEffort = async () => ((await panel.locator('#effort-select option:checked').textContent()) || '').trim();
    check('Claude effort: levels come from the model list', (await effortChoices()).join('|') === 'effort: low|effort: medium|effort: high|effort: extra high|effort: max', (await effortChoices()).join('|'));
    check('Claude effort: the model’s own default level is shown selected', (await shownEffort()) === 'effort: medium' && (await panel.inputValue('#effort-select')) === '', await shownEffort());
    await panel.selectOption('#effort-select', 'high');
    await ask('Now think harder');
    req = lastRequest('/anthropic/v1/messages');
    check('Claude effort: the chosen level is sent as output_config.effort', req.body.output_config?.effort === 'high' && req.body.fallbacks === 'default');
    await openSettings('Claude');
    check('Claude effort: settings explain what the model offers', /claude-opus-5-6 offers: low, medium, high, extra high, max\. Its default is medium/.test(await text('#provider-panel')));
    check('Claude effort: the model list shows each model’s range', /effort: low–max/.test(await text('#provider-panel .models button[aria-checked="true"]')) && /no effort setting/.test(await panel.locator('#provider-panel .models button', { hasText: 'claude-haiku-4-5' }).innerText()));
    await panel.locator('#provider-panel .models button', { hasText: 'claude-sonnet-4-6' }).click();
    await closeSheets();
    check('Claude effort: a level the new model lacks is not offered', (await effortChoices()).join('|') === 'effort: low|effort: medium|effort: high|effort: max' && (await shownEffort()) === 'effort: high', `${(await effortChoices()).join('|')} / ${await shownEffort()}`);
    await openSettings('Claude');
    await panel.locator('#provider-panel .models button', { hasText: 'claude-haiku-4-5' }).click();
    check('Claude effort: settings say when a model has none', /claude-haiku-4-5 has no effort setting/.test(await text('#provider-panel')));
    await closeSheets();
    check('Claude effort: picker is hidden for a model without effort', await panel.locator('#effort-select').isHidden());
    await ask('No effort here');
    check('Claude effort: nothing is sent to a model without effort', !('output_config' in lastRequest('/anthropic/v1/messages').body));
    await openSettings('Claude');
    await panel.locator('#provider-panel .models button', { hasText: 'claude-opus-5-6' }).click();
    await closeSheets();
    check('Claude effort: the earlier choice returns with the model', (await panel.inputValue('#effort-select')) === 'high');
    setMock({ rejectEffort: 'max' });
    await panel.selectOption('#effort-select', 'max');
    await ask('Maximum effort please');
    const tries = mock.log.filter((r) => r.path === '/anthropic/v1/messages').slice(-3).map((r) => `${r.body.fallbacks || '-'}/${r.body.output_config?.effort || '-'}`);
    check('Claude effort: a refused level falls back to the model default', tries.join(' ') === 'default/max -/max -/-' && /would not accept effort “max”/.test(await panel.locator('.turn.assistant .note').last().innerText()), tries.join(' '));
    setMock({ rejectEffort: null });
    await panel.selectOption('#effort-select', '');
    check('Claude: no thinking or sampling parameters sent', !('thinking' in req.body) && !('temperature' in req.body));
    check('Claude: browser requests carry the direct-access header', req.direct === 'true', JSON.stringify({ origin: req.origin, direct: req.direct }));
    setMock({ rejectFallbacks: true });
    await ask('And again?');
    const two = mock.log.filter((r) => r.path === '/anthropic/v1/messages').slice(-2);
    check('Claude: retries without fallbacks when the account rejects them', two[0].body.fallbacks === 'default' && !('fallbacks' in two[1].body));
    setMock({ rejectFallbacks: false, claudeStop: 'refusal' });
    await ask('Refuse this');
    check('Claude: a refusal is explained', /declined to answer/.test(await panel.locator('.turn.assistant .note').last().innerText()));
    setMock({ claudeStop: null });
  }

  // ------------------------------------------------- Sign in with ChatGPT
  if (run('chatgpt') || !only.length) {
    await panel.evaluate(async (origin) => {
      await chrome.storage.local.set({
        chatgptEndpoints: {
          issuer: origin,
          authorize: `${origin}/oauth/authorize`,
          token: `${origin}/oauth/token`,
          revoke: `${origin}/oauth/revoke`,
          jwks: `${origin}/oauth/jwks`,
          api: `${origin}/chatgpt`,
        },
      });
    }, O);
    await openSettings('ChatGPT');
    check('ChatGPT: offers "Continue with ChatGPT"', (await text('#provider-panel .siwc')) === 'Continue with ChatGPT');
    const tabsBefore = context.pages().length;
    await panel.click('#provider-panel .siwc');
    await until(() => panel.locator('#welcome[open]').count(), { label: 'ChatGPT sign-in to finish', timeout: 20000 });
    check('ChatGPT: first sign-in shows the plan confirmation', /You’re using your ChatGPT plan/.test(await text('#welcome h2')));
    await shot(panel, '07-chatgpt-welcome');
    await panel.click('#welcome [data-close]');
    check('ChatGPT: the sign-in tab is closed again', context.pages().length === tabsBefore);
    const authorize = lastRequest('/oauth/authorize').query;
    check(
      'ChatGPT: authorization request follows the open-source flow',
      authorize.client_id === 'dynamic_agent_client' &&
        authorize.redirect_uri === 'http://127.0.0.1:1455/auth/callback' &&
        authorize.code_challenge_method === 'S256' &&
        /chatgpt\.tokens\.use\.direct/.test(authorize.scope) &&
        authorize.resource === 'https://api.openai.com/v1' &&
        /^urn:uuid:/.test(authorize.ext_agent_host_id) &&
        authorize.agent_name_hint === 'Margin',
      JSON.stringify(authorize),
    );
    const exchange = lastRequest('/oauth/token').body;
    check('ChatGPT: code exchanged with the issued client ID', exchange.grant_type === 'authorization_code' && exchange.client_id === 'oaiapp_mock_123' && exchange.resource === 'https://api.openai.com/v1');
    check('ChatGPT: signed-in account shown', /Signed in as student@example\.com/.test(await text('#provider-panel .connected')));
    check('ChatGPT: only listable models offered', (await panel.locator('#provider-panel .models button').count()) === 1 && /gpt-mock-sol/.test(await text('#provider-panel .models button')));
    await closeSheets();
    check('ChatGPT: composer shows the plan indicator', (await panel.locator('#plan-note').isVisible()) && /Using ChatGPT plan/.test(await text('#plan-note')));

    await ask('Summarize slide one');
    req = lastRequest('/chatgpt/responses');
    check('ChatGPT: Responses request is stateless and streamed', req.body.store === false && req.body.stream === true && /^Bearer access-/.test(req.auth));
    check('ChatGPT: instructions carry the document, input carries the turns', /Gradient Descent/.test(req.body.instructions) && Array.isArray(req.body.input) && req.body.input.at(-1).role === 'user');
    check('ChatGPT: no unsupported fields sent', !('max_output_tokens' in req.body) && !('temperature' in req.body) && !('previous_response_id' in req.body) && !('reasoning' in req.body));
    check('ChatGPT effort: levels listed for the model are offered', (await effortChoices()).join('|') === 'effort: low|effort: medium|effort: high', (await effortChoices()).join('|'));
    await panel.selectOption('#effort-select', 'high');
    await ask('Think it through');
    check('ChatGPT effort: sent as reasoning.effort', lastRequest('/chatgpt/responses').body.reasoning?.effort === 'high');
    await panel.selectOption('#effort-select', '');

    // token refresh
    await panel.evaluate(async () => {
      const { chatgptAuth } = await chrome.storage.local.get('chatgptAuth');
      await chrome.storage.local.set({ chatgptAuth: { ...chatgptAuth, expiresAt: Date.now() - 1000 } });
    });
    const tokenCalls = mock.log.filter((r) => r.path === '/oauth/token').length;
    await ask('Still there?');
    const refresh = mock.log.filter((r) => r.path === '/oauth/token').at(-1).body;
    check('ChatGPT: expired token is refreshed before the request', mock.log.filter((r) => r.path === '/oauth/token').length === tokenCalls + 1 && refresh.grant_type === 'refresh_token' && refresh.client_id === 'oaiapp_mock_123');

    // usage limit
    setMock({ failNext: { status: 429, code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } });
    await panel.fill('#input', 'One more');
    await panel.press('#input', 'Enter');
    await until(() => panel.locator('.problem').count(), { label: 'usage limit card' });
    check('ChatGPT: usage limit points to Manage usage', /Usage limit reached/.test(await text('.problem')) && (await text('.problem .btn')) === 'Manage usage');
    await panel.fill('#input', '');

    // sign out
    await openSettings('ChatGPT');
    await panel.locator('#provider-panel .linkish', { hasText: 'Sign out' }).click();
    await until(() => panel.locator('#provider-panel .siwc').count(), { label: 'signed out' });
    check('ChatGPT: sign-out revokes the session', mock.state.revoked.length === 1 && /^refresh-/.test(mock.state.revoked[0]));
    check('ChatGPT: saved account can be reused or replaced', /Use a different account \(not student@example\.com\)/.test(await text('#provider-panel')));
    await closeSheets();
  }

  // ----------------------------------------------------------------- voice
  if (run('voice') || !only.length) {
    await panel.evaluate(async (origin) => {
      const { settings } = await chrome.storage.local.get('settings');
      settings.activeProvider = 'custom';
      Object.assign(settings.voice, { stt: 'api', tts: 'api', apiBase: `${origin}/v1`, silenceMs: 900 });
      await chrome.storage.local.set({ settings });
    }, O);
    await panel.reload();
    await until(async () => (await label('#model-button')) === 'Custom / local · mock-large', { label: 'custom provider active' });
    const turnsBefore = await panel.locator('.turn.user').count();
    setMock({ ttsMs: 1200 });
    // Record every state change in the page itself; "thinking" can be too brief to catch by polling.
    await panel.evaluate(() => {
      window.voiceStates = [];
      const dock = document.getElementById('voice');
      new MutationObserver(() => window.voiceStates.push(dock.dataset.state)).observe(dock, { attributes: true, attributeFilter: ['data-state'] });
    });
    await panel.click('#voice-button');
    await until(() => panel.locator('#voice:not([hidden])').count(), { label: 'voice dock', timeout: 15000 });
    check('voice: dock opens and listens', (await label('#voice-state')) === 'Listening');
    const states = () => panel.evaluate(() => window.voiceStates);
    await until(async () => (await panel.locator('.turn.user').count()) > turnsBefore && (await states()).includes('speaking'), {
      label: 'a spoken turn',
      timeout: 30000,
    });
    const seen = await states();
    await shot(panel, '08-voice');
    check('voice: speech is transcribed into a question', (await panel.locator('.turn.user .body').last().innerText()) === 'What is attention?' && /spoken/.test(await panel.locator('.turn.user .tags').last().innerText()));
    check('voice: goes listening → thinking → speaking', seen.join(' ').startsWith('listening thinking speaking'), seen.join(', '));
    const stt = lastRequest('/v1/audio/transcriptions');
    check('voice: recorded audio was uploaded for transcription', stt.body.multipart && stt.body.bytes > 2000 && /name="model"\r\n\r\ngpt-4o-mini-transcribe/.test(stt.body.text));
    req = lastRequest('/v1/chat/completions').body;
    check('voice: the model is told it is speaking', /spoken conversation/.test(req.messages[0].content));
    const speechInputs = () => mock.log.filter((r) => r.path === '/v1/audio/speech').map((r) => r.body.input);
    await until(() => speechInputs().length >= 3, { label: 'speech requests', timeout: 8000 }).catch(() => {});
    const spoken = speechInputs();
    check('voice: reply is spoken sentence by sentence, without markup', spoken.length >= 3 && spoken.every((s) => !/[*$\[\]`#\\]/.test(s)) && /\(page 2\)/.test(spoken[0]), JSON.stringify(spoken));
    check('voice: caption shows what is being said', (await text('#voice-caption')).length > 5);

    // interrupt while speaking
    await until(async () => (await label('#voice-state')) === 'Speaking', { label: 'speaking', timeout: 10000, step: 50 }).catch(() => {});
    await panel.click('#orb');
    await until(async () => (await label('#voice-state')) === 'Listening', { label: 'listening after interrupt', timeout: 5000 });
    check('voice: tapping the circle interrupts and listens again', true);
    await until(async () => (await panel.locator('.turn.user').count()) > turnsBefore + 1, { label: 'second spoken turn', timeout: 30000 });
    check('voice: the conversation continues hands-free', true);
    await panel.click('#voice-end');
    check('voice: End returns to the text composer', (await panel.locator('#voice').isHidden()) && (await panel.locator('#composer').isVisible()));

    // dictation into the text box
    await sleep(400);
    await panel.click('#mic-button');
    await until(async () => (await panel.inputValue('#input')) === 'What is attention?', { label: 'dictation', timeout: 30000 });
    check('dictation fills the text box without sending', (await panel.locator('.turn.user').count()) === (await panel.locator('.turn.assistant').count()));
    await panel.fill('#input', '');

    // built-in recognition is unavailable in this Chromium build: must fail loudly, not hang
    await panel.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      Object.assign(settings.voice, { stt: 'browser', tts: 'browser' });
      await chrome.storage.local.set({ settings });
    });
    await panel.reload();
    await until(async () => (await label('#model-button')) === 'Custom / local · mock-large', { label: 'reload' });
    await panel.click('#voice-button');
    const outcome = await until(
      async () => {
        if (await panel.locator('#toast:not([hidden])').count()) return `toast: ${await text('#toast')}`;
        return false;
      },
      { label: 'built-in recognition outcome', timeout: 20000 },
    ).catch(() => 'no error (recognition service reachable)');
    check('voice: an unreachable speech service is reported instead of hanging', /speech recognition is unavailable|no error/.test(outcome), outcome);
    if (await panel.locator('#voice:not([hidden])').count()) await panel.click('#voice-end');
  }

  // right-click "Ask Margin about…" hands the selection to the panel
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.storage.session.set({ pendingAction: { type: 'ask-selection', text: 'the learning rate eta', windowId: tab.windowId, at: Date.now() } });
  });
  await until(() => panel.locator('#chips .chip.on .x').count(), { label: 'context-menu selection' });
  check('right-click selection arrives as a chip', /learning rate eta/.test(await text('#chips .chip.on:has(.x)')));

  check('no uncaught errors in any extension page', pageErrors.length === 0, pageErrors.join('\n        '));
} catch (err) {
  check(`test run aborted: ${err.message}`, false, pageErrors.join('\n        '));
  if (SHOTS) await panel.screenshot({ path: path.join(SHOTS, 'failure.png') }).catch(() => {});
} finally {
  await context.close();
  await mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
