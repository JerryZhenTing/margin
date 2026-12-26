// Sign in with ChatGPT, open-source client flow.
// Reference: https://developers.openai.com/siwc (token-sharing-open-source).
//
// The flow is Authorization Code + PKCE with dynamic client registration:
// the first sign-in uses client_id=dynamic_agent_client and the callback
// returns the client ID issued for this user. Tokens let the extension call
// POST /v1/responses and GET /v1/models on the user's ChatGPT plan.
//
// OpenAI requires a loopback redirect (http://127.0.0.1:<port>/auth/callback).
// An extension cannot listen on a port, and does not need to: it watches the
// sign-in tab and reads the code off the redirect URL before the page loads.

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const REDIRECT_URI = 'http://127.0.0.1:1455/auth/callback';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const APP_NAME = 'Margin';
const STORE_KEY = 'chatgptAuth';
const LOCK = 'margin-chatgpt-auth';
const REFRESH_MARGIN_MS = 2 * 60 * 1000;

// Refresh failures that mean the saved session can never be renewed.
const DEAD_REFRESH_CODES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

export const USAGE_URL = 'https://chatgpt.com/settings/usage';

export class AuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AuthError';
    this.code = code; // 'cancelled' | 'denied' | 'signin-required' | 'no-plan' | undefined
  }
}

/** Endpoints. `chatgptEndpoints` in storage overrides them for local testing. */
export async function endpoints() {
  const { chatgptEndpoints: o = {} } = await chrome.storage.local.get('chatgptEndpoints');
  return {
    issuer: o.issuer || ISSUER,
    authorize: o.authorize || `${ISSUER}/api/accounts/authorize`,
    token: o.token || `${ISSUER}/api/accounts/oauth/token`,
    revoke: o.revoke || `${ISSUER}/api/accounts/oauth/revoke`,
    jwks: o.jwks || `${ISSUER}/.well-known/jwks.json`,
    api: o.api || RESOURCE,
  };
}

async function loadState() {
  const { [STORE_KEY]: state = {} } = await chrome.storage.local.get(STORE_KEY);
  if (!state.hostId) {
    // One opaque, stable ID per install. Not a credential.
    state.hostId = `urn:uuid:${crypto.randomUUID()}`;
    await chrome.storage.local.set({ [STORE_KEY]: state });
  }
  return state;
}

const saveState = (state) => chrome.storage.local.set({ [STORE_KEY]: state });

export async function status() {
  const s = await loadState();
  const scopes = s.scopes || [];
  return {
    signedIn: Boolean(s.accessToken && s.refreshToken),
    planEnabled: scopes.includes(PLAN_SCOPE),
    email: s.email || '',
    name: s.name || '',
    savedAccount: Boolean(s.clientId),
  };
}

// ------------------------------------------------------------------ helpers

function b64url(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(text) {
  const pad = text.length % 4 ? '='.repeat(4 - (text.length % 4)) : '';
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const randomToken = (bytes) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

async function sha256(text) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
}

async function postForm(url, fields) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    });
  } catch (err) {
    throw Object.assign(new Error(`Could not reach OpenAI sign-in (${err.message}).`), { transient: true });
  }
  const text = await res.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const code = typeof body.error === 'string' ? body.error : body.error?.code || body.code;
    const err = new Error(body.error_description || body.error?.message || code || `HTTP ${res.status}`);
    err.code = code;
    err.status = res.status;
    err.transient = res.status >= 500;
    throw err;
  }
  return body;
}

