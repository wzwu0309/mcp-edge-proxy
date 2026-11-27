#!/usr/bin/env node
import fs from 'node:fs';

const baseUrl = (process.env.MCPHUB_BASE_URL || 'http://127.0.0.1:39100').replace(/\/$/, '');
const tokenFile = process.env.OAUTH_SMOKE_TOKEN_FILE || 'data/oauth-smoke-token.json';

function assert(condition, message, details) {
  if (!condition) {
    const suffix = details === undefined ? '' : `\n${details}`;
    throw new Error(`${message}${suffix}`);
  }
}

async function readPayload(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const stored = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
const body = new URLSearchParams({
  grant_type: 'refresh_token',
  client_id: stored.client_id,
  refresh_token: stored.refresh_token
});
if (stored.client_secret) body.set('client_secret', stored.client_secret);

const response = await fetch(`${baseUrl}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body
});
const payload = await readPayload(response);
assert(response.ok, 'refresh after MCPHub restart failed', JSON.stringify(payload));
assert(payload.access_token, 'refresh after restart did not return access_token');

const initialize = await fetch(`${baseUrl}/mcp/demo`, {
  method: 'POST',
  headers: {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: `Bearer ${payload.access_token}`
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'oauth-restart-smoke', version: '0.1.0' }
    }
  })
});
assert(initialize.ok, 'refreshed access token could not initialize /mcp/demo after restart');

if (payload.refresh_token) {
  stored.refresh_token = payload.refresh_token;
}
stored.access_token = payload.access_token;
fs.writeFileSync(tokenFile, JSON.stringify(stored, null, 2) + '\n');
console.log('oauth restart smoke ok: refresh token survived MCPHub restart and refreshed token can initialize MCP');
