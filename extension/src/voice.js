// Voice: hands-free conversation and one-shot dictation.
//
// A voice turn is a pipeline — speech-to-text, any chat model, text-to-speech —
// so it works with every provider, including ones with no audio API:
//
//   listening -> (utterance) -> thinking -> speaking -> listening ...
//
// Speech-to-text: 'browser' uses Chrome's built-in recognizer (free, streams
// partial words). 'api' records the utterance, finds its end with a volume
// detector, and sends it to an OpenAI-compatible /audio/transcriptions endpoint
// (better on technical vocabulary).
// Text-to-speech: 'browser' uses speechSynthesis; 'api' uses /audio/speech.
// The reply is spoken sentence by sentence while the model is still writing.

import { toSpeakable } from './markdown.js';

const SpeechRecognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
export const browserSttAvailable = Boolean(SpeechRecognition);

/** Where audio API calls go: the voice settings, falling back to the OpenAI key. */
export function voiceApi(settings) {
  const v = settings.voice;
  const base = (v.apiBase || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const key = v.apiKey || (v.apiBase ? '' : settings.providers.openai.apiKey || '');
  return { base, key, ready: Boolean(key || v.apiBase) };
}

export async function micPermission() {
  try {
    return (await navigator.permissions.query({ name: 'microphone' })).state; // 'granted' | 'prompt' | 'denied'
  } catch {
    return 'prompt';
  }
}

// --------------------------------------------------------------- microphone

class Mic {
  async open() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.ctx.createMediaStreamSource(this.stream).connect(this.analyser);
    this.samples = new Float32Array(this.analyser.fftSize);
    await this.ctx.resume().catch(() => {});
  }

  /** Root-mean-square level of the last ~20 ms, roughly 0 (silence) to 0.3 (loud speech). */
  level() {
    if (!this.analyser) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const s of this.samples) sum += s * s;
    return Math.sqrt(sum / this.samples.length);
  }

  close() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
    this.stream = this.ctx = this.analyser = null;
  }
}

// ------------------------------------------------------- speech recognition

/** Chrome's streaming recognizer. Ends an utterance after `silenceMs` without new words. */
class BrowserRecognizer {
  constructor({ lang, silenceMs, onInterim, onFinal, onError }) {
    Object.assign(this, { lang, silenceMs, onInterim, onFinal, onError });
    this.running = false;
    this.text = '';
    this.failures = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.text = '';
    this.failures = 0;
    this.#spawn();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.#kill();
    this.text = '';
  }

  #kill() {
    const rec = this.rec;
    this.rec = null;
    if (!rec) return;
    rec.onresult = rec.onend = rec.onerror = null;
    try {
      rec.abort();
    } catch {
      /* already stopped */
    }
  }

  #spawn() {
    const rec = new SpeechRecognition();
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    // Chrome ends a session after a while; carry the words heard so far into the next one.
    const carried = this.text;
    const startedAt = performance.now();
    let heard = false;
    rec.onresult = (event) => {
      heard = true;
      this.failures = 0;
      let transcript = '';
      for (let i = 0; i < event.results.length; i++) transcript += event.results[i][0].transcript;
      this.text = `${carried} ${transcript}`.replace(/\s+/g, ' ').trim();
      if (!this.text) return;
      this.onInterim(this.text);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.#commit(), this.silenceMs);
    };
    rec.onerror = (event) => {
      if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(event.error)) {
        this.stop();
        this.onError(event.error);
      }
    };
    rec.onend = () => {
      if (this.rec !== rec || !this.running) return;
      // A session that dies at once, repeatedly, means the speech service is unreachable.
      // (Ending after several quiet seconds is normal and just gets restarted.)
      this.failures = !heard && performance.now() - startedAt < 1500 ? this.failures + 1 : 0;
      if (this.failures >= 4) {
        this.stop();
        this.onError('network');
        return;
      }
      setTimeout(() => this.running && this.rec === rec && this.#spawn(), 200);
    };
    this.rec = rec;
    try {
      rec.start();
    } catch {
      this.stop();
      this.onError('start-failed');
    }
  }

  #commit() {
    const text = this.text;
    this.stop();
    if (text) this.onFinal(text);
  }
}

/** Records with MediaRecorder, finds the end of speech by volume, transcribes via API. */
class ApiRecognizer {
  constructor({ mic, silenceMs, transcribe, onInterim, onFinal, onError, onSpeechStart }) {
    Object.assign(this, { mic, silenceMs, transcribe, onInterim, onFinal, onError, onSpeechStart });
    this.running = false;
    this.noise = 0.004;
  }

