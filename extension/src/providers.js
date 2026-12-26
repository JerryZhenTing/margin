// Model providers. Every provider exposes the same two operations:
//
//   listModels(id, settings)            -> [{ id, label, maxOutput? }]
//   streamChat(id, settings, request)   -> async generator of text deltas,
//                                          returning { note? } when the turn ends
//
// request = {
//   stable:   system text that stays identical across turns (role + document),
//   style:    system text that may change between turns (voice vs. text, tutor style),
//   messages: [{ role: 'user' | 'assistant', text, images?: [dataUrl] }],
//   signal:   AbortSignal,
// }
//
// Three wire formats cover everything:
//   - ChatGPT sign-in  -> OpenAI Responses API with an OAuth token
//   - Claude           -> the official Anthropic SDK
//   - everything else  -> OpenAI-compatible Chat Completions (OpenAI, OpenRouter,
//                         Gemini, Ollama, LM Studio, vLLM, Groq, ...)

import Anthropic from '../vendor/anthropic/anthropic-sdk.mjs';
import * as chatgpt from './chatgpt-auth.js';

export const PROVIDERS = {
  chatgpt: {
    label: 'ChatGPT',
    kind: 'chatgpt',
    blurb: 'Sign in and use your ChatGPT plan. No API key.',
  },
  anthropic: {
    label: 'Claude',
    kind: 'anthropic',
    blurb: 'Claude API key from the Claude Console.',
    keyUrl: 'https://platform.claude.com/keys/api-keys',
  },
  openai: {
    label: 'OpenAI API',
    kind: 'compat',
    baseUrl: 'https://api.openai.com/v1',
    blurb: 'Pay-as-you-go API key. Also unlocks higher-quality voice.',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  openrouter: {
    label: 'OpenRouter',
    kind: 'compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    blurb: 'One sign-in for hundreds of models from every lab.',
    keyUrl: 'https://openrouter.ai/settings/keys',
  },
  gemini: {
    label: 'Gemini',
    kind: 'compat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    blurb: 'Google AI Studio API key.',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  custom: {
    label: 'Custom / local',
    kind: 'compat',
    blurb: 'Any OpenAI-compatible endpoint: Ollama, LM Studio, vLLM, Groq…',
  },
};

export class ProviderError extends Error {
  /** @param {{ action?: 'settings' | 'signin' | 'manage-usage', status?: number }} [info] */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ProviderError';
    this.action = info.action;
    this.status = info.status;
  }
}

export function isConfigured(id, settings) {
  const cfg = settings.providers[id];
  if (!cfg) return false;
  if (id === 'chatgpt') return Boolean(cfg.signedIn);
  if (id === 'custom') return Boolean(cfg.baseUrl && cfg.model);
  return Boolean(cfg.apiKey);
}

// ------------------------------------------------------------- SSE plumbing

/** Parses a fetch Response body as server-sent events. */
async function* sse(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const parse = (raw) => {
    let event = 'message';
    const data = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    return data.length ? { event, data: data.join('\n') } : null;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      for (;;) {
        const boundary = buffer.match(/\r?\n\r?\n/);
        if (!boundary) break;
        const raw = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const parsed = parse(raw);
        if (parsed) yield parsed;
      }
    }
    const tail = parse(buffer);
    if (tail) yield tail;
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function readError(res) {
  const text = await res.text().catch(() => '');
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain-text error */
  }
  // Some gateways wrap errors in an array.
  if (Array.isArray(body)) body = body[0];
  const error = body?.error;
  const message =
    (typeof error === 'string' ? error : error?.message) || body?.detail || body?.message || text.slice(0, 300);
  return { message: message || `HTTP ${res.status}`, code: error?.code || body?.code, requestId: res.headers.get('x-request-id') };
}

function isAbort(err) {
  return err?.name === 'AbortError' || err instanceof Anthropic.APIUserAbortError;
}

// ------------------------------------------- OpenAI-compatible Chat Completions

function compatConfig(id, settings) {
  const cfg = settings.providers[id];
  const baseUrl = (id === 'custom' ? cfg.baseUrl : PROVIDERS[id].baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) throw new ProviderError('Set the endpoint URL in Settings.', { action: 'settings' });
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  else if (id !== 'custom') throw new ProviderError(`Add your ${PROVIDERS[id].label} key in Settings.`, { action: 'settings' });
  if (id === 'openrouter') headers['X-Title'] = 'Margin';
  return { baseUrl, headers, model: cfg.model };
}

