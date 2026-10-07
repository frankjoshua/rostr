'use strict';
// An agent's links (name → URL): the node fills them from its [links] templates for every pane with an agent, the
// server stores them with the instance and shows the bound instance's links on the agent. Both ends use these rules.
const LINK_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_LINKS = 8;
const PLACEHOLDERS = ['pane_id', 'herdr_name', 'session', 'workspace_id'];
const PLACEHOLDER_RE = /\{([^{}]*)\}/g;

const startsHttp = (v) => typeof v === 'string' && /^https?:\/\//.test(v);
const placeholdersIn = (template) => [...template.matchAll(PLACEHOLDER_RE)].map((m) => m[1]);
// Each value is URL-encoded; one the pane lacks (the herdr name of an exited agent) fills in empty.
const fillLink = (template, values) => template.replace(PLACEHOLDER_RE, (_, k) => encodeURIComponent(values[k] ?? ''));

module.exports = { LINK_NAME_RE, MAX_LINKS, PLACEHOLDERS, startsHttp, placeholdersIn, fillLink };