  /** @param {{ barge?: boolean }} [options] barge = listening over our own speech, so demand a louder, longer signal */
  start({ barge = false } = {}) {
    if (this.running) return;
    this.running = true;
    this.barge = barge;
    this.inSpeech = false;
    this.voiced = 0;
    this.quietMs = 0;
    this.#record();
    this.loop = setInterval(() => this.#tick(), 50);
  }

  /** Switch from barge-in sensitivity to normal once our own speech has stopped. */
  settle() {
    this.barge = false;
  }

  stop() {
    this.running = false;
    clearInterval(this.loop);
    this.#discard();
  }

  #record() {
    const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    this.chunks = [];
    const chunks = this.chunks;
    this.recorder = new MediaRecorder(this.mic.stream, type ? { mimeType: type } : undefined);
    this.recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    this.recorder.start();
    this.recordingSince = performance.now();
  }

  #discard() {
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== 'inactive') {
      recorder.ondataavailable = null;
      recorder.stop();
    }
  }

  #tick() {
    const now = performance.now();
    const rms = this.mic.level();
    const loud = rms > Math.max(this.noise * 3, this.barge ? 0.035 : 0.012);
    if (!this.inSpeech) {
      if (loud) {
        if (++this.voiced >= (this.barge ? 6 : 3)) {
          this.inSpeech = true;
          this.speechSince = now;
          this.quietMs = 0;
          this.onSpeechStart?.();
          this.onInterim('…');
        }
      } else {
        this.voiced = 0;
        this.noise = this.noise * 0.95 + rms * 0.05;
        // Keep the eventual upload short: drop audio that is only silence.
        if (now - this.recordingSince > 8000) {
          this.#discard();
          this.#record();
        }
      }
    } else {
      this.quietMs = loud ? 0 : this.quietMs + 50;
      if (this.quietMs >= this.silenceMs || now - this.speechSince > 90_000) this.#finish(now - this.speechSince - this.quietMs);
    }
  }

  async #finish(spokenMs) {
    clearInterval(this.loop);
    const recorder = this.recorder;
    const chunks = this.chunks;
    this.recorder = null;
    const stopped = new Promise((resolve) => (recorder.onstop = resolve));
    recorder.stop();
    await stopped;
    const wasBarge = this.barge;
    this.running = false;
    if (spokenMs < 300) return this.start({ barge: wasBarge }); // a cough or a click, not speech
    try {
      const text = await this.transcribe(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
      if (text) return this.onFinal(text);
      this.onInterim(''); // nothing intelligible: keep listening
      this.start();
    } catch (err) {
      this.onError(err.message);
    }
  }
}

async function transcribe(blob, { base, key, model, lang, hint }) {
  const form = new FormData();
  form.append('file', blob, `speech.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`);
  form.append('model', model);
  if (lang) form.append('language', lang.split('-')[0]);
  if (hint) form.append('prompt', hint);
  const res = await fetch(`${base}/audio/transcriptions`, {
    method: 'POST',
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    body: form,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Transcription failed (${res.status}): ${body.error?.message || 'check the voice settings'}`);
  }
  const body = await res.json();
  return (body.text || '').trim();
}

// ----------------------------------------------------------- speech output

function voicesReady() {
  const voices = speechSynthesis.getVoices();
  if (voices.length) return Promise.resolve(voices);
  return new Promise((resolve) => {
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener('voiceschanged', done, { once: true });
    setTimeout(done, 1500);
  });
}

export async function listBrowserVoices(lang) {
  const voices = await voicesReady();
  const prefix = (lang || '').split('-')[0].toLowerCase();
  const matching = voices.filter((v) => v.lang.toLowerCase().startsWith(prefix));
  return matching.length ? matching : voices;
}

class BrowserTts {
  constructor({ voiceName, rate, lang }) {
    Object.assign(this, { voiceName, rate, lang });
  }

  async speak({ text }) {
    if (this.voice === undefined) {
      const voices = await listBrowserVoices(this.lang);
      this.voice =
        voices.find((v) => v.name === this.voiceName) ||
        voices.find((v) => /natural|google|premium|enhanced/i.test(v.name) && v.lang === this.lang) ||
        voices.find((v) => /natural|google|premium|enhanced/i.test(v.name)) ||
        voices.find((v) => v.default) ||
        voices[0] ||
        null;
    }
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      if (this.voice) utterance.voice = this.voice;
      utterance.lang = this.voice?.lang || this.lang;
      utterance.rate = this.rate;
      // Some systems never report the end of an utterance; do not let that stall the conversation.
      const watchdog = setTimeout(resolve, 6000 + (text.length * 160) / this.rate);
      utterance.onend = utterance.onerror = () => {
        clearTimeout(watchdog);
        resolve();
      };
      this.current = utterance; // keep a reference: Chrome drops events for collected utterances
      speechSynthesis.speak(utterance);
    });
  }

  cancel() {
    speechSynthesis.cancel();
  }
}

class ApiTts {
  constructor({ base, key, model, voice, rate }) {
    Object.assign(this, { base, key, model, voice, rate });
    this.abort = new AbortController();
  }

  /** Starts fetching audio right away so it is ready by the time its turn comes. */
  prepare(text) {
    return fetch(`${this.base}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}) },
      body: JSON.stringify({ model: this.model, voice: this.voice, input: text, response_format: 'mp3' }),
      signal: this.abort.signal,
    }).then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`Speech failed (${res.status}): ${body.error?.message || 'check the voice settings'}`);
      }
      return URL.createObjectURL(await res.blob());
    });
  }

  async speak({ audio }) {
    const url = await audio;
    await new Promise((resolve) => {
      const player = new Audio(url);
      player.playbackRate = this.rate;
      player.onended = player.onerror = () => resolve();
      this.player = player;
      player.play().catch(() => resolve());
    });
    URL.revokeObjectURL(url);
  }

  cancel() {
    this.abort.abort();
    this.abort = new AbortController();
    if (this.player) {
      this.player.onended = this.player.onerror = null;
      this.player.pause();
      this.player = null;
    }
  }
}