async function compatError(res, label) {
  const { message } = await readError(res);
  if (res.status === 401 || res.status === 403) {
    return new ProviderError(`${label} rejected the credentials: ${message}`, { action: 'settings', status: res.status });
  }
  if (res.status === 429) return new ProviderError(`${label} rate limit or quota reached: ${message}`, { status: 429 });
  return new ProviderError(`${label} error (${res.status}): ${message}`, { status: res.status });
}

// OpenAI's /models lists every model family; keep the ones that chat.
const OPENAI_NON_CHAT = /embedding|whisper|tts|transcribe|realtime|audio|image|dall-e|moderation|sora|davinci|babbage|search|computer-use|codex/i;

async function compatListModels(id, settings) {
  const { baseUrl, headers } = compatConfig(id, settings);
  let res;
  try {
    res = await fetch(`${baseUrl}/models`, { headers });
  } catch (err) {
    throw new ProviderError(`Could not reach ${baseUrl} (${err.message}).`);
  }
  if (!res.ok) throw await compatError(res, PROVIDERS[id].label);
  const body = await res.json();
  let models = (body.data || body.models || [])
    .map((m) => {
      const raw = m.id || m.name || m.slug;
      return raw ? { id: String(raw).replace(/^models\//, ''), label: m.name && m.id ? m.name : undefined } : null;
    })
    .filter(Boolean);
  if (id === 'openai') models = models.filter((m) => !OPENAI_NON_CHAT.test(m.id));
  if (id === 'gemini') models = models.filter((m) => /gemini/i.test(m.id) && !/embedding|aqa|imagen|veo|tts|audio|image/i.test(m.id));
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

function compatMessages({ stable, style, messages }) {
  const out = [{ role: 'system', content: `${stable}\n\n${style}` }];
  for (const m of messages) {
    if (m.role === 'user' && m.images?.length) {
      out.push({
        role: 'user',
        content: [
          ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
          { type: 'text', text: m.text },
        ],
      });
    } else {
      out.push({ role: m.role, content: m.text });
    }
  }
  return out;
}

async function* compatStream(id, settings, request) {
  const { baseUrl, headers, model } = compatConfig(id, settings);
  const label = PROVIDERS[id].label;
  if (!model) throw new ProviderError(`Choose a ${label} model first.`, { action: 'settings' });
  let res;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages: compatMessages(request), stream: true }),
      signal: request.signal,
    });
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new ProviderError(`Could not reach ${baseUrl} (${err.message}).`);
  }
  if (!res.ok) throw await compatError(res, label);

  let finish = null;
  for await (const { data } of sse(res)) {
    if (data === '[DONE]') break;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue; // keep-alive comments and partial frames
    }
    if (chunk.error) throw new ProviderError(`${label}: ${chunk.error.message || JSON.stringify(chunk.error)}`);
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta?.content;
    if (typeof delta === 'string' && delta) yield delta;
    else if (Array.isArray(delta)) {
      const text = delta.map((part) => part.text || '').join('');
      if (text) yield text;
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  if (finish === 'length') return { note: 'The reply hit the model’s length limit and was cut off.' };
  if (finish === 'content_filter') return { note: 'The provider’s content filter stopped this reply.' };
  return {};
}

// ------------------------------------------------------- ChatGPT (Responses API)

const CHATGPT_ERRORS = {
  subscription_sharing_usage_limit_exceeded: {
    message: 'Usage limit reached. Review your plan or this app’s limit in ChatGPT settings.',
    action: 'manage-usage',
  },
  subscription_sharing_user_not_eligible: {
    message: 'ChatGPT plan usage isn’t available for this account or workspace. Use an API key instead.',
    action: 'settings',
  },
  subscription_sharing_usage_unavailable: { message: 'ChatGPT could not check your usage just now. Try again in a moment.' },
  subscription_sharing_user_unavailable: { message: 'ChatGPT account details are temporarily unavailable. Try again in a moment.' },
  subscription_sharing_invalid_user: { message: 'ChatGPT could not validate this sign-in. Sign in again.', action: 'signin' },
};

