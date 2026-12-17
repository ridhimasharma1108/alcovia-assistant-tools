import http from 'node:http';
import { ToolError } from './auth.js';
import { TOOL_DEFINITIONS, executeTool } from './tools.js';

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    throw new ToolError('invalid_request', 'Request body cannot be empty.');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ToolError('invalid_request', 'Request body must be valid JSON.');
  }
}

export function createApp(store) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/tools') {
        return sendJson(res, 200, { tools: TOOL_DEFINITIONS });
      }

      if (req.method === 'POST' && pathname === '/reset') {
        store.reset();
        return sendJson(res, 200, { ok: true, data: { reset: true } });
      }

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, now: store.nowIso });
      }

      if (req.method === 'POST' && pathname.startsWith('/tools/')) {
        const toolName = decodeURIComponent(pathname.slice('/tools/'.length));
        if (!toolName || toolName.includes('/')) {
          return sendJson(res, 404, {
            ok: false,
            error: { code: 'not_found', message: `Unknown route '${pathname}'.` },
          });
        }
        const body = await readJsonBody(req);
        try {
          const data = executeTool(store, toolName, body);
          return sendJson(res, 200, { ok: true, data });
        } catch (err) {
          if (err instanceof ToolError) {
            const status = toolName && err.message.startsWith('Unknown tool') ? 404 : 200;
            return sendJson(res, status, {
              ok: false,
              error: { code: err.code, message: err.message },
            });
          }
          throw err;
        }
      }

      return sendJson(res, 404, {
        ok: false,
        error: { code: 'not_found', message: `Route '${req.method} ${pathname}' not found.` },
      });
    } catch (err) {
      if (err instanceof ToolError) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
      }
      return sendJson(res, 500, {
        ok: false,
        error: { code: 'invalid_request', message: 'Internal server error.' },
      });
    }
  });
}