function makeTts(settings) {
  const v = settings.voice;
  return v.tts === 'api'
    ? new ApiTts({ ...voiceApi(settings), model: v.ttsModel, voice: v.ttsVoice, rate: v.rate })
    : new BrowserTts({ voiceName: v.browserVoice, rate: v.rate, lang: v.lang });
}

/** Plays queued sentences in order. */
class Speaker {
  constructor(tts, { onSpeak, onIdle, onError }) {
    Object.assign(this, { tts, onSpeak, onIdle, onError });
    this.queue = [];
    this.generation = 0;
    this.playing = false;
    this.closing = false;
  }

  enqueue(text) {
    const item = { text };
    if (this.tts.prepare) {
      item.audio = this.tts.prepare(text);
      item.audio.catch(() => {}); // surfaced when the item is played
    }
    this.queue.push(item);
    this.#pump();
  }

  /** No more sentences are coming; call onIdle once everything has been spoken. */
  finish() {
    this.closing = true;
    if (!this.playing && !this.queue.length) this.#idle();
  }

  cancel() {
    this.generation++;
    this.queue = [];
    this.playing = false;
    this.closing = false;
    this.tts.cancel();
  }

  #idle() {
    this.closing = false;
    this.onIdle();
  }

  async #pump() {
    if (this.playing) return;
    this.playing = true;
    const generation = this.generation;
    while (this.queue.length && generation === this.generation) {
      const item = this.queue.shift();
      this.onSpeak(item.text);
      try {
        await this.tts.speak(item);
      } catch (err) {
        if (generation !== this.generation) return;
        this.onError(err.message);
        this.queue = [];
      }
    }
    if (generation !== this.generation) return;
    this.playing = false;
    if (this.closing) this.#idle();
  }
}

const ABBREVIATION = /\b(e\.g|i\.e|fig|figs|eq|eqs|sec|ch|p|pp|vs|cf|al|dr|mr|mrs|ms|prof|no|approx|resp)\.$/i;

/** True when a cut here would split a bracketed aside, a citation or inline math in two. */
function splitsSomething(text) {
  const count = (re) => (text.match(re) || []).length;
  return count(/\[/g) > count(/\]/g) || count(/\(/g) > count(/\)/g) || count(/(?<!\\)\$(?!\d)/g) % 2 === 1;
}

/** Cuts a stream of text into speakable sentences as early as possible. */
export class SentenceChunker {
  constructor() {
    this.buffer = '';
    this.first = true;
  }

