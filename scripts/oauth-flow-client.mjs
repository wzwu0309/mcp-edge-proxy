#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const baseUrl = (process.env.MCPHUB_BASE_URL || 'http://127.0.0.1:39100').replace(/\/$/, '');
const username = process.env.MCPHUB_ADMIN_USERNAME || 'admin';
const password = process.env.MCPHUB_ADMIN_PASSWORD_FOR_SMOKE || 'oauth-smoke-password';
const redirectUri = 'http://127.0.0.1:39999/callback';
const resource = `${baseUrl}/mcp/demo`;

function assert(condition, message, details) {
  if (!condition) {
    const suffix = details === undefined ? '' : `\n${details}`;
    throw new Error(`${message}${suffix}`);
  }
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

async function readPayload(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { response, payload: await readPayload(response) };
}

function parseSseData(text) {
  if (!text.startsWith('event:')) return JSON.parse(text);
  const lines = text.split('\n').filter((line) => line.startsWith('data:'));
  return JSON.parse(lines.at(-1).slice(5).trim());
}

const login = await postJson(`${baseUrl}/api/auth/login`, { username, password });
assert(login.response.ok, 'dashboard login failed', JSON.stringify(login.payload));
assert(login.payload.token, 'dashboard login did not return a JWT');
const dashboardToken = login.payload.token;

const registration = await postJson(`${baseUrl}/oauth/register`, {
  client_name: 'mcp-edge-proxy-oauth-smoke',
  redirect_uris: [redirectUri],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none'
});
assert(registration.response.ok, 'dynamic client registration failed', JSON.stringify(registration.payload));
const clientId = registration.payload.client_id;
assert(clientId, 'dynamic client registration did not return client_id');

const verifier = base64url(randomBytes(48));
const challenge = createHash('sha256').update(verifier).digest('base64url');
const state = base64url(randomBytes(18));

const authorizeQuery = new URLSearchParams({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: redirectUri,
  scope: 'read write',
  state,
  resource,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  token: dashboardToken
});

const consent = await fetch(`${baseUrl}/oauth/authorize?${authorizeQuery}`, { redirect: 'manual' });
assert(consent.status === 200, `authorize consent expected HTTP 200, got ${consent.status}`, await consent.text());

const approvalBody = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: 'code',
  scope: 'read write',
  state,
  resource,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  token: dashboardToken,
  allow: 'true'
});

const approval = await fetch(`${baseUrl}/oauth/authorize`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: approvalBody,
  redirect: 'manual'
});
assert([302, 303].includes(approval.status), `authorize approval expected redirect, got ${approval.status}`, await approval.text());
const location = approval.headers.get('location');
assert(location, 'authorize approval did not return a Location header');
const redirect = new URL(location);
assert(redirect.searchParams.get('state') === state, 'authorization redirect state mismatch');
const code = redirect.searchParams.get('code');
assert(code, 'authorization redirect did not include code');

const tokenBody = new URLSearchParams({
  grant_type: 'authorization_code',
  client_id: clientId,
  code,
  redirect_uri: redirectUri,
  code_verifier: verifier
});
if (registration.payload.client_secret) {
  tokenBody.set('client_secret', registration.payload.client_secret);
}

const tokenResponse = await fetch(`${baseUrl}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: tokenBody
});
const tokenPayload = await readPayload(tokenResponse);
assert(tokenResponse.ok, 'authorization-code token exchange failed', JSON.stringify(tokenPayload));
assert(tokenPayload.access_token, 'token exchange did not return access_token');
assert(tokenPayload.refresh_token, 'token exchange did not return refresh_token');

const initialize = await fetch(`${baseUrl}/mcp/demo`, {
  method: 'POST',
  headers: {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: `Bearer ${tokenPayload.access_token}`
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'oauth-flow-smoke', version: '0.1.0' }
    }
  })
});
const initializePayload = parseSseData(await initialize.text());
assert(initialize.ok, 'OAuth access token could not initialize /mcp/demo', JSON.stringify(initializePayload));
assert(initializePayload.result?.serverInfo, 'initialize response did not include serverInfo');
const sessionId = initialize.headers.get('mcp-session-id');
assert(sessionId, 'OAuth initialize did not return mcp-session-id');

const initialized = await fetch(`${baseUrl}/mcp/demo`, {
  method: 'POST',
  headers: {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: `Bearer ${tokenPayload.access_token}`,
    'mcp-session-id': sessionId
  },
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
});
assert(initialized.status === 202, `notifications/initialized expected HTTP 202, got ${initialized.status}`);

const toolsResponse = await fetch(`${baseUrl}/mcp/demo`, {
  method: 'POST',
  headers: {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: `Bearer ${tokenPayload.access_token}`,
    'mcp-session-id': sessionId
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
});
const toolsPayload = parseSseData(await toolsResponse.text());
assert(toolsResponse.ok, 'OAuth bearer tools/list failed', JSON.stringify(toolsPayload));
const toolNames = (toolsPayload.result?.tools || []).map((tool) => tool.name).sort();
assert(
  toolNames.join(',') === 'demo-alpha-echo_alpha,notes-echo_beta',
  'unexpected composed tool list',
  toolNames.join(',')
);

const callResponse = await fetch(`${baseUrl}/mcp/demo`, {
  method: 'POST',
  headers: {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: `Bearer ${tokenPayload.access_token}`,
    'mcp-session-id': sessionId
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'demo-alpha-echo_alpha', arguments: { text: 'oauth-smoke' } }
  })
});
const callPayload = parseSseData(await callResponse.text());
assert(callResponse.ok, 'OAuth bearer tools/call failed', JSON.stringify(callPayload));
const upstreamEcho = JSON.parse(callPayload.result?.content?.[0]?.text || '{}');
assert(
  upstreamEcho.text === 'oauth-smoke',
  'tools/call result did not echo smoke text',
  JSON.stringify(callPayload)
);
assert(
  upstreamEcho.x_upstream_test === 'alpha-static',
  'static upstream header was not injected',
  JSON.stringify(callPayload)
);
assert(
  upstreamEcho.authorization_present === false,
  'downstream bearer token appears to have reached the demo upstream',
  JSON.stringify(callPayload)
);

const refreshBody = new URLSearchParams({
  grant_type: 'refresh_token',
  client_id: clientId,
  refresh_token: tokenPayload.refresh_token
});
if (registration.payload.client_secret) {
  refreshBody.set('client_secret', registration.payload.client_secret);
}
const refreshResponse = await fetch(`${baseUrl}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: refreshBody
});
const refreshPayload = await readPayload(refreshResponse);
assert(refreshResponse.ok, 'refresh-token grant failed', JSON.stringify(refreshPayload));
assert(refreshPayload.access_token, 'refresh-token grant did not return access_token');

if (process.env.OAUTH_SMOKE_TOKEN_FILE) {
  fs.writeFileSync(
    process.env.OAUTH_SMOKE_TOKEN_FILE,
    JSON.stringify(
      {
        client_id: clientId,
        client_secret: registration.payload.client_secret,
        access_token: refreshPayload.access_token,
        refresh_token: refreshPayload.refresh_token || tokenPayload.refresh_token
      },
      null,
      2
    ) + '\n'
  );
}

console.log('oauth smoke ok: DCR + PKCE authorization code + bearer MCP initialize/tools/call + refresh token');
