'use strict';
// An agent's tokens: herdr's display-only workspace metadata ({name: text}, merged across the plugins that reported
// it), relayed uninterpreted. herdr does not say which plugin wrote a token, so the node sets `source` to where it
// read it (WORKSPACE_SOURCE). The node sends them with each instance, the server stores them and shows the bound
// instance's on the agent. Both ends use these rules: a bad entry is dropped, never fails the report.
const TOKEN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_TOKENS = 16;
const MAX_SOURCE = 64;
const MAX_TEXT = 120;
const WORKSPACE_SOURCE = 'herdr-workspace';

const codePoints = (s) => [...s].length; // JSON Schema counts code points: a supplementary-plane glyph is one
const validToken = (t) => t !== null && typeof t === 'object'
  && typeof t.source === 'string' && codePoints(t.source) <= MAX_SOURCE
  && typeof t.name === 'string' && TOKEN_NAME_RE.test(t.name)
  && typeof t.text === 'string' && codePoints(t.text) <= MAX_TEXT;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Valid entries as {source, name, text}, sorted by (source, name), at most the first 16.
function cleanTokens(v) {
  if (!Array.isArray(v)) return [];
  return v.filter(validToken).map(({ source, name, text }) => ({ source, name, text }))
    .sort((a, b) => cmp(a.source, b.source) || cmp(a.name, b.name)).slice(0, MAX_TOKENS);
}

// herdr's workspace `tokens` ({name: text}) as clean tokens.
const workspaceTokens = (obj) => cleanTokens(obj && typeof obj === 'object' && !Array.isArray(obj)
  ? Object.entries(obj).map(([name, text]) => ({ source: WORKSPACE_SOURCE, name, text }))
  : []);

module.exports = { TOKEN_NAME_RE, MAX_TOKENS, MAX_TEXT, WORKSPACE_SOURCE, cleanTokens, workspaceTokens };