/** Verifies an OIDC ID token (RS256) against the issuer's published keys. */
async function verifyIdToken(jwt, { jwksUrl, issuer, audience, nonce }) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) throw new AuthError('Sign-in returned a malformed ID token.');
  const [h, p, s] = parts;
  const decode = (part) => JSON.parse(new TextDecoder().decode(b64urlDecode(part)));
  const header = decode(h);
  const claims = decode(p);
  if (header.alg !== 'RS256') throw new AuthError(`Unexpected ID token algorithm ${header.alg}.`);

  const res = await fetch(jwksUrl);
  if (!res.ok) throw new AuthError('Could not fetch OpenAI signing keys.');
  const { keys = [] } = await res.json();
  const jwk = keys.find((k) => k.kty === 'RSA' && (!header.kid || k.kid === header.kid));
  if (!jwk) throw new AuthError('ID token was signed with an unknown key.');
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlDecode(s),
    new TextEncoder().encode(`${h}.${p}`),
  );
  if (!valid) throw new AuthError('ID token signature is not valid.');

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== issuer) throw new AuthError('ID token came from an unexpected issuer.');
  if (!audiences.includes(audience)) throw new AuthError('ID token was issued for a different app.');
  if (!claims.exp || claims.exp * 1000 < Date.now() - 60_000) throw new AuthError('ID token has expired.');
  if (claims.nonce !== nonce) throw new AuthError('ID token does not belong to this sign-in attempt.');
  if (!claims.sub) throw new AuthError('ID token has no subject.');
  return claims;
}

/**
 * Opens the authorization page in a tab and resolves with the loopback
 * redirect URL as soon as any tab starts navigating to it.
 */
function authorizeInTab(authUrl, state) {
  return new Promise((resolve, reject) => {
    let tabId = null;
    let settled = false;

    const isOurs = (url) => {
      if (typeof url !== 'string' || !url.startsWith(REDIRECT_URI)) return false;
      try {
        return new URL(url).searchParams.get('state') === state;
      } catch {
        return false;
      }
    };
    const settle = (fn, value, closeTab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.webNavigation.onBeforeNavigate.removeListener(onNav);
      chrome.webNavigation.onCommitted.removeListener(onNav);
      chrome.webNavigation.onErrorOccurred.removeListener(onNav);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (closeTab != null) chrome.tabs.remove(closeTab).catch(() => {});
      fn(value);
    };
    const onNav = (d) => {
      if (d.frameId === 0 && isOurs(d.url)) settle(resolve, d.url, d.tabId);
    };
    const onUpdated = (id, info, tab) => {
      const url = info.url || tab?.pendingUrl;
      if (isOurs(url)) settle(resolve, url, id);
    };
    const onRemoved = (id) => {
      if (id === tabId) settle(reject, new AuthError('Sign-in was cancelled.', 'cancelled'));
    };
    const timer = setTimeout(
      () => settle(reject, new AuthError('Sign-in timed out. Try again.', 'cancelled'), tabId),
      10 * 60 * 1000,
    );

    chrome.webNavigation.onBeforeNavigate.addListener(onNav);
    chrome.webNavigation.onCommitted.addListener(onNav);
    chrome.webNavigation.onErrorOccurred.addListener(onNav);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.create({ url: authUrl, active: true }).then(
      (tab) => {
        tabId = tab.id;
      },
      (err) => settle(reject, err),
    );
  });
}

// ------------------------------------------------------------------ sign-in

/**
 * Runs the sign-in flow. With a saved registration it reauthorizes the same
 * account; `newAccount: true` registers a fresh client instead.
 */
export async function signIn({ newAccount = false } = {}) {
  const ep = await endpoints();
  const saved = await loadState();
  const returning = !newAccount && saved.clientId ? saved : null;

  const state = randomToken(24);
  const nonce = randomToken(24);
  const verifier = randomToken(48);
  const challenge = b64url(await sha256(verifier));

  const query = new URLSearchParams({
    response_type: 'code',
    client_id: returning ? returning.clientId : 'dynamic_agent_client',
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ext_agent_host_id: saved.hostId,
  });
  if (returning) {
    if (returning.idToken) query.set('id_token_hint', returning.idToken);
    if (returning.email) query.set('login_hint', returning.email);
  } else {
    query.set('agent_name_hint', APP_NAME);
  }

  const callback = new URL(await authorizeInTab(`${ep.authorize}?${query}`, state));
  const params = callback.searchParams;
  if (params.get('error')) {
    const denied = params.get('error') === 'access_denied';
    throw new AuthError(
      denied ? 'Sign-in was declined, so nothing was connected.' : `Sign-in failed: ${params.get('error')}`,
      denied ? 'denied' : undefined,
    );
  }
  const code = params.get('code');
  if (!code) throw new AuthError('Sign-in did not return an authorization code.');

  const returnedClient = params.get('client_id');
  let clientId;
  if (returning) {
    if (returnedClient && returnedClient !== returning.clientId) {
      throw new AuthError('Sign-in returned a different app registration. Nothing was changed.');
    }
    clientId = returning.clientId;
  } else {
    if (!returnedClient || returnedClient === 'dynamic_agent_client') {
      throw new AuthError('Registration did not complete. Try signing in again.');
    }
    clientId = returnedClient;
  }

  let tokens;
  try {
    tokens = await postForm(ep.token, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      resource: RESOURCE,
    });
  } catch (err) {
    throw new AuthError(`Could not finish sign-in: ${err.message}`);
  }

  const claims = await verifyIdToken(tokens.id_token, {
    jwksUrl: ep.jwks,
    issuer: ep.issuer,
    audience: clientId,
    nonce,
  });
  if (returning?.subject && claims.sub !== returning.subject) {
    throw new AuthError(
      'That is a different ChatGPT account from the one saved here. Choose "Use a different account" to switch.',
    );
  }

  const scopes = String(tokens.scope || '').split(/\s+/).filter(Boolean);
  await saveState({
    hostId: saved.hostId,
    clientId,
    subject: claims.sub,
    email: claims.email || '',
    name: claims.name || '',
    idToken: tokens.id_token,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
    scopes,
    savedAt: new Date().toISOString(),
  });
  return status();
}

