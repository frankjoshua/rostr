'use strict';
// omp: `omp usage --json`, which covers every account signed in there, whichever provider it is of.
const { output, json } = require('./run');
const { isObject, obj, list, str, isAmount, iso, windowName, title } = require('./values');

function limitWindow(limit) {
  const amount = obj(limit.amount), w = obj(limit.window), scope = obj(limit.scope);
  const fraction = isAmount(amount.usedFraction) ? amount.usedFraction
    : isAmount(amount.used) && isAmount(amount.limit) && amount.limit > 0 ? amount.used / amount.limit : null;
  if (!str(limit.id) || fraction === null) return [];
  const tier = str(scope.tier), named = str(limit.label) ?? str(w.label) ?? str(limit.id);
  return [{
    id: str(limit.id), label: ((scope.shared === true || tier) && windowName(w.durationMs)) || named, tier: tier && title(tier),
    used_percent: fraction * 100, duration_ms: w.durationMs, resets_at: iso(w.resetsAt),
  }];
}

// Throws when it is not a usage report at all; a malformed entry in one is skipped.
function parse(answer) {
  if (!isObject(answer) || !Array.isArray(answer.reports)) throw new Error('its output has no usage reports');
  const account = (provider, who, state, fields) => ({
    provider, email: who.email, workspace: str(who.orgId) ?? str(who.accountId), credential: who.credentialId, state, observed_at: iso(answer.generatedAt), ...fields,
  });
  return [
    ...list(answer.reports).map((r) => {
      const who = obj(r.metadata), windows = list(r.limits).flatMap(limitWindow);
      return account(r.provider, who, windows.length ? 'ok' : 'unavailable', {
        plan: str(who.planType) ?? str(who.subscriptionPlan) ?? str(who.plan), // the name depends on the provider
        observed_at: iso(r.fetchedAt) ?? iso(answer.generatedAt), resets: obj(r.resetCredits).availableCount, windows,
      });
    }),
    ...list(answer.accountsWithoutUsage).map((who) => account(who.provider, who, 'unavailable')),
    ...list(answer.disabledCredentials).map((who) => account(who.provider, { credentialId: who.id, ...who }, 'signed_out')),
  ];
}

const read = async ({ argv, ...o }) => parse(json(await output([...argv, 'usage', '--json'], o)));

module.exports = { provider: null, command: ['omp'], read, parse };
