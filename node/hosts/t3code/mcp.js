'use strict';
// A Model Context Protocol client, as much of it as reading a T3 Code environment needs: tool calls over
// Streamable HTTP. One POST per JSON-RPC message; the answer is JSON, or an event stream that carries it.
// The connection is opened on first use (`initialize`) and again when the server has forgotten the session.

const PROTOCOL_VERSION = '2025-06-18';

// code: 'unreachable' (no answer), 'unauthorized' (the credential is refused), 'http' (another HTTP status),
// 'rpc' (a JSON-RPC error; rpcCode), 'tool' (the tool ran and failed; failure: the server's own {code, message}
// when its text was one), 'protocol' (an answer that is not MCP).
class McpError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = 'McpError'; this.code = code; Object.assign(this, extra); }
}

// The JSON-RPC response with that id out of an event stream body (`data:` lines, events split by a blank line;
// notifications and requests from the server may come first).
function responseIn(stream, id) {
  for (const event of stream.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    let message;
    try { message = JSON.parse(data); } catch { continue; }
    if (message?.id === id && ('result' in message || 'error' in message)) return message;
  }
  return null;
}

// url: the MCP endpoint; token(): the bearer for this request (read each time: a new sign-in applies at once);
// clientInfo: {name, version}.
function mcpClient({ url, token, clientInfo, fetch = globalThis.fetch, timeoutMs = 20_000 }) {
  let session = null, ready = null, nextId = 0;

  async function post(message) {
    const bearer = token(); // its own failure (no sign-in) is not the server's
    let res;
    try {
      res = await fetch(url, {
        method: 'POST', body: JSON.stringify(message), signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${bearer}`,
          'mcp-protocol-version': PROTOCOL_VERSION, ...(session && { 'mcp-session-id': session }),
        },
      });
    } catch (e) {
      throw new McpError('unreachable', `${url} does not answer: ${e.cause?.code || e.cause?.message || e.message}`);
    }
    if (res.status === 401) throw new McpError('unauthorized', `${url} refuses this sign-in`);
    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      throw new McpError('http', `${url} answered HTTP ${res.status}`, { status: res.status });
    }
    return res;
  }

  async function request(method, params) {
    const id = ++nextId;
    const res = await post({ jsonrpc: '2.0', id, method, ...(params && { params }) });
    const given = res.headers.get('mcp-session-id');
    if (given) session = given;
    const text = await res.text();
    let message;
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) message = responseIn(text, id);
    else try { message = JSON.parse(text); } catch { message = null; }
    if (!message || message.id !== id) throw new McpError('protocol', `${url} sent no answer to ${method}`);
    if (message.error) throw new McpError('rpc', `${method}: ${message.error.message}`, { rpcCode: message.error.code });
    return message.result;
  }

  // Once per session; a failed attempt is tried again by the next call.
  const open = () => (ready ??= (async () => {
    const result = await request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo });
    await (await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).arrayBuffer();
    return result;
  })().catch((e) => { ready = null; session = null; throw e; }));

  // → the tool's structured result. A server that has forgotten the session (HTTP 404, as MCP says) is opened anew, once.
  async function call(tool, args = {}) {
    await open();
    let result;
    try { result = await request('tools/call', { name: tool, arguments: args }); } catch (e) {
      if (!(e.code === 'http' && e.status === 404)) throw e;
      ready = null; session = null;
      await open();
      result = await request('tools/call', { name: tool, arguments: args });
    }
    const text = result?.content?.find((part) => typeof part?.text === 'string')?.text ?? '';
    if (result?.isError) {
      let failure = null;
      try { const parsed = JSON.parse(text); if (typeof parsed?.code === 'string') failure = { code: parsed.code, message: String(parsed.message ?? '') }; } catch { /* plain text */ }
      throw new McpError('tool', `${tool}: ${failure?.message || text || 'the tool call failed'}`, { failure });
    }
    if (result?.structuredContent !== undefined) return result.structuredContent;
    try { return JSON.parse(text); } catch { throw new McpError('protocol', `${tool} answered without a result`); }
  }

  return { open, call };
}

module.exports = { mcpClient, McpError, responseIn };