  push(delta) {
    this.buffer += delta;
    const out = [];
    const boundary = /[.!?。！？]["')\]”’]*\s+|\n+/g;
    for (;;) {
      // Speak the first words quickly; afterwards prefer fuller sentences for better prosody.
      boundary.lastIndex = this.first ? 8 : 30;
      let cut = -1;
      for (let m; (m = boundary.exec(this.buffer)); ) {
        const upTo = this.buffer.slice(0, m.index + 1);
        // Past a few hundred characters, speak anyway rather than wait on a bracket that never closes.
        if (!ABBREVIATION.test(upTo) && (m.index > 400 || !splitsSomething(upTo))) {
          cut = m.index + m[0].length;
          break;
        }
      }
      if (cut < 0) break;
      const sentence = toSpeakable(this.buffer.slice(0, cut));
      this.buffer = this.buffer.slice(cut);
      if (sentence) {
        out.push(sentence);
        this.first = false;
      }
    }
    return out;
  }

  flush() {
    const rest = toSpeakable(this.buffer);
    this.buffer = '';
    this.first = true;
    return rest ? [rest] : [];
  }
}

const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];

/** True when what the mic heard is mostly our own speech coming back through the speakers. */
function isEcho(heard, spoken) {
  const heardWords = words(heard);
  if (!heardWords.length) return true;
  const spokenWords = new Set(words(spoken));
  const overlap = heardWords.filter((w) => spokenWords.has(w)).length;
  return overlap / heardWords.length >= 0.6;
}

// ------------------------------------------------------------- the session

/**
 * A hands-free conversation.
 *
 * The owner supplies callbacks and drives the reply:
 *   on.utterance(text)  -> start the model, then call beginReply(), feed(delta)..., endReply()
 *   on.interrupt()      -> the user cut in; abort the model stream
 *   on.state(state)     -> 'listening' | 'thinking' | 'speaking' | 'muted' | 'idle'
 *   on.interim(text)    -> live transcript of the user
 *   on.caption(text)    -> the sentence being spoken
 *   on.error(message, code)
 */
export class VoiceSession {
  constructor(settings, on, { hint = '' } = {}) {
    this.v = settings.voice;
    this.on = on;
    this.state = 'idle';
    this.spoken = '';
    this.mic = new Mic();

    const api = voiceApi(settings);
    this.useApiStt = this.v.stt === 'api' || !browserSttAvailable;
    const hooks = {
      onInterim: (text) => this.#heard(text),
      onFinal: (text) => this.#utterance(text),
      onError: (code) => this.#fail(code),
    };
    this.recognizer = this.useApiStt
      ? new ApiRecognizer({
          ...hooks,
          mic: this.mic,
          silenceMs: this.v.silenceMs,
          transcribe: (blob) => transcribe(blob, { ...api, model: this.v.sttModel, lang: this.v.lang, hint }),
          onSpeechStart: () => this.state === 'speaking' && this.interrupt({ keepListening: true }),
        })
      : new BrowserRecognizer({ ...hooks, lang: this.v.lang, silenceMs: this.v.silenceMs });

    this.speaker = new Speaker(makeTts(settings), {
      onSpeak: (text) => this.#speaking(text),
      onIdle: () => this.#doneSpeaking(),
      onError: (message) => this.on.error?.(message, 'tts'),
    });
    this.chunker = new SentenceChunker();
  }

  async start() {
    await this.mic.open(); // throws NotAllowedError when the microphone is blocked
    this.meter = setInterval(() => this.on.level?.(this.mic.level()), 60);
    speechSynthesis.cancel(); // clear anything left over from an earlier session
    this.#listen();
  }

  stop() {
    clearInterval(this.meter);
    clearTimeout(this.resumeTimer);
    this.recognizer.stop();
    this.speaker.cancel();
    this.mic.close();
    this.#set('idle');
  }

  get muted() {
    return this.state === 'muted';
  }

  setMuted(muted) {
    if (muted && this.state === 'listening') {
      this.recognizer.stop();
      this.#set('muted');
    } else if (!muted && this.state === 'muted') {
      this.#listen();
    }
  }

  // --- reply side, driven by the owner

  beginReply() {
    this.chunker = new SentenceChunker();
    this.spoken = '';
    this.replying = true;
  }

  feed(delta) {
    if (!this.replying) return;
    for (const sentence of this.chunker.push(delta)) this.speaker.enqueue(sentence);
  }

  endReply() {
    if (!this.replying) return;
    this.replying = false;
    for (const sentence of this.chunker.flush()) this.speaker.enqueue(sentence);
    this.speaker.finish();
  }

  /** The reply failed or was empty: go straight back to listening. */
  abandonReply() {
    this.replying = false;
    this.speaker.cancel();
    if (this.state !== 'idle' && this.state !== 'muted') this.#listen();
  }

