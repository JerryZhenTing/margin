// Markdown + LaTeX rendering for model replies.
//
// Model output is untrusted: it can be steered by text inside a document. So
// the pipeline is: lift math out -> Markdown to HTML -> sanitize -> put KaTeX's
// own (trusted) output back. Nothing the model writes reaches the DOM unsanitized.

import { marked } from '../vendor/marked/marked.esm.js';
import DOMPurify from '../vendor/dompurify/purify.es.mjs';
import katex from '../vendor/katex/katex.mjs';

marked.setOptions({ gfm: true, breaks: false });

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// $$...$$, \[...\], \(...\), and $...$ (not preceded/followed by a digit or space, so "$5 and $10" stays text).
const MATH = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<![\\$\w])\$(?![\s$])(?:\\.|[^$\\\n])+?(?<![\s\\])\$(?![\w$]))/g;
// Fenced and inline code must not be scanned for math.
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/g;

function renderMath(source) {
  let tex;
  let display;
  if (source.startsWith('$$')) [tex, display] = [source.slice(2, -2), true];
  else if (source.startsWith('\\[')) [tex, display] = [source.slice(2, -2), true];
  else if (source.startsWith('\\(')) [tex, display] = [source.slice(2, -2), false];
  else [tex, display] = [source.slice(1, -1), false];
  try {
    return katex.renderToString(tex.trim(), { displayMode: display, throwOnError: false, trust: false, strict: 'ignore' });
  } catch {
    return `<code>${escapeHtml(source)}</code>`;
  }
}

// [p. 4], [p. 4-6], [pp. 4, 7], [slide 12], [page 3]
const CITATION = /\[(p\.|pp\.|page|pages|slide|slides)\s*(\d+)((?:\s*[-–,&]\s*\d+)*)\]/gi;

/**
 * @param {string} text Markdown from the model
 * @param {{ citations?: boolean }} [options] turn page citations into buttons
 * @returns {string} sanitized HTML
 */
export function renderMarkdown(text, { citations = false } = {}) {
  const math = [];
  const stash = (segment) =>
    segment.replace(MATH, (match) => {
      math.push(match);
      return `\uE000M${math.length - 1}\uE001`;
    });
  // Leave code spans alone; stash math everywhere else.
  const prepared = text
    .split(CODE)
    .map((part, i) => (i % 2 ? part : stash(part)))
    .join('');

  let html = DOMPurify.sanitize(marked.parse(prepared), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'img', 'video', 'audio', 'svg', 'math'],
    FORBID_ATTR: ['style', 'class', 'id'],
  });

  if (citations) {
    html = html.replace(CITATION, (match, _word, first) => {
      return `<button type="button" class="cite" data-page="${first}">${escapeHtml(match.slice(1, -1))}</button>`;
    });
  }
  return html.replace(/\uE000M(\d+)\uE001/g, (_, i) => renderMath(math[Number(i)]));
}

/** Turns a reply into something a speech synthesizer can read cleanly. */
export function toSpeakable(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]/g, ' (equation) ')
    // Inline math: simple expressions can be read as they are; real LaTeX cannot.
    .replace(/\\\(([\s\S]+?)\\\)|(?<![\\$\w])\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<![\s\\])\$(?![\w$])/g, (_, a, b) =>
      /^[\w\s+\-=.,<>/*()]+$/.test(a ?? b) ? ` ${a ?? b} ` : ' (formula) ',
    )
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[(p\.|pp\.)\s*([^\]]+)\]/gi, (_, w, n) => `(page${/pp/i.test(w) ? 's' : ''} ${n})`)
    .replace(/\[(slide|slides|page|pages)\s*([^\]]+)\]/gi, '($1 $2)')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(?<![\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