function chatgptError(code, fallback, status) {
  const known = CHATGPT_ERRORS[code];
  if (known) return new ProviderError(known.message, { action: known.action, status });
  return new ProviderError(`ChatGPT: ${fallback}${code ? ` (${code})` : ''}`, { status });
}

async function chatgptHeaders() {
  try {
    return { Authorization: `Bearer ${await chatgpt.getAccessToken()}` };
  } catch (err) {
    if (err instanceof chatgpt.AuthError) throw new ProviderError(err.message, { action: 'signin' });
    throw new ProviderError(`ChatGPT sign-in could not be refreshed: ${err.message}`);
  }
}

async function chatgptListModels() {
  const { api } = await chatgpt.endpoints();
  const res = await fetch(`${api}/models`, { headers: await chatgptHeaders() });
  if (!res.ok) {
    const { message, code } = await readError(res);
    throw chatgptError(code, message, res.status);
  }
  const body = await res.json();
  if (Array.isArray(body.models)) {
    return body.models
      .filter((m) => m.visibility === 'list' || m.visibility === undefined)
      .map((m) => ({ id: m.slug, label: m.display_name }));
  }
  return (body.data || []).map((m) => ({ id: m.id }));
}

function responsesInput(messages) {
  return messages.map((m) => {
    if (m.role === 'user' && m.images?.length) {
      return {
        role: 'user',
        content: [
          ...m.images.map((url) => ({ type: 'input_image', image_url: url })),
          { type: 'input_text', text: m.text },
        ],
      };
    }
    return { role: m.role, content: m.text };
  });
}

async function* chatgptStream(settings, request) {
  const model = settings.providers.chatgpt.model;
  if (!model) throw new ProviderError('Choose a ChatGPT model first.', { action: 'settings' });
  const { api } = await chatgpt.endpoints();
  let res;
  try {
    res = await fetch(`${api}/responses`, {
      method: 'POST',
      headers: { ...(await chatgptHeaders()), 'Content-Type': 'application/json' },
      // Plan-usage requests must be stateless and streamed; see "Preview limitations".
      body: JSON.stringify({
        model,
        instructions: `${request.stable}\n\n${request.style}`,
        input: responsesInput(request.messages),
        store: false,
        stream: true,
      }),
      signal: request.signal,
    });
  } catch (err) {
    if (isAbort(err) || err instanceof ProviderError) throw err;
    throw new ProviderError(`Could not reach ChatGPT (${err.message}).`);
  }
  if (!res.ok) {
    const { message, code, requestId } = await readError(res);
    if (res.status === 401 && !CHATGPT_ERRORS[code]) {
      await chatgpt.invalidateSession();
      throw new ProviderError('ChatGPT no longer accepts this sign-in. Sign in again.', { action: 'signin', status: 401 });
    }
    throw chatgptError(code, `${message}${requestId ? ` [request ${requestId}]` : ''}`, res.status);
  }

  let completed = false;
  let note;
  for await (const { data } of sse(res)) {
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    switch (event.type) {
      case 'response.output_text.delta':
        if (event.delta) yield event.delta;
        break;
      case 'response.completed':
        completed = true;
        break;
      case 'response.incomplete':
        completed = true;
        note = `The reply stopped early (${event.response?.incomplete_details?.reason || 'incomplete'}).`;
        break;
      case 'response.failed': {
        const error = event.response?.error || {};
        throw chatgptError(error.code, error.message || 'the response failed');
      }
      case 'error':
        throw chatgptError(event.code || event.error?.code, event.message || event.error?.message || 'stream error');
      default:
        break;
    }
  }
  if (!completed) throw new ProviderError('The connection to ChatGPT dropped before the reply finished.');
  return { note };
}

// ----------------------------------------------------------------- Claude

// Models whose safety classifiers can return stop_reason "refusal" and that
// accept server-side fallbacks, so a declined turn is retried on another model.
const CLAUDE_FALLBACK = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;
// Models that take output_config.effort.
const CLAUDE_EFFORT = /^claude-((fable|mythos)-|(opus|sonnet|haiku)-5|opus-4-[5-8]|sonnet-4-6)/;

