// Minimal OAuth 2.1 authorization server for the MCP connector, so Claude
// (claude.ai custom connectors, Claude Code, Claude Desktop) can sign in as a
// TimeTracker user. Supports exactly what MCP clients need:
//   - discovery: RFC 9728 protected-resource metadata, RFC 8414 server metadata
//   - RFC 7591 dynamic client registration
//   - authorization code grant with PKCE (S256 only) and a password login page
//   - rotating refresh tokens
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const User = require('../models/User');
const { OAuthClient, OAuthCode, OAuthToken } = require('../models/OAuth');
const asyncHandler = require('../utils/asyncHandler');

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 60 * 60; // 1 hour
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const SCOPE = 'timesheet';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const safeEqual = (a, b) => {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};

// Public base URL of this API. Set PUBLIC_API_URL if the service sits behind a
// custom domain; Render provides RENDER_EXTERNAL_URL; otherwise use the request.
const baseUrl = (req) =>
  (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`)
    .replace(/\/+$/, '');

const resourceMetadataUrl = (req) => `${baseUrl(req)}/.well-known/oauth-protected-resource/mcp`;

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Redirect URIs must be https, or http on a loopback host (desktop/CLI clients).
const isAllowedRedirectUri = (uri) => {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
};

const oauthError = (res, status, error, description) =>
  res.status(status).json({ error, error_description: description });

const router = express.Router();
const formBody = express.urlencoded({ extended: false });

// Brute-force protection for the password form.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many sign-in attempts. Please try again later.',
});

// ---------------------------------------------------------------- discovery

const protectedResourceMetadata = (req, res) => {
  res.json({
    resource: `${baseUrl(req)}/mcp`,
    authorization_servers: [baseUrl(req)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'TimeTracker',
  });
};
router.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);
router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);

router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [SCOPE],
  });
});

// ---------------------------------------------------- client registration

router.post('/oauth/register', express.json(), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(isAllowedRedirectUri)) {
    return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be https (or http on localhost) URLs');
  }

  const requestedMethod = body.token_endpoint_auth_method || 'none';
  const authMethod = ['client_secret_post', 'client_secret_basic'].includes(requestedMethod) ? requestedMethod : 'none';
  const clientId = randomToken();
  const clientSecret = authMethod === 'none' ? undefined : randomToken();
  const clientName = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : undefined;

  await OAuthClient.create({
    clientId,
    clientSecretHash: clientSecret ? sha256(clientSecret) : undefined,
    clientName,
    redirectUris,
    tokenEndpointAuthMethod: authMethod,
  });

  res.status(201).json({
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
  });
}));

// ------------------------------------------------------------ authorize

// Parameters carried from the GET (Claude's redirect) to the POST (login form).
const AUTH_PARAMS = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];

const renderPage = (res, { title, body, redirectUri, status = 200 }) => {
  // form-action must allow the post-login redirect back to the client, or
  // browsers block the redirect that follows the form submission.
  let formAction = "'self'";
  if (redirectUri) {
    try {
      formAction += ` ${new URL(redirectUri).origin}`;
    } catch { /* ignore */ }
  }
  res.set('Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`);
  res.set('Cache-Control', 'no-store');
  res.status(status).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · TimeTracker</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#f6f3ec;color:#1f1d1a;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
  main{background:#fff;border:1px solid #e2ddd2;border-radius:12px;padding:28px;max-width:380px;width:100%;box-shadow:0 2px 10px rgba(0,0,0,.05)}
  h1{font-size:1.3rem;margin:0 0 6px} p{color:#5b564d;line-height:1.45;margin:0 0 18px}
  label{display:block;font-size:.9rem;font-weight:600;margin:12px 0 4px}
  input[type=email],input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfc8ba;border-radius:8px;font-size:1rem}
  .row{display:flex;gap:10px;margin-top:20px} button{flex:1;padding:11px;border-radius:8px;font-size:1rem;cursor:pointer;border:1px solid #1f1d1a}
  .primary{background:#1f1d1a;color:#fff} .secondary{background:#fff;color:#1f1d1a}
  .error{background:#fdecea;color:#8a1c12;border-radius:8px;padding:10px;margin-bottom:12px;font-size:.9rem}
</style></head><body><main>${body}</main></body></html>`);
};

// Validate the request's client and redirect URI. Until both check out, errors
// are shown on the page: redirecting to an unverified URI would be an open redirect.
const loadAuthRequest = async (params) => {
  const client = params.client_id ? await OAuthClient.findOne({ clientId: String(params.client_id) }) : null;
  if (!client) return { fatal: 'This app is not registered with TimeTracker. Remove the connector and add it again.' };
  if (!params.redirect_uri || !client.redirectUris.includes(String(params.redirect_uri))) {
    return { fatal: 'The redirect address does not match the one this app registered.' };
  }
  return { client };
};

const redirectWithError = (res, redirectUri, state, error, description) => {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  if (description) url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  res.redirect(302, url.toString());
};

const loginForm = (res, client, params, error) => {
  const hidden = AUTH_PARAMS
    .filter((k) => params[k] !== undefined)
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k])}">`)
    .join('');
  const appName = client.clientName || 'An app';
  renderPage(res, {
    title: 'Sign in',
    redirectUri: params.redirect_uri,
    status: error ? 401 : 200,
    body: `<h1>Connect to TimeTracker</h1>
<p><strong>${escapeHtml(appName)}</strong> wants to view your employers and shifts and log, edit and delete shifts for you.</p>
${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
<form method="post" action="/oauth/authorize">${hidden}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(params.email || '')}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button class="secondary" type="submit" name="action" value="deny">Cancel</button>
<button class="primary" type="submit" name="action" value="allow">Allow</button></div>
</form>`,
  });
};

const checkPkceParams = (params) => {
  if (params.response_type !== undefined && params.response_type !== 'code') return 'response_type must be code';
  if (!params.code_challenge) return 'code_challenge is required (PKCE)';
  if ((params.code_challenge_method || 'plain') !== 'S256') return 'code_challenge_method must be S256';
  return null;
};

router.get('/oauth/authorize', asyncHandler(async (req, res) => {
  const params = req.query;
  const { client, fatal } = await loadAuthRequest(params);
  if (fatal) return renderPage(res, { title: 'Error', status: 400, body: `<h1>Can't connect</h1><p>${escapeHtml(fatal)}</p>` });

  const pkceError = checkPkceParams(params);
  if (pkceError) return redirectWithError(res, params.redirect_uri, params.state, 'invalid_request', pkceError);

  loginForm(res, client, params);
}));

router.post('/oauth/authorize', loginLimiter, formBody, asyncHandler(async (req, res) => {
  const params = req.body || {};
  const { client, fatal } = await loadAuthRequest(params);
  if (fatal) return renderPage(res, { title: 'Error', status: 400, body: `<h1>Can't connect</h1><p>${escapeHtml(fatal)}</p>` });

  const pkceError = checkPkceParams(params);
  if (pkceError) return redirectWithError(res, params.redirect_uri, params.state, 'invalid_request', pkceError);

  if (params.action !== 'allow') {
    return redirectWithError(res, params.redirect_uri, params.state, 'access_denied', 'The user cancelled sign-in');
  }

  const email = typeof params.email === 'string' ? params.email.trim().toLowerCase() : '';
  const password = typeof params.password === 'string' ? params.password : '';
  const user = email ? await User.findOne({ email }) : null;
  if (!user || !(await user.matchPassword(password))) {
    return loginForm(res, client, { ...params, password: undefined }, 'Wrong email or password.');
  }

  const code = randomToken();
  await OAuthCode.create({
    codeHash: sha256(code),
    clientId: client.clientId,
    user: user._id,
    redirectUri: params.redirect_uri,
    codeChallenge: params.code_challenge,
    scope: SCOPE,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });

  const url = new URL(params.redirect_uri);
  url.searchParams.set('code', code);
  if (params.state) url.searchParams.set('state', params.state);
  res.redirect(302, url.toString());
}));

// ---------------------------------------------------------------- token

// Identify the client from client_secret_basic, client_secret_post or none.
const authenticateClient = async (req) => {
  let clientId = req.body.client_id;
  let clientSecret = req.body.client_secret;
  const header = req.headers.authorization || '';
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString();
    const idx = decoded.indexOf(':');
    if (idx >= 0) {
      clientId = decodeURIComponent(decoded.slice(0, idx));
      clientSecret = decodeURIComponent(decoded.slice(idx + 1));
    }
  }
  if (!clientId) return null;
  const client = await OAuthClient.findOne({ clientId: String(clientId) });
  if (!client) return null;
  if (client.clientSecretHash) {
    if (!clientSecret || !safeEqual(sha256(String(clientSecret)), client.clientSecretHash)) return null;
  }
  return client;
};

const issueTokens = async (res, { clientId, userId, scope }) => {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  await OAuthToken.create({
    accessHash: sha256(accessToken),
    refreshHash: sha256(refreshToken),
    clientId,
    user: userId,
    scope,
    accessExpiresAt: new Date(Date.now() + ACCESS_TTL_S * 1000),
    refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS),
  });
  res.set('Cache-Control', 'no-store');
  res.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: refreshToken,
    scope,
  });
};