/**
 * Returns a valid access token, refreshing it when it is close to expiry.
 * Refresh tokens rotate, so refreshes are serialized across every open panel.
 */
export function getAccessToken() {
  return navigator.locks.request(LOCK, async () => {
    const s = await loadState();
    if (!s.accessToken || !s.refreshToken) {
      throw new AuthError('Sign in with ChatGPT to continue.', 'signin-required');
    }
    if (!(s.scopes || []).includes(PLAN_SCOPE)) {
      throw new AuthError(
        'This ChatGPT sign-in does not allow plan usage. Sign in again and allow it, or use an API key.',
        'no-plan',
      );
    }
    if (Date.now() < (s.expiresAt || 0) - REFRESH_MARGIN_MS) return s.accessToken;

    const ep = await endpoints();
    let tokens;
    try {
      tokens = await postForm(ep.token, {
        grant_type: 'refresh_token',
        client_id: s.clientId,
        refresh_token: s.refreshToken,
        resource: RESOURCE,
      });
    } catch (err) {
      if (DEAD_REFRESH_CODES.has(err.code)) {
        await saveState({ ...s, accessToken: '', refreshToken: '', expiresAt: 0 });
        throw new AuthError('Your ChatGPT session ended. Sign in again to continue.', 'signin-required');
      }
      throw err; // network trouble or 5xx: keep credentials and let the caller retry
    }
    const next = {
      ...s,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || s.refreshToken,
      idToken: tokens.id_token || s.idToken,
      expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
      scopes: tokens.scope ? String(tokens.scope).split(/\s+/).filter(Boolean) : s.scopes,
    };
    await saveState(next);
    return next.accessToken;
  });
}

/** Drops the local session after the API reports it is no longer valid. */
export function invalidateSession() {
  return navigator.locks.request(LOCK, async () => {
    const s = await loadState();
    await saveState({ ...s, accessToken: '', refreshToken: '', expiresAt: 0 });
  });
}

/**
 * Signs out: revokes the renewable session, then clears tokens. The issued
 * client ID and host ID are kept so a later sign-in reuses the registration.
 * Resolves with whether OpenAI confirmed the revocation.
 */
export function signOut() {
  return navigator.locks.request(LOCK, async () => {
    const s = await loadState();
    let revoked = false;
    if (s.refreshToken && s.clientId) {
      const ep = await endpoints();
      for (let attempt = 0; attempt < 3 && !revoked; attempt++) {
        try {
          await postForm(ep.revoke, {
            token: s.refreshToken,
            token_type_hint: 'refresh_token',
            client_id: s.clientId,
          });
          revoked = true;
        } catch (err) {
          if (!err.transient) break;
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        }
      }
    }
    await saveState({
      hostId: s.hostId,
      clientId: s.clientId,
      subject: s.subject,
      email: s.email,
      name: s.name,
      scopes: [],
    });
    return { revoked };
  });
}
