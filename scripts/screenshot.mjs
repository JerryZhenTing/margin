// Regenerates docs/screenshot.png: the reader and the side panel, side by side.
// The extension runs for real in Chromium; the model is the test mock server,
// and the document is the test fixture. Chrome cannot open an actual side
// panel under automation, so the two pages are captured separately and joined.
//
//   npm run screenshot

import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockServer } from '../test/mock-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(root, 'extension');
const HEIGHT = 760;

const mock = await startMockServer();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-shot-'));
const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
  channel: 'chromium',
  headless: true,
  viewport: { width: 400, height: HEIGHT },
  deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});

try {
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  const id = worker.url().split('/')[2];
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);

  // Connect the mock endpoint as a custom provider.
  await panel.click('#settings-button');
  await panel.locator('#provider-tabs button', { hasText: 'Custom' }).click();
  await panel.fill('#provider-panel input[name="baseUrl"]', `${mock.origin}/v1`);
  await panel.click('#provider-panel button[type="submit"]');
  await panel.waitForSelector('#provider-panel .models button');
  await panel.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));

  // Load the sample paper and open it in the reader.
  await panel.click('#add-button');
  await panel.fill('#add-link-input', `${mock.origin}/files/paper.pdf`);
  await panel.press('#add-link-input', 'Enter');
  await panel.waitForSelector('[data-act="reader"]');
  const opened = context.waitForEvent('page');
  await panel.click('[data-act="reader"]');
  const reader = await opened;
  await reader.setViewportSize({ width: 860, height: HEIGHT });
  await reader.waitForSelector('.page .textLayer span');
  await panel.waitForFunction(() => /of 3/.test(document.getElementById('chips').textContent));

  // One question and answer.
  await panel.fill('#input', 'What is the key idea of this paper?');
  await panel.press('#input', 'Enter');
  await panel.waitForSelector('.turn.assistant .meta');

  // Select a sentence in the reader so the panel shows it as context.
  await reader.evaluate(() => {
    const spans = [...document.querySelectorAll('.page[data-page-number="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 40);
    const range = document.createRange();
    range.setStart(spans[1].firstChild, 0);
    range.setEnd(spans[2].firstChild, spans[2].firstChild.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await panel.waitForSelector('#chips .chip.on .x');
  await reader.waitForSelector('#ask-selection:not([hidden])');

  const shots = [await reader.screenshot(), await panel.screenshot()].map((png) => `data:image/png;base64,${png.toString('base64')}`);

  // Join the two captures the way they sit in the browser: page left, panel right.
  const sheet = await context.newPage();
  await sheet.setViewportSize({ width: 1262, height: HEIGHT + 2 });
  await sheet.setContent(
    `<body style="margin:0;background:#d9d1c2"><div id="joined" style="display:flex;gap:2px;width:1262px;border-bottom:2px solid #d9d1c2">
       <img src="${shots[0]}" style="width:860px;height:${HEIGHT}px;display:block">
       <img src="${shots[1]}" style="width:400px;height:${HEIGHT}px;display:block">
     </div></body>`,
  );
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  await sheet.locator('#joined').screenshot({ path: path.join(root, 'docs/screenshot.png') });
  console.log('Wrote docs/screenshot.png');
} finally {
  await context.close();
  await mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
