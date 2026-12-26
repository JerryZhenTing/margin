// Persistence. Settings and credentials live in chrome.storage.local (private
// to this extension, not readable by web pages). Documents, their original
// files and chat threads live in IndexedDB because they can be large.

export const DEFAULT_SETTINGS = {
  activeProvider: '',
  providers: {
    // effort: '' lets the model use its own default; otherwise one of the levels it offers.
    chatgpt: { model: '', effort: '' },
    anthropic: { apiKey: '', model: 'claude-opus-5-6', effort: '' },
    openai: { apiKey: '', model: '', effort: '' },
    openrouter: { apiKey: '', model: '', effort: '' },
    gemini: { apiKey: '', model: '', effort: '' },
    custom: { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: '', effort: '' },
  },
  voice: {
    stt: 'browser', // 'browser' (Web Speech API) | 'api' (OpenAI-compatible /audio/transcriptions)
    tts: 'browser', // 'browser' (speechSynthesis) | 'api' (OpenAI-compatible /audio/speech)
    lang: 'en-US',
    browserVoice: '',
    rate: 1.05,
    silenceMs: 1400,
    bargeIn: false,
    apiBase: '', // empty = OpenAI, using the OpenAI API key above
    apiKey: '',
    sttModel: 'gpt-4o-mini-transcribe',
    ttsModel: 'gpt-4o-mini-tts',
    ttsVoice: 'alloy',
  },
  tutor: {
    style: 'explain', // 'explain' | 'socratic' | 'simple'
    pageImage: 'auto', // 'auto' | 'always' | 'never'
    contextBudget: 240000, // characters of document text sent whole before switching to excerpts
    openPdfInReader: false,
  },
  seen: { chatgptWelcome: false },
};

function merge(base, extra) {
  if (!extra || typeof extra !== 'object') return base;
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      merge(base[k], v);
    } else {
      base[k] = v;
    }
  }
  return base;
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return merge(structuredClone(DEFAULT_SETTINGS), settings);
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
}

// ---------------------------------------------------------------- IndexedDB

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('margin', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('docs', { keyPath: 'id' });
      d.createObjectStore('files'); // docId -> Blob (the original PDF etc.)
      d.createObjectStore('chats'); // docId | 'general' -> { messages }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function run(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const Docs = {
  async list() {
    const all = (await run('docs', 'readonly', (s) => s.getAll())) || [];
    return all.sort((a, b) => (b.openedAt || b.addedAt) - (a.openedAt || a.addedAt));
  },
  get: (id) => run('docs', 'readonly', (s) => s.get(id)),
  put: (doc) => run('docs', 'readwrite', (s) => s.put(doc)),
  async remove(id) {
    await run('docs', 'readwrite', (s) => s.delete(id));
    await run('files', 'readwrite', (s) => s.delete(id));
    await run('chats', 'readwrite', (s) => s.delete(id));
  },
};

export const Files = {
  get: (id) => run('files', 'readonly', (s) => s.get(id)),
  put: (id, blob) => run('files', 'readwrite', (s) => s.put(blob, id)),
};

export const Chats = {
  async get(id) {
    return (await run('chats', 'readonly', (s) => s.get(id))) || { messages: [] };
  },
  put: (id, chat) => run('chats', 'readwrite', (s) => s.put(chat, id)),
  remove: (id) => run('chats', 'readwrite', (s) => s.delete(id)),
};
