'use strict';
// An agent's tokens: herdr's display-only metadata ({name: text}, merged across the plugins that reported it) of its
// pane's workspace and of the pane itself, relayed uninterpreted. herdr does not say which plugin wrote a token, so the
// node sets `source` to where it read it (WORKSPACE_SOURCE, PANE_SOURCE). The node sends them with each instance, the server stores them and shows the bound
// instance's on the agent. Both ends use these rules: a bad entry is dropped, never fails the report.
const TOKEN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_PER_SOURCE = 16;
const MAX_TOKENS = 32; // two sources
const MAX_SOURCE = 64;
const MAX_TEXT = 120;
const WORKSPACE_SOURCE = 'herdr-workspace';
const PANE_SOURCE = 'herdr-pane';

const codePoints = (s) => [...s].length; // JSON Schema counts code points: a supplementary-plane glyph is one
const validToken = (t) => t !== null && typeof t === 'object'
  && typeof t.source === 'string' && codePoints(t.source) <= MAX_SOURCE
  && typeof t.name === 'string' && TOKEN_NAME_RE.test(t.name)
  && typeof t.text === 'string' && codePoints(t.text) <= MAX_TEXT;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Valid entries as {source, name, text}, sorted by (source, name): the first 16 by name of each source, at most 32.
function cleanTokens(v) {
  if (!Array.isArray(v)) return [];
  const perSource = new Map();
  return v.filter(validToken).map(({ source, name, text }) => ({ source, name, text }))
    .sort((a, b) => cmp(a.source, b.source) || cmp(a.name, b.name))
    .filter((t) => { const n = (perSource.get(t.source) ?? 0) + 1; perSource.set(t.source, n); return n <= MAX_PER_SOURCE; })
    .slice(0, MAX_TOKENS);
}

// herdr's `tokens` ({name: text}) of a workspace or pane as clean tokens of that source.
const herdrTokens = (obj, source) => cleanTokens(obj && typeof obj === 'object' && !Array.isArray(obj)
  ? Object.entries(obj).map(([name, text]) => ({ source, name, text }))
  : []);
const workspaceTokens = (obj) => herdrTokens(obj, WORKSPACE_SOURCE);
const paneTokens = (obj) => herdrTokens(obj, PANE_SOURCE);

module.exports = { TOKEN_NAME_RE, MAX_PER_SOURCE, MAX_TOKENS, MAX_TEXT, WORKSPACE_SOURCE, PANE_SOURCE, cleanTokens, workspaceTokens, paneTokens };
