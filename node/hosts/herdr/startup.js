'use strict';
// The herdr plugin's startup hook and its "reconcile now" action (herdr-plugin/herdr-plugin.toml). The plugin is
// linked once for every herdr session on the computer, so each session's hooks and actions run this; each session
// has its own node (config file node.toml or node.<session>.toml, and its own state directory), and a session
// without a config file has no node: nothing happens.
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../../config');
const { startLoop } = require('../../start');
const { socketPathFor, nodeSession, configFor } = require('./cli');

// The node of the herdr server this runs in. replace=true (startup hook): herdr runs the hook once per server
// start, and a restarted or handed-off server keeps the same socket path, so a loop still alive is the previous
// server's: it is stopped and a fresh one started. replace=false (reconcile now): a live loop is left alone.
async function startSessionLoop({ replace, stopWaitMs }) {
  const session = nodeSession();
  const file = configFor(session);
  if (!fs.existsSync(file)) return { skipped: `no rostr node for herdr session "${session}" (${file} does not exist)` };
  const socket = path.resolve(socketPathFor(session));
  if (process.env.HERDR_SOCKET_PATH && path.resolve(process.env.HERDR_SOCKET_PATH) !== socket) {
    return { skipped: `herdr server ${process.env.HERDR_SOCKET_PATH} is not herdr session "${session}" (ROSTR_NODE_SESSION)` };
  }
  // The file says which session it serves; a file that serves another one must never be started for this session.
  const { host } = loadConfig(file);
  if (host.type !== 'herdr' || host.session !== session) {
    throw new Error(`${file} is not the config of herdr session "${session}": its [host] is ${host.type}${host.session ? ` session "${host.session}"` : ''}`);
  }
  return startLoop({ config: file, replace, stopWaitMs });
}

if (require.main === module) {
  startSessionLoop({ replace: true }).then((r) => {
    console.log(r.skipped ? `rostr: not starting: ${r.skipped}` : `rostr loop started (pid ${r.pid})`);
  }, (e) => { console.error(`rostr: ${e.message}`); process.exit(1); });
}

module.exports = { startSessionLoop };
