# Node 3.5.5 operational changes

The public OpenAI-compatible gateway now uses the canonical task API: inference payload submission and accepted result retrieval by task_id. The task worker executes locally in Ollama, so processing a queued task does not recurse through the gateway. Generation limits and temperature reach both queued execution and local fallback.

Cache keys include the model, complete message history and generation options. Identical last questions in different conversation contexts no longer share an answer.

Three router regressions cover the queue contract, context/model cache separation and local generation limits. The targeted router/PlatformLink suite passes 13 tests, and the ARM64 TypeScript build passes. CI runs the complete suite.

The node remains a single physical worker. An unfunded accepted task earns zero GSTD. Result acceptance and ledger accounting do not demonstrate on-chain settlement. The current public tunnel is temporary; discovery should use the persistent signed node identity in the canonical registry.

## Heartbeat is not routability

Since 3.7.3 the platform counts a node as online only when it has **both** a recent
heartbeat and a fresh signed endpoint proof for a public HTTPS URL. A node on a VPS
behind NAT, or one that only exposes `http://127.0.0.1`, will appear in
`nodes_heartbeat` but not in `nodes_online`, and it will not receive tasks.

To become routable:

1. Expose the gateway on a stable HTTPS hostname (Cloudflare Tunnel with a named
   hostname, or a reverse proxy with a certificate). Quick tunnels rotate the hostname
   on restart and are not suitable for a long-lived node.
2. Set `GSTD_NODE_URL` (or let the tunnel integration set it) and restart.
3. Check `GET https://app.gstdtoken.xyz/api/v1/nodes/list`: the node must be in
   `nodes`, not only in the heartbeat count.
4. If it is still missing, call the platform's heartbeat with `node_url` and look for
   `endpoint_verified_at` on the next `GET /api/v1/nodes/my`.

The proof is issued by `/.well-known/gstd-node` and signs the node id, URL and nonce.
Without it the platform cannot distinguish a live node from a stale KV record.