router.post('/oauth/token', formBody, express.json(), asyncHandler(async (req, res) => {
  req.body = req.body || {};
  const client = await authenticateClient(req);
  if (!client) return oauthError(res, 401, 'invalid_client', 'Unknown client or bad client credentials');

  const grantType = req.body.grant_type;

  if (grantType === 'authorization_code') {
    const { code, redirect_uri: redirectUri, code_verifier: verifier } = req.body;
    if (!code || !verifier) return oauthError(res, 400, 'invalid_request', 'code and code_verifier are required');

    // Single use: remove the code as we read it.
    const record = await OAuthCode.findOneAndDelete({ codeHash: sha256(String(code)) });
    if (!record || record.expiresAt < new Date() || record.clientId !== client.clientId) {
      return oauthError(res, 400, 'invalid_grant', 'The code is invalid or has expired');
    }
    if (redirectUri && redirectUri !== record.redirectUri) {
      return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match');
    }
    const challenge = crypto.createHash('sha256').update(String(verifier)).digest('base64url');
    if (!safeEqual(challenge, record.codeChallenge)) {
      return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
    }
    return issueTokens(res, { clientId: client.clientId, userId: record.user, scope: record.scope });
  }

  if (grantType === 'refresh_token') {
    const refreshToken = req.body.refresh_token;
    if (!refreshToken) return oauthError(res, 400, 'invalid_request', 'refresh_token is required');
    // Rotate: the old pair stops working as soon as it is used.
    const record = await OAuthToken.findOneAndDelete({ refreshHash: sha256(String(refreshToken)) });
    if (!record || record.refreshExpiresAt < new Date() || record.clientId !== client.clientId) {
      return oauthError(res, 400, 'invalid_grant', 'The refresh token is invalid or has expired');
    }
    if (!(await User.exists({ _id: record.user }))) {
      return oauthError(res, 400, 'invalid_grant', 'The user no longer exists');
    }
    return issueTokens(res, { clientId: client.clientId, userId: record.user, scope: record.scope });
  }

  return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
}));

// ------------------------------------------------------- bearer middleware

// Protects /mcp. On failure it points the client at the resource metadata so
// it can start the OAuth flow (MCP authorization spec).
const requireMcpAuth = async (req, res, next) => {
  const fail = (description) => {
    res.set('WWW-Authenticate',
      `Bearer resource_metadata="${resourceMetadataUrl(req)}"` +
      (description ? `, error="invalid_token", error_description="${description}"` : ''));
    res.status(401).json({ error: 'invalid_token', error_description: description || 'Authorization required' });
  };

  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return fail();
  const record = await OAuthToken.findOne({ accessHash: sha256(header.slice(7).trim()) });
  if (!record || record.accessExpiresAt < new Date()) return fail('The access token is invalid or has expired');

  const user = await User.findById(record.user).select('-password');
  if (!user) return fail('The user no longer exists');
  req.mcpUser = user;
  next();
};

module.exports = { oauthRouter: router, requireMcpAuth };
