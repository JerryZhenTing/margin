// Chrome does not show the microphone prompt inside a side panel, so the panel
// opens this page once to ask. The permission then covers the whole extension.

const title = document.getElementById('title');
const text = document.getElementById('text');
const button = document.getElementById('ask');

async function ask() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    title.textContent = 'Microphone allowed';
    text.textContent = 'You can go back to Margin. This tab will close.';
    button.hidden = true;
    chrome.runtime.sendMessage({ type: 'mic-permission', granted: true }).catch(() => {});
    setTimeout(() => window.close(), 900);
  } catch (err) {
    title.textContent = 'Microphone is blocked';
    text.textContent =
      err.name === 'NotFoundError'
        ? 'No microphone was found. Plug one in and try again.'
        : 'Click the icon at the left of the address bar, set Microphone to Allow, then press the button again.';
    button.textContent = 'Try again';
  }
}

button.addEventListener('click', ask);
ask();
