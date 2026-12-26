// OpenRouter one-click sign-in (OAuth PKCE).
// Reference: https://openrouter.ai/docs/guides/overview/auth/oauth
// The user approves in an OpenRouter window and the extension receives an API
// key they control and can revoke from their OpenRouter account.

function b64url(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signInWithOpenRouter() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const query = new URLSearchParams({
    callback_url: chrome.identity.getRedirectURL('openrouter'),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    key_label: 'Margin (Chrome extension)',
    state,
  });

  let redirect;
  try {
    redirect = await chrome.identity.launchWebAuthFlow({
      url: `https://openrouter.ai/auth?${query}`,
      interactive: true,
    });
  } catch {
    throw new Error('OpenRouter sign-in was cancelled.');
  }
  const params = new URL(redirect).searchParams;
  const code = params.get('code');
  if (!code) throw new Error('OpenRouter did not return a code.');
  if (params.get('state') && params.get('state') !== state) {
    throw new Error('OpenRouter response did not match this sign-in attempt.');
  }

  const res = await fetch('https://openrouter.ai/api/v1/auth/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.key) {
    throw new Error(body.error?.message || `OpenRouter key exchange failed (HTTP ${res.status}).`);
  }
  return body.key;
}