  /** The user cut in (by voice, tap or key). Stops speech and listens again. */
  interrupt({ keepListening = false } = {}) {
    if (this.state !== 'speaking' && this.state !== 'thinking') return;
    this.replying = false;
    this.speaker.cancel();
    this.on.interrupt?.();
    if (keepListening) {
      this.recognizer.settle?.();
      this.#set('listening');
    } else {
      this.#listen();
    }
  }

  // --- internals

  #set(state) {
    if (this.state === state) return;
    this.state = state;
    this.on.state?.(state);
  }

  #listen() {
    clearTimeout(this.resumeTimer);
    this.recognizer.stop();
    this.#set('listening');
    this.on.interim?.('');
    this.recognizer.start();
  }

  #heard(text) {
    if (this.state === 'speaking') {
      // Only reachable with barge-in on. Ignore our own voice coming back through the speakers.
      if (isEcho(text, this.spoken) || words(text).length < 2) return;
      this.interrupt({ keepListening: true });
    }
    if (this.state === 'listening') this.on.interim?.(text);
  }

  #utterance(text) {
    if (this.state === 'speaking') {
      // The recognizer closed an utterance made of echo; start a clean one.
      if (this.v.bargeIn) this.recognizer.start({ barge: true });
      return;
    }
    if (this.state !== 'listening') return;
    this.#set('thinking');
    this.on.utterance?.(text);
  }

  #speaking(text) {
    this.spoken = `${this.spoken} ${text}`.slice(-1500);
    this.on.caption?.(text);
    if (this.state === 'thinking') {
      this.#set('speaking');
      if (this.v.bargeIn) this.recognizer.start({ barge: true });
    }
  }

  #doneSpeaking() {
    if (this.state !== 'speaking' && this.state !== 'thinking') return;
    this.recognizer.stop();
    // Let the room go quiet first so the tail of our own speech is not transcribed.
    this.#set('listening');
    this.on.interim?.('');
    this.resumeTimer = setTimeout(() => this.state === 'listening' && this.recognizer.start(), 250);
  }

  #fail(code) {
    const messages = {
      'not-allowed': 'Microphone access is blocked for Margin.',
      'service-not-allowed': 'This browser does not allow built-in speech recognition. Switch speech-to-text to “API” in Settings.',
      'audio-capture': 'No microphone was found.',
      network: 'Built-in speech recognition is unavailable (it needs Google Chrome and a connection). Switch speech-to-text to “API” in Settings.',
      'start-failed': 'Speech recognition could not start. Try again.',
    };
    this.on.error?.(messages[code] || String(code), code);
  }
}

/**
 * One-shot dictation into the text box. Resolves with the transcript, or ''
 * if cancelled. Call the returned `cancel` to stop early (keeps what was heard).
 */
export function dictate(settings, { onInterim, hint = '' }) {
  let recognizer;
  let mic;
  let finish;
  const result = new Promise((resolve, reject) => {
    let last = '';
    finish = (text) => {
      recognizer?.stop();
      mic?.close();
      resolve(text ?? last);
    };
    const hooks = {
      onInterim: (text) => {
        if (text !== '…') last = text;
        onInterim(text);
      },
      onFinal: (text) => finish(text),
      onError: (code) => {
        recognizer?.stop();
        mic?.close();
        reject(new Error(String(code)));
      },
    };
    const v = settings.voice;
    if (v.stt === 'api' || !browserSttAvailable) {
      mic = new Mic();
      mic.open().then(() => {
        recognizer = new ApiRecognizer({
          ...hooks,
          mic,
          silenceMs: v.silenceMs,
          transcribe: (blob) => transcribe(blob, { ...voiceApi(settings), model: v.sttModel, lang: v.lang, hint }),
        });
        recognizer.start();
      }, reject);
    } else {
      recognizer = new BrowserRecognizer({ ...hooks, lang: v.lang, silenceMs: Math.max(v.silenceMs, 1800) });
      recognizer.start();
    }
  });
  return { result, cancel: () => finish() };
}

/** Reads a written reply aloud. Returns a function that stops it. */
export function readAloud(settings, text, onDone = () => {}) {
  speechSynthesis.cancel();
  const speaker = new Speaker(makeTts(settings), { onSpeak() {}, onIdle: onDone, onError: onDone });
  const chunker = new SentenceChunker();
  for (const sentence of [...chunker.push(text), ...chunker.flush()]) speaker.enqueue(sentence);
  speaker.finish();
  return () => speaker.cancel();
}
