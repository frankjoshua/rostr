# Monitoring

rostr sends no alerts. Point your monitoring at `GET /health`, which answers HTTP 200 with
`{"status":"ok"|"degraded"|"critical","issues":[{reason, node, agent, …}]}`:

| status | when |
|---|---|
| `ok` | nothing below |
| `degraded` | an enabled agent missing for > 5 min, a conflict, a node disconnected or silent for 90 s (`stale`), a launch refused in the last hour, a configured channel of a running agent not attached for > 5 min |
| `critical` | a node silent for 10 min (`offline`) with enabled agents |

A computer that sleeps (a laptop) can say so with `may_sleep = true` in its `node.toml`: while it is not
online, it is not counted `stale` or `offline` and its agents are not counted missing or `node_offline`. It
still shows `offline` (the status page adds "sleeping") and its agents `node_offline`; once it is back
online every rule applies to it as usual.

`GET /metrics` serves `rostr_agent_up`, `rostr_node_connected`, `rostr_node_last_seen_seconds`,
`rostr_conflicts`, `rostr_untracked`, `rostr_channels`, `rostr_usage_tokens_total{space,agent,role,type}` and
`rostr_usage_cost_usd_total{space,agent,role}` (over the retained usage buckets; read at most once a minute, so
up to a minute old) in Prometheus text format. Both endpoints are unauthenticated: expose them only where your
monitoring needs them. `GET /v1/usage` returns at most 10000 rows per page. Without `limit`, a larger
result gives HTTP 400 `too_many_rows`. Set `limit` and pass `next` back as `cursor` to [page through
the results](api.md), or narrow the window, filter, or group by fewer keys.