function claudeClient(settings) {
  const { apiKey } = settings.providers.anthropic;
  if (!apiKey) throw new ProviderError('Add your Claude API key in Settings.', { action: 'settings' });
  // The key is the user's own and is only ever sent to the Claude API (or to the
  // gateway named in providers.anthropic.baseUrl, for people who route through one).
  const { baseUrl } = settings.providers.anthropic;
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, ...(baseUrl ? { baseURL: baseUrl } : {}) });
}

function claudeError(err) {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(`Claude rejected the API key: ${err.message}`, { action: 'settings', status: err.status });
  }
  if (err instanceof Anthropic.NotFoundError) {
    return new ProviderError('That Claude model was not found. Pick another model.', { action: 'settings', status: 404 });
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new ProviderError('Claude rate limit reached. Wait a moment and try again.', { status: 429 });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError('Could not reach the Claude API. Check your connection.');
  }
  if (err instanceof Anthropic.APIError) {
    return new ProviderError(`Claude error${err.status ? ` (${err.status})` : ''}: ${err.message}`, { status: err.status });
  }
  return err;
}

async function claudeListModels(settings) {
  const client = claudeClient(settings);
  const models = [];
  try {
    for await (const m of client.models.list({ limit: 100 })) {
      models.push({ id: m.id, label: m.display_name, maxOutput: m.max_tokens });
    }
  } catch (err) {
    throw claudeError(err);
  }
  return models;
}

function claudeMessages(messages) {
  const out = messages.map((m) => {
    const content = [];
    for (const url of (m.role === 'user' && m.images) || []) {
      const match = /^data:(image\/[a-z+]+);base64,(.*)$/s.exec(url);
      if (match) content.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } });
    }
    content.push({ type: 'text', text: m.text });
    return { role: m.role, content };
  });
  // Cache the conversation so far; each turn then pays full price only for what is new.
  const last = out.at(-1)?.content.at(-1);
  if (last) last.cache_control = { type: 'ephemeral' };
  return out;
}

async function* claudeStream(settings, request) {
  const cfg = settings.providers.anthropic;
  const client = claudeClient(settings);
  const model = cfg.model || 'claude-opus-5-6';
  const known = (cfg.models || []).find((m) => m.id === model);

  const params = {
    model,
    // Thinking tokens count against max_tokens, so leave generous headroom.
    max_tokens: Math.min(64000, known?.maxOutput || (CLAUDE_EFFORT.test(model) ? 64000 : 8192)),
    system: [
      // The document sits in the stable block: cached once, then read at a fraction of the price.
      { type: 'text', text: request.stable, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: request.style },
    ],
    messages: claudeMessages(request.messages),
  };
  // Thinking is left at the model default (adaptive on current models); effort sets its depth.
  if (CLAUDE_EFFORT.test(model)) params.output_config = { effort: cfg.effort || 'medium' };

  const open = (withFallback) =>
    withFallback
      ? client.beta.messages.stream(
          { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
          { signal: request.signal },
        )
      : client.messages.stream(params, { signal: request.signal });

  let withFallback = CLAUDE_FALLBACK.test(model);
  let yielded = false;
  for (;;) {
    const stream = open(withFallback);
    try {
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yielded = true;
          yield event.delta.text;
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === 'refusal') {
        return { note: 'Claude declined to answer this one. Try rephrasing, or pick another model.' };
      }
      if (final.stop_reason === 'max_tokens') return { note: 'The reply hit the length limit and was cut off.' };
      return {};
    } catch (err) {
      if (isAbort(err)) throw err;
      // If the account cannot use server-side fallbacks, carry on without them.
      if (withFallback && !yielded && err instanceof Anthropic.BadRequestError) {
        withFallback = false;
        continue;
      }
      throw claudeError(err);
    }
  }
}

// ---------------------------------------------------------------- dispatch

export async function listModels(id, settings) {
  const kind = PROVIDERS[id]?.kind;
  if (kind === 'chatgpt') return chatgptListModels();
  if (kind === 'anthropic') return claudeListModels(settings);
  return compatListModels(id, settings);
}

export function streamChat(id, settings, request) {
  const kind = PROVIDERS[id]?.kind;
  if (kind === 'chatgpt') return chatgptStream(settings, request);
  if (kind === 'anthropic') return claudeStream(settings, request);
  if (kind === 'compat') return compatStream(id, settings, request);
  throw new ProviderError('Connect a model in Settings to start.', { action: 'settings' });
}

export { isAbort };
