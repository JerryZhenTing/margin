# Margin

A study companion for Chrome. Margin sits in the side panel next to the paper, slides or article you are reading and answers your questions about it, by voice or in writing, with whichever model you prefer.

![The Margin reader on the left, the side panel on the right](docs/screenshot.png)

- **Talk or type.** Press **Talk** for a hands-free conversation: you speak, it answers out loud, you interrupt whenever you like. Or type, or dictate into the text box.
- **Any model.** Sign in with your ChatGPT plan, use a Claude, OpenAI, Gemini or OpenRouter key, or point it at a local model.
- **It knows what you are reading.** Load a PDF, a slide deck, a Word file or a web page from the current tab, a link or a file. In the built-in reader, Margin follows the page you are on and the text you select, so "explain this" means something.
- **It can see the page.** For slides and figure-heavy pages, a picture of the page goes along with your question so the model can read diagrams and equations.
- **Answers point back to the source.** Page citations are buttons that jump the reader to that page. Math is typeset.

Everything runs in your browser. There is no Margin server: your documents stay on your machine and requests go straight from the extension to the model provider you chose.

## Install

Margin is not on the Chrome Web Store. Load it from this repository:

1. Download the repository (green **Code** button, then **Download ZIP**) and unzip it, or `git clone` it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension` folder.
4. Pin Margin from the puzzle-piece menu, then click its icon, or press **Alt+M**, to open the side panel.

There is no build step. It needs a recent Chrome (130 or later) or another Chromium browser that supports the side panel, such as Edge or Brave. Built-in voice relies on the browser's own speech service, which Google Chrome and Edge have; in other browsers use the API voice option.

## Connect a model

Open the side panel, then **Settings → Model**.

| Option | What you need | Notes |
| --- | --- | --- |
| **ChatGPT** | A ChatGPT account | **Continue with ChatGPT** signs you in and uses the usage included in your plan or credits. No API key. Uses OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc) flow for open-source apps, which is a preview: availability depends on your account and workspace. Covers chat only, so voice uses Chrome's built-in speech. |
| **Claude** | A [Claude Console](https://platform.claude.com/keys/api-keys) API key | Claude has no sign-in that lets a browser extension use a claude.ai subscription, so this needs an API key. API usage is billed by the Console, separately from claude.ai. Max, Ultra and Team plans include [monthly API credits](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers) you can claim. |
| **OpenAI API** | An [OpenAI API key](https://platform.openai.com/api-keys) | Pay as you go. Also unlocks the higher-quality API voice. |
| **OpenRouter** | An OpenRouter account | **Sign in with OpenRouter** creates a key for you in one click, or paste one. One account reaches models from every lab. |
| **Gemini** | A [Google AI Studio key](https://aistudio.google.com/apikey) | |
| **Custom / local** | An OpenAI-compatible endpoint | Ollama, LM Studio, vLLM, Groq, a company gateway. For Ollama, start it with `OLLAMA_ORIGINS="chrome-extension://*"` if requests are refused. |

Margin lists the models your account can use; pick one, or type a model ID. You can connect several providers and switch between them from the model name under the text box.

**Effort.** Next to the model name is an effort picker: how hard the model thinks before it answers. Higher levels are slower and use more of your usage. Where the provider publishes them (Claude, OpenRouter, and the ChatGPT model list), Margin offers exactly the levels the selected model supports and shows its default; elsewhere it offers the general list. If a model refuses a level, Margin answers at that model's default and tells you. The same picker, with an explanation, is under **Settings → Model**.

Claude defaults to Claude Opus 5.6, which requires your Console organization to keep the default 30-day data retention. Requests to current Claude models ask the API to fall back to another Claude model if a safety classifier declines a question.

## Load something to read

- **This tab.** Open a paper, article or PDF and click **Read it** in the bar at the top of the panel (or right-click the page → **Read this page with Margin**).
- **A link.** Click **+** and paste a URL. arXiv IDs (`1706.03762`), arXiv and OpenReview abstract pages, and Google Drive and Dropbox share links are turned into the file behind them. A paper's landing page is followed to its PDF.
- **A course page.** **Find PDFs and slides linked on this page** lists the files a schedule or reading list links to.
- **A file.** Choose or drop PDF, PPTX, DOCX, HTML or text files. Slide decks keep their speaker notes.

Files behind a login (a course site, a library proxy) load as long as you are signed in to that site in the same browser.

Everything you load goes into a library with its own conversation, so you can come back to it. **Settings → Export as Markdown** saves a conversation as notes.

### The reader

For PDFs, click **Open in the Margin reader** (or turn on *Open PDFs in the Margin reader* in Settings). Chrome's own PDF viewer does not tell extensions which page you are on; the reader does. With it:

- your question is sent with the page in view, and tagged with it in the conversation;
- text you select shows up as a chip above the text box, and **Ask about this** appears next to the selection;
- the **page image** chip sends a picture of the page (on by default for pages with little text, such as slides);
- citations like `p. 4` in an answer jump the reader there.

On web pages, select text and ask; the selection is included. Anywhere, including Chrome's PDF viewer, you can right-click selected text → **Ask Margin about…**.

Long documents (beyond about 40,000 words) are not sent whole: Margin sends the opening, the pages around where you are, and the pages most relevant to each question.

## Voice

Press **Talk** (or **Alt+V**). Margin listens; when you pause, it answers aloud, then listens again.

- **Interrupt** by tapping the circle or pressing Space. Turn on **Interrupt by talking** to cut in with your voice; use headphones for that, otherwise it can hear itself.
- **Esc** or **End** stops voice chat. The conversation is kept in writing.
- The microphone button in the text box dictates a single question without sending it.

Voice is a pipeline of speech-to-text, the chat model, and text-to-speech, which is why it works with every model. Two engines for each end, under **Settings → Voice**:

| | Chrome built-in (default) | API |
| --- | --- | --- |
| Cost | Free | Billed by the audio provider |
| Speech to text | Fast, shows words as you speak; weaker on technical terms. Audio is processed by your browser vendor's speech service. | Better on jargon. Uses an OpenAI-compatible `/audio/transcriptions` endpoint. |
| Text to speech | Your system's voices | More natural voices via `/audio/speech` |

API voice uses your OpenAI API key by default; you can point it at any compatible endpoint instead.

The first time, Chrome asks for microphone access in a small tab (it cannot show that prompt inside a side panel).

## Privacy and permissions

- **Stored only in this browser profile:** API keys and sign-in tokens (`chrome.storage.local`, not encrypted on disk), documents, their original files and conversations (IndexedDB). Removing the extension deletes all of it.
- **Sent to the model provider you selected:** your question, the conversation so far, the document text (or excerpts), and, when the chip is on, an image of the current page. Nothing is sent anywhere else, and Margin has no analytics.
- **Document text is treated as untrusted.** Model replies are sanitized before display, and the model is told not to follow instructions found inside a document.

| Permission | Why |
| --- | --- |
| Access to all sites | To read the page or download the file you ask it to, wherever it is, and to call the model endpoint you configure. Margin only reads a page when you ask. |
| `sidePanel`, `contextMenus`, `tabs`, `scripting` | The panel itself, the right-click entries, knowing which tab is active, and extracting a page's text. |
| `identity`, `webNavigation` | The OpenRouter and ChatGPT sign-in flows. |
| `storage`, `unlimitedStorage` | Keeping your library in the browser. |

## What has and has not been tested

`npm test` drives the extension in Chromium against a local mock of each service. It covers importing every format, the reader and page tracking, chat streaming through all three wire formats (OpenAI-compatible, the Claude SDK, the ChatGPT Responses flow), the ChatGPT sign-in, token refresh and sign-out, and the full voice loop with the API engines.

Not covered by the automated test, because they need real accounts or a real microphone: the live OpenAI, Anthropic, Google and OpenRouter services, and Chrome's built-in speech recognition. Please open an issue if one of those misbehaves for you.

## Development

```bash
npm install
npx playwright install chromium
npm test            # end-to-end test against the mock server
npm run vendor      # rebuild extension/vendor from node_modules
npm run screenshot  # regenerate docs/screenshot.png
```

```
extension/            load this folder in chrome://extensions
  sidepanel.*         the panel: conversation, library, settings, voice dock
  reader.*            PDF reader that reports the page and selection
  background.js       opens the panel, right-click menu, shortcuts
  src/providers.js    model providers behind one streaming interface
  src/chatgpt-auth.js Sign in with ChatGPT (PKCE, dynamic client registration)
  src/documents.js    importing and parsing PDF, PPTX, DOCX, web pages; retrieval
  src/voice.js        speech recognition, speech output, the conversation loop
  src/prompts.js      system prompt and per-question context
  src/markdown.js     sanitized Markdown and math rendering
  vendor/             third-party libraries (see below)
test/                 mock server, fixtures and the end-to-end test
scripts/              vendoring and screenshot scripts
```

To add a provider that speaks the OpenAI Chat Completions format, add an entry to `PROVIDERS` in `src/providers.js`.

## Third-party software

Margin ships with [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0), [KaTeX](https://github.com/KaTeX/KaTeX) (MIT), [marked](https://github.com/markedjs/marked) (MIT), [DOMPurify](https://github.com/cure53/DOMPurify) (Apache-2.0 or MPL-2.0), [Readability](https://github.com/mozilla/readability) (Apache-2.0) and the [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript) (MIT). Their licenses are in `extension/vendor`.

Margin is an independent project. It is not affiliated with or endorsed by OpenAI, Anthropic, Google or OpenRouter.

## License

[MIT](LICENSE)
