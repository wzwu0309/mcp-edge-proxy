#!/usr/bin/env node
import http from 'node:http';
import { randomUUID } from 'node:crypto';

function createUpstream({ name, toolName, port }) {
  const sessions = new Set();

  const tool = {
    name: toolName,
    description: `Echo text through the ${name} demo upstream.`,
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Text to echo back.'
        }
      },
      required: ['text']
    }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    if (req.method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId) sessions.delete(sessionId);
      res.writeHead(202);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' });
      res.end();
      return;
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let message;
      try {
        message = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }

      const respond = (result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      };

      const respondError = (code, text) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id ?? null, error: { code, message: text } }));
      };

      if (message.method === 'initialize') {
        const sessionId = randomUUID();
        sessions.add(sessionId);
        res.setHeader('mcp-session-id', sessionId);
        respond({
          protocolVersion: message.params?.protocolVersion || '2025-03-26',
          capabilities: {
            tools: { listChanged: true }
          },
          serverInfo: {
            name,
            version: '0.1.0'
          }
        });
        return;
      }

      if (message.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (message.method === 'tools/list') {
        respond({ tools: [tool] });
        return;
      }

      if (message.method === 'tools/call') {
        if (message.params?.name !== toolName) {
          respondError(-32602, `unknown tool: ${message.params?.name}`);
          return;
        }
        const text = message.params?.arguments?.text ?? '';
        respond({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
              server: name,
              text,
              x_upstream_test: req.headers['x-upstream-test'] ?? null,
              authorization_present: Boolean(req.headers.authorization)
            })
            }
          ],
          isError: false
        });
        return;
      }

      respondError(-32601, `method not found: ${message.method}`);
    });
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`${name} demo MCP upstream listening on http://127.0.0.1:${port}/mcp`);
  });

  return server;
}

const servers = [
  createUpstream({ name: 'demo-alpha', toolName: 'echo_alpha', port: 39101 }),
  createUpstream({ name: 'demo-beta', toolName: 'echo_beta', port: 39102 })
];

function shutdown() {
  for (const server of servers) server.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
