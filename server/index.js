'use strict';
const fs = require('node:fs');
const { openDb } = require('./db');
const { createModel } = require('./model');
const { createApp } = require('./app');
const { attachNodeHub } = require('./ws');
const { resolvePrincipal } = require('./auth');

const DAY_MS = 86_400_000;
const SWEEP_MS = 30_000;

// ROSTR_SPACES="personal:Personal,work:Work Team" → [{slug, name}]
function parseSpaces(text = '') {
  return text.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [slug, ...name] = s.split(':');
    return { slug: slug.trim(), name: name.join(':').trim() || slug.trim() };
  });
}

// The database holds every agent's folder, session and channel settings: readable by its owner only.
function openOwnDb() {
  const file = process.env.ROSTR_DB || 'rostr.db';
  process.umask(0o077);
  try { fs.chmodSync(file, 0o600); } catch { /* not there yet, or not ours to change */ }
  return openDb(file);
}

function init(args) {
  const i = args.indexOf('--owner');
  const owner = i >= 0 ? args[i + 1] : null;
  const spaces = parseSpaces(process.env.ROSTR_SPACES);
  if (!owner || !spaces.length) {
    // A server without a space can hold no agent, and init runs once.
    console.error('usage: ROSTR_DB=… ROSTR_SPACES=slug:Name,… node server/index.js init --owner <name>   (at least one space)');
    process.exit(2);
  }
  const model = createModel(openOwnDb());
  try {
    console.log(JSON.stringify(model.init({ owner, spaces })));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

function days(name, fallback) {
  const n = Number(process.env[name] || fallback);
  if (Number.isFinite(n) && n > 0) return n;
  console.error(`${name} must be a number of days above 0, not ${JSON.stringify(process.env[name])}`);
  return process.exit(2);
}

function serve() {
  const eventDays = days('ROSTR_EVENT_RETENTION_DAYS', 90);
  const usageDays = days('ROSTR_USAGE_RETENTION_DAYS', 400);
  const db = openOwnDb();
  const model = createModel(db);
  model.resetConnections();
  const opts = {
    corsOrigins: (process.env.ROSTR_CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    healthDetail: process.env.ROSTR_HEALTH_DETAIL !== '0',
  };
  const server = createApp({ db, model, opts });
  const hub = attachNodeHub(server, { model, auth: (req) => resolvePrincipal(req, db) });
  const prune = () => { model.pruneEvents(eventDays); model.pruneUsage(usageDays); };
  prune();
  setInterval(prune, DAY_MS).unref();               // ponytail: "nightly" = every 24 h from start
  setInterval(() => model.sweepNodes(), SWEEP_MS).unref();
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 8787);
  server.listen(port, host, () => console.log(`rostr listening on :${server.address().port}`));
  // The same API on a second port where the Tailscale-User-Login header identifies callers. Whatever reaches it can
  // claim any login, so it listens on loopback unless ROSTR_TAILSCALE_HOST says otherwise (the container image sets
  // 0.0.0.0 and compose publishes the port on the host's 127.0.0.1 only): `tailscale serve` on this host fronts it.
  const tailscalePort = process.env.ROSTR_TAILSCALE_PORT;
  const tailscaleHost = process.env.ROSTR_TAILSCALE_HOST || '127.0.0.1';
  const tailnet = tailscalePort ? createApp({ db, model, opts: { ...opts, tailscale: true } }) : null;
  tailnet?.listen(Number(tailscalePort), tailscaleHost, () => console.log(`rostr listening for tailscale serve on ${tailscaleHost}:${tailnet.address().port}`));
  const stop = () => {
    hub.close();
    tailnet?.closeAllConnections(); tailnet?.close();
    server.closeAllConnections(); server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'init') init(args);
  else if (!cmd || cmd === 'serve') serve();
  else { console.error(`unknown command ${cmd}; use init or serve`); process.exit(2); }
}

module.exports = { parseSpaces };
