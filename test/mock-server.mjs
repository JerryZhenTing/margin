// A local stand-in for everything Margin talks to, so the end-to-end test needs
// no accounts and no network:
//   /v1/*        an OpenAI-compatible API (models, chat completions, audio)
//   /oauth/*     a Sign in with ChatGPT authorization server (PKCE + signed ID token)
//   /chatgpt/*   the Responses API as used with a ChatGPT sign-in
//   /files/*     reading material fixtures
// Every request body is recorded and can be read back from /_log.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');

export const REPLY =
  'The key idea is **attention** [p. 2]. In symbols, $a_i = \\frac{e^{s_i}}{\\sum_j e^{s_j}}$.\n\n' +
  '- It weighs every token against every other.\n- See also [p. 3].\n\nDoes that make sense?';

const TYPES = {
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain; charset=utf-8',
};

/** One second of near-silence as a WAV file, for the text-to-speech endpoint. */
function silentWav(ms = 300) {
  const rate = 8000;
  const samples = Math.round((rate * ms) / 1000);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

export async function startMockServer({ port = 0 } = {}) {
  const log = [];
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'mock-key', alg: 'RS256', use: 'sig' };
  const codes = new Map(); // code -> { nonce, challenge, clientId }
  const state = { refreshCount: 0, revoked: [], failNext: null, tokenTtl: 3600, ttsMs: 300, rejectFallbacks: false };
  let origin = '';

  const b64url = (data) => Buffer.from(data).toString('base64url');
  const signJwt = (claims) => {
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'mock-key' }));
    const body = b64url(JSON.stringify(claims));
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
  const sse = (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    return (data, event) => res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  };
  const pieces = (text) => text.match(/[\s\S]{1,9}/g) || [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const raw = await readBody(req);
    const type = req.headers['content-type'] || '';
    let body = null;
    if (type.includes('json')) body = JSON.parse(raw.toString() || '{}');
    else if (type.includes('urlencoded')) body = Object.fromEntries(new URLSearchParams(raw.toString()));
    else if (type.includes('multipart')) body = { multipart: true, bytes: raw.length, text: `${raw.toString('latin1', 0, 600)} … ${raw.toString('latin1', Math.max(0, raw.length - 900))}` };
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization || '', beta: req.headers['anthropic-beta'] || '', origin: req.headers.origin || '', direct: req.headers['anthropic-dangerous-direct-browser-access'] || '', body });

    try {
      // ---------------------------------------------------------- test control
      if (url.pathname === '/_log') return json(res, 200, log);
      if (url.pathname === '/_state') {
        if (req.method === 'POST') Object.assign(state, body);
        return json(res, 200, state);
      }

      // ---------------------------------------------- OpenAI-compatible API
      if (url.pathname === '/v1/models') {
        if (req.headers.authorization === 'Bearer wrong') return json(res, 401, { error: { message: 'Incorrect API key provided.' } });
        return json(res, 200, { data: [{ id: 'mock-large' }, { id: 'mock-small' }, { id: 'mock-vision' }] });
      }
      if (url.pathname === '/v1/chat/completions') {
        if (state.failNext) {
          const failure = state.failNext;
          state.failNext = null;
          return json(res, failure.status, { error: { message: failure.message } });
        }
        // Like real APIs, not every model takes every effort level.
        if (body.reasoning_effort === 'max') return json(res, 400, { error: { message: "Unsupported value: 'max' is not supported with this model.", code: 'unsupported_value' } });
        const send = sse(res);
        for (const piece of pieces(REPLY)) {
          send({ choices: [{ index: 0, delta: { content: piece } }] });
          await sleep(15);
        }
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        send('[DONE]');
        return res.end();
      }
      if (url.pathname === '/v1/audio/transcriptions') return json(res, 200, { text: 'What is attention?' });
      if (url.pathname === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        return res.end(silentWav(state.ttsMs));
      }

      // -------------------------------------------------- Claude Messages API
      if (url.pathname === '/anthropic/v1/models') {
        // SDK 1.x sends the key as a bearer credential; older clients use x-api-key.
        if (req.headers['x-api-key'] !== 'sk-ant-test' && req.headers.authorization !== 'Bearer sk-ant-test') {
          return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        }
        const effort = (...levels) => ({
          supported: levels.length > 0,
          ...Object.fromEntries(['low', 'medium', 'high', 'xhigh', 'max'].map((l) => [l, { supported: levels.includes(l) }])),
        });
        const model = (id, display_name, max_tokens, levels) => ({ type: 'model', id, display_name, created_at: '2026-10-01T00:00:00Z', max_tokens, max_input_tokens: 1000000, capabilities: { effort: effort(...levels) } });
        return json(res, 200, {
          data: [
            model('claude-opus-5-6', 'Claude Opus 5.6', 128000, ['low', 'medium', 'high', 'xhigh', 'max']),
            model('claude-sonnet-4-6', 'Claude Sonnet 4.6', 64000, ['low', 'medium', 'high', 'max']),
            model('claude-haiku-4-5', 'Claude Haiku 4.5', 64000, []),
          ],
          has_more: false,
          first_id: 'claude-opus-5-6',
          last_id: 'claude-haiku-4-5',
        });
      }
      if (url.pathname === '/anthropic/v1/messages') {
        if (state.rejectFallbacks && body.fallbacks) {
          return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: not available for this organization' } });
        }
        if (state.rejectEffort && body.output_config?.effort === state.rejectEffort) {
          return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: `output_config.effort: ${state.rejectEffort} is not supported by this model` } });
        }
        const send = sse(res);
        const usage = { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        send({ type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }, 'message_start');
        send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, 'content_block_start');
        send({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }, 'content_block_delta');
        send({ type: 'content_block_stop', index: 0 }, 'content_block_stop');
        send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start');
        for (const piece of pieces(REPLY)) {
          send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: piece } }, 'content_block_delta');
          await sleep(15);
        }
        send({ type: 'content_block_stop', index: 1 }, 'content_block_stop');
        send({ type: 'message_delta', delta: { stop_reason: state.claudeStop || 'end_turn', stop_sequence: null }, usage: { output_tokens: 40 } }, 'message_delta');
        send({ type: 'message_stop' }, 'message_stop');
        return res.end();
      }

      // ------------------------------------------- Sign in with ChatGPT mock
      if (url.pathname === '/oauth/authorize') {
        const q = url.searchParams;
        const code = crypto.randomBytes(12).toString('hex');
        const fresh = q.get('client_id') === 'dynamic_agent_client';
        const clientId = fresh ? 'oaiapp_mock_123' : q.get('client_id');
        codes.set(code, { nonce: q.get('nonce'), challenge: q.get('code_challenge'), clientId, redirect: q.get('redirect_uri') });
        const back = new URL(q.get('redirect_uri'));
        back.searchParams.set('code', code);
        back.searchParams.set('state', q.get('state'));
        back.searchParams.set('scope', q.get('scope'));
        if (fresh) back.searchParams.set('client_id', clientId);
        res.writeHead(302, { Location: back.href });
        return res.end();
      }
      if (url.pathname === '/oauth/token') {
        const scope = 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke';
        const now = Math.floor(Date.now() / 1000);
        const tokens = (clientId, nonce) => ({
          access_token: `access-${crypto.randomBytes(6).toString('hex')}`,
          refresh_token: `refresh-${++state.refreshCount}`,
          id_token: signJwt({ iss: origin, aud: clientId, sub: 'user-mock-1', email: 'student@example.com', name: 'Test Student', nonce, iat: now, exp: now + 3600 }),
          token_type: 'Bearer',
          expires_in: state.tokenTtl,
          scope,
        });
        if (body.grant_type === 'authorization_code') {
          const saved = codes.get(body.code);
          codes.delete(body.code);
          const challenge = crypto.createHash('sha256').update(body.code_verifier || '').digest('base64url');
          if (!saved || saved.challenge !== challenge || saved.clientId !== body.client_id || saved.redirect !== body.redirect_uri) {
            return json(res, 400, { error: 'invalid_grant' });
          }
          return json(res, 200, tokens(saved.clientId, saved.nonce));
        }
        if (body.grant_type === 'refresh_token') {
          if (body.refresh_token !== `refresh-${state.refreshCount}` || state.revoked.includes(body.refresh_token)) {
            return json(res, 400, { error: 'invalid_grant' });
          }
          return json(res, 200, tokens(body.client_id, undefined));
        }
        return json(res, 400, { error: 'unsupported_grant_type' });
      }
      if (url.pathname === '/oauth/revoke') {
        state.revoked.push(body.token);
        res.writeHead(200);
        return res.end();
      }
      if (url.pathname === '/oauth/jwks') return json(res, 200, { keys: [jwk] });

      if (url.pathname === '/chatgpt/models') {
        if (!/^Bearer access-/.test(req.headers.authorization || '')) return json(res, 401, { detail: 'not signed in' });
        return json(res, 200, {
          models: [
            {
              slug: 'gpt-mock-sol',
              display_name: 'GPT Mock Sol',
              visibility: 'list',
              default_reasoning_level: 'medium',
              supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
            },
            { slug: 'gpt-mock-hidden', display_name: 'Hidden', visibility: 'hide' },
          ],
        });
      }
      if (url.pathname === '/chatgpt/responses') {
        if (!/^Bearer access-/.test(req.headers.authorization || '')) return json(res, 401, { detail: 'not signed in' });
        if (state.failNext) {
          const failure = state.failNext;
          state.failNext = null;
          return json(res, failure.status, { error: { code: failure.code, message: failure.message } });
        }
        const send = sse(res);
        send({ type: 'response.created', response: { id: 'resp_1' } }, 'response.created');
        for (const piece of pieces(REPLY)) {
          send({ type: 'response.output_text.delta', delta: piece }, 'response.output_text.delta');
          await sleep(15);
        }
        send({ type: 'response.completed', response: { id: 'resp_1', status: 'completed' } }, 'response.completed');
        return res.end();
      }

      // ------------------------------------------------------------ fixtures
      if (url.pathname.startsWith('/files/')) {
        const file = path.join(fixtures, path.basename(url.pathname));
        if (!fs.existsSync(file)) return json(res, 404, { error: 'not found' });
        let data = fs.readFileSync(file);
        if (file.endsWith('.html')) data = Buffer.from(data.toString().replaceAll('{{ORIGIN}}', origin));
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
        return res.end(data);
      }
      json(res, 404, { error: `no route for ${url.pathname}` });
    } catch (err) {
      json(res, 500, { error: String(err) });
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, log, state, close: () => new Promise((resolve) => server.close(resolve)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { origin } = await startMockServer({ port: Number(process.env.PORT) || 8787 });
  console.log(`Mock server on ${origin}`);
}
