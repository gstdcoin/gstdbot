import { readTunnelUrl } from '../lib/tunnel-url.js';
/**
 * GSTD HTTP Peer Manager
 *
 * Fully decentralized node coordination over plain HTTP.
 * No Redis, no Upstash, no central server.
 *
 * How it works:
 *   - Each node maintains a peer table in memory + peers.json on disk
 *   - On startup: load peers.json, ping all known peers to check liveness
 *   - Every 30s: broadcast own heartbeat to all live peers
 *   - On heartbeat receive: store peer, share our peer table with them (gossip)
 *   - On task request: route to best peer if local node is busy/lacks model
 *
 * Bootstrap: set GSTD_SEED_PEERS=https://node1.example.com,https://node2.example.com
 * Those seed nodes gossip the rest of the network to you on first connect.
 */

import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { EventEmitter } from 'events';
import { safeFetch } from '../lib/safe-fetch.js';

const PEER_TTL_MS    = 5 * 60_000;   // peer considered dead after 5 min no heartbeat
const HEARTBEAT_INTERVAL = 30_000;    // broadcast to all peers every 30s
// Dead peers used to accumulate forever (observed: 17 entries aged 1k-4.7k hours).
// Keep the persisted table bounded so a stale restart cannot keep advertising them.
const PEER_RETENTION_MS = 15 * 60_000;
const MAX_PEERS = 200;

// Sentinel for "this node has never itself successfully round-tripped a
// heartbeat to this peer" -- distinct from a real measured latency. Used by
// getBestPeer() as a minimal, mechanical trust gate: /api/peers/register and
// /api/peers/heartbeat are intentionally unauthenticated (P2P discovery must
// stay open to callers we don't share a token with), so anyone can inject a
// PeerInfo with a matching `capabilities` array and win getBestPeer()'s
// scoring on metadata alone. Full peer trust/reputation is out of scope here
// (reserved for a future decentralized-inference-routing sub-project), but
// forwardToPeer() sends real user chat content to peer.url, so at minimum we
// require this node to have actually pinged the peer and gotten a response
// before it's eligible to receive inference traffic -- see getBestPeer().
const UNVERIFIED_LATENCY_MS = 9999;
const PEERS_FILE   = join(process.env.GSTD_CONFIG_DIR || join(homedir(), '.config/gstdbot'), 'peers.json');

/** Peer URLs arrive from other peers: accept only credential-free http(s) origins and drop paths/queries. */
export function normalizePeerUrl(raw: unknown): string | null {
    if (typeof raw !== 'string' || raw.length > 2048) return null;
    try {
        const u = new URL(raw.trim());
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (u.username || u.password) return null;
        // Link-local addresses host cloud metadata services and are never valid peers; LAN peers stay allowed (mDNS mesh).
        if (/^169\.254\./.test(u.hostname) || /^\[?fe80:/i.test(u.hostname)) return null;
        return u.origin;
    } catch {
        return null;
    }
}

export function resolvePublicUrl(configured: string): string {
    // Prefer tunnel file (updated live by tunnel.sh) over static config
    try {
        const fromFile = readTunnelUrl();
        if (fromFile.startsWith('http')) return fromFile;
    } catch { /* file may not exist yet */ }
    return configured;
}

export type PeerSource = 'p2p-mesh' | 'http-gossip' | 'kv-fallback';

export interface PeerInfo {
    nodeId:       string;
    url:          string;   // public HTTP URL, e.g. https://abc123.lhr.life
    capabilities: string[]; // e.g. ['llama3.2:3b', 'llama3.1:8b']
    version:      string;
    cpuCores:     number;
    ramGb:        number;
    uptime:       number;
    tasksHandled: number;
    lastSeen:     number;   // Date.now()
    latencyMs:    number;   // measured round-trip
    source:       PeerSource; // which discovery layer found this peer -- honest visibility, not routing logic
    pubkeyHex?:   string;
}

interface PeerQuality {
    successes:       number;
    failures:        number;
    consecutiveFails: number;
}

export interface HeartbeatPayload {
    nodeId:       string;
    url:          string;
    capabilities: string[];
    version:      string;
    cpuCores:     number;
    ramGb:        number;
    uptime:       number;
    tasksHandled: number;
    peers?:       Array<{ nodeId: string; url: string; capabilities: string[] }>; // gossip
}

export class PeerManager extends EventEmitter {
    // The table is capped at MAX_PEERS and pruned by lastSeen; the public write
    // endpoints are validated and rate-limited in gateway/server.ts so an
    // unauthenticated caller cannot grow it or force unbounded disk writes.
    private peers = new Map<string, PeerInfo>();
    private quality = new Map<string, PeerQuality>();
    private selfInfo: Omit<PeerInfo, 'lastSeen' | 'latencyMs'>;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private heartbeatInFlight = new Set<string>();

    constructor(self: Omit<PeerInfo, 'lastSeen' | 'latencyMs'>) {
        super();
        this.selfInfo = self;
        this.loadFromDisk();
    }

    private isSelfUrl(raw: string): boolean {
        const url = normalizePeerUrl(raw);
        return !!url && (url === normalizePeerUrl(this.selfInfo.url) || url === normalizePeerUrl(this.getSelfUrl()));
    }

    // ─── Startup ─────────────────────────────────────────────────────

    async start(): Promise<void> {
        for (const [key, peer] of this.peers) {
            if (peer.nodeId === this.selfInfo.nodeId || this.isSelfUrl(peer.url)) this.peers.delete(key);
        }
        // 1. Seed peers from env
        const envSeeds = (process.env.GSTD_SEED_PEERS || '')
            .split(',').map(s => s.trim()).filter(s => s.startsWith('http'));

        // 2. Also fetch seed URL from GitHub (Pi bootstrap node publishes its tunnel URL there)
        const githubSeeds: string[] = [];
        try {
            const resp = await fetch(
                `https://raw.githubusercontent.com/gstdcoin/ai/main/gstd-seed-peers.txt?t=${Math.floor(Date.now() / 60000)}`,
                { signal: AbortSignal.timeout(4000) }
            );
            if (resp.ok) {
                const urls = (await resp.text()).split('\n').map(s => s.trim()).filter(s => s.startsWith('http'));
                githubSeeds.push(...urls);
            }
        } catch { /* GitHub unavailable — use env seeds */ }

        const allSeeds = [...new Set([...envSeeds, ...githubSeeds])];
        for (const url of allSeeds) {
            if (!this.isSelfUrl(url)) {
                this.peers.set(url, this.placeholder(url));
            }
        }

        // Probe seeds before deciding whether registry fallback is needed.
        await this.pingAll();
        // 2.5. Last resort: central registry if no seed actually answered.
        // This is deliberately the bottom of the fallback chain, not a routine source --
        // logged clearly so an operator can see the network degraded to it.
        if (this.getLivePeers().length === 0) {
            console.log('[Peers] No reachable seed peers — falling back to the configured platform registry');
            try {
                const apiBase = process.env.GSTD_SWARM_URL || 'https://app.gstdtoken.xyz';
                const resp = await fetch(`${apiBase}/api/v1/nodes/list`, { signal: AbortSignal.timeout(8000) });
                if (resp.ok) {
                    const data: any = await resp.json();
                    const nodes: any[] = Array.isArray(data) ? data : (data.nodes || []);
                    let added = 0;
                    for (const n of nodes) {
                        const url = n.node_url || n.url;
                        const nodeId = n.node_id || n.id;
                        if (url && nodeId && !this.isSelfUrl(url) && nodeId !== this.selfInfo.nodeId && !this.peers.has(nodeId)) {
                            this.peers.set(nodeId, { ...this.placeholder(url, nodeId, n.capabilities || []), source: 'kv-fallback' });
                            added++;
                        }
                    }
                    console.log(`[Peers] Central registry fallback added ${added} peer(s)`);
                }
            } catch (e: any) {
                console.log(`[Peers] Central registry fallback failed: ${e.message} — starting with 0 peers, relying on P2P discovery`);
            }
        }

        // 3. Ping all known peers immediately
        await this.pingAll();
        // Seeds that never answered are dropped instead of being gossiped forever;
        // they are re-added from env/GitHub on the next start.
        this.prune(true);
        this.saveToDisk();

        // 4. Start heartbeat loop
        this.heartbeatTimer = setInterval(() => this.heartbeatAll(), HEARTBEAT_INTERVAL);

        console.log(`[Peers] Started. Known peers: ${this.peers.size} (${githubSeeds.length} from GitHub) | Self: ${this.selfInfo.url}`);
    }

    stop(): void {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    }

    // ─── Incoming heartbeat (called by server.ts POST /api/peers/heartbeat) ─

    receiveHeartbeat(payload: HeartbeatPayload, measuredLatency = 0): void {
        if (payload.nodeId === this.selfInfo.nodeId || this.isSelfUrl(payload.url)) return;

        const existing = this.peers.get(payload.nodeId);
        if (!existing) {
            this.prune(true);
            if (this.peers.size >= MAX_PEERS) return;
        }
        const peer: PeerInfo = {
            nodeId:       payload.nodeId,
            url:          payload.url,
            capabilities: payload.capabilities,
            version:      payload.version,
            cpuCores:     payload.cpuCores,
            ramGb:        payload.ramGb,
            uptime:       payload.uptime,
            tasksHandled: payload.tasksHandled,
            lastSeen:     Date.now(),
            // measuredLatency from the HTTP route handler is effectively always ~0
            // (it times request-body destructuring, not a real round trip) so this
            // falls through to the existing value, or UNVERIFIED_LATENCY_MS for a
            // peer this node has never itself pinged. See UNVERIFIED_LATENCY_MS.
            latencyMs:    measuredLatency || existing?.latencyMs || UNVERIFIED_LATENCY_MS,
            source:       existing?.source === 'p2p-mesh' ? 'p2p-mesh' : 'http-gossip',
        };
        this.peers.set(payload.nodeId, peer);
        this.saveToDisk();
        this.emit('peer:seen', peer);

        // Gossip: share our peer table back to this peer
        if (!existing || existing.latencyMs >= UNVERIFIED_LATENCY_MS) this.sendHeartbeatTo(payload.url).catch(() => {});
    }

    // ─── Register peer via POST /api/peers/register (simple registration) ───
    // NOTE: server.ts's handler for that route destructures `node_id` (snake_case)
    // from the request body and passes it as this `nodeId` (camelCase) param --
    // an intentional-looking but undocumented casing mismatch vs. HeartbeatPayload
    // (camelCase throughout) and GET /api/peers's response (snake_case `node_id`).
    // No in-repo caller depends on either casing today (audited 2026-08-26,
    // full-functional-audit task 7); flagging here so it isn't rediscovered as a
    // "new" bug later. Left as-is rather than unified, since changing either
    // casing is a speculative change against an unknown external caller.

    registerPeer(nodeId: string, url: string, capabilities: string[], source: PeerSource = 'http-gossip', touch: boolean = true, pubkeyHex?: string): void {
        if (nodeId === this.selfInfo.nodeId || this.isSelfUrl(url)) return;
        const existing = this.peers.get(nodeId);
        if (!existing) {
            this.prune(true);
            if (this.peers.size >= MAX_PEERS) return;
        }
        this.peers.set(nodeId, {
            nodeId, url, capabilities,
            version:      existing?.version ?? '?',
            cpuCores:     existing?.cpuCores ?? 0,
            ramGb:        existing?.ramGb ?? 0,
            uptime:       existing?.uptime ?? 0,
            tasksHandled: existing?.tasksHandled ?? 0,
            lastSeen:     touch ? Date.now() : (existing?.lastSeen ?? 0),
            // See UNVERIFIED_LATENCY_MS -- a freshly-registered peer (esp. via the
            // unauthenticated POST /api/peers/register route) has not yet been
            // pinged by this node and must not look "fast" to getBestPeer().
            latencyMs:    existing?.latencyMs || UNVERIFIED_LATENCY_MS,
            source,
            pubkeyHex:    pubkeyHex ?? existing?.pubkeyHex,
        });
        this.saveToDisk();
    }

    // ─── Quality tracking ─────────────────────────────────────────────

    recordOutcome(nodeId: string, success: boolean): void {
        const q = this.quality.get(nodeId) ?? { successes: 0, failures: 0, consecutiveFails: 0 };
        if (success) {
            q.consecutiveFails = 0;
            q.successes++;
        } else {
            q.consecutiveFails++;
            q.failures++;
        }
        this.quality.set(nodeId, q);
    }

    // ─── Routing: find best peer for a given model ────────────────────

    getBestPeer(model: string): PeerInfo | null {
        const now = Date.now();
        const live = Array.from(this.peers.values())
            .filter(p => now - p.lastSeen < PEER_TTL_MS && p.url !== this.selfInfo.url)
            // Security gate: only forward real user inference requests (via
            // forwardToPeer -> peer.url) to peers this node has itself
            // successfully pinged and measured a real round-trip to. Without
            // this, an unauthenticated POST /api/peers/register or
            // /api/peers/heartbeat claiming a matching `capabilities` array
            // could win selection below on metadata alone and receive real
            // chat content. This does not verify peer identity or content
            // safety -- only that this node has confirmed the URL is a live,
            // responding HTTP server, which raises the cost of the attack
            // above a single unauthenticated POST. See UNVERIFIED_LATENCY_MS.
            .filter(p => p.latencyMs < UNVERIFIED_LATENCY_MS)
            .filter(p => {
                const consec = this.quality.get(p.nodeId)?.consecutiveFails ?? 0;
                if (consec >= 3) {
                    console.log(`[Peers] Excluding ${p.nodeId}: ${consec} consecutive failures`);
                    return false;
                }
                return true;
            });

        if (!live.length) return null;

        // Score: capability match + low latency + high uptime + quality penalty
        const scored = live.map(p => {
            const modelNorm = model.replace(/[^a-z0-9]/gi, '').toLowerCase();
            const hasModel = p.capabilities.some(c =>
                c.replace(/[^a-z0-9]/gi, '').toLowerCase().includes(modelNorm) ||
                modelNorm.includes(c.replace(/[^a-z0-9]/gi, '').toLowerCase())
            );
            const q = this.quality.get(p.nodeId);
            const total = (q?.successes ?? 0) + (q?.failures ?? 0);
            const failRate = total >= 5 ? (q!.failures / total) : 0;
            const qualityPenalty = failRate > 0.3 ? 500 : 0;
            const score = (hasModel ? 1000 : 0)
                + Math.max(0, 2000 - p.latencyMs)
                + Math.min(p.uptime / 3600, 100) // uptime bonus, max 100
                - qualityPenalty;
            return { peer: p, score };
        });

        scored.sort((a, b) => b.score - a.score);
        return scored[0]?.peer || null;
    }

    // ─── Forward inference task to a peer ────────────────────────────

    async forwardToPeer(
        peer: PeerInfo,
        model: string,
        messages: any[],
        maxTokens: number,
        temperature: number
    ): Promise<{ content: string; model: string; tokens: number }> {
        const start = Date.now();
        try {
            const resp = await fetch(`${peer.url.replace(/\/$/, '')}/v1/ollama/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, messages, stream: false, max_tokens: maxTokens, temperature }),
                signal: AbortSignal.timeout(90_000),
            });
            if (!resp.ok) throw new Error(`Peer ${peer.nodeId} returned ${resp.status}`);
            const data: any = await resp.json();
            const content = data.choices?.[0]?.message?.content || '';
            if (!content) throw new Error('Empty response from peer');
            peer.latencyMs = Date.now() - start;
            peer.lastSeen = Date.now();
            this.recordOutcome(peer.nodeId, true);
            return {
                content,
                model: data.model || model,
                tokens: data.usage?.completion_tokens || 0,
            };
        } catch (e) {
            this.recordOutcome(peer.nodeId, false);
            throw e;
        }
    }

    // ─── Accessors ────────────────────────────────────────────────────

    getLivePeers(): PeerInfo[] {
        const cutoff = Date.now() - PEER_TTL_MS;
        return Array.from(this.peers.values()).filter(p => p.lastSeen > cutoff && p.latencyMs < UNVERIFIED_LATENCY_MS && p.nodeId !== this.selfInfo.nodeId && !this.isSelfUrl(p.url));
    }

    getAllPeers(): PeerInfo[] {
        return Array.from(this.peers.values());
    }

    getPeer(nodeId: string): PeerInfo | undefined {
        return this.peers.get(nodeId);
    }

    getSelfPayload(): HeartbeatPayload {
        const livePeers = this.getLivePeers().slice(0, 20);
        const { source: _source, ...selfWithoutSource } = this.selfInfo;
        return {
            ...selfWithoutSource,
            url: resolvePublicUrl(this.selfInfo.url), // always fresh from tunnel file
            peers: livePeers.map(p => ({
                nodeId: p.nodeId,
                url: p.url,
                capabilities: p.capabilities,
            })),
        };
    }

    getSelfUrl(): string {
        return resolvePublicUrl(this.selfInfo.url);
    }

    // ─── Internal: heartbeat to all live peers ────────────────────────

    private async heartbeatAll(): Promise<void> {
        const live = this.getLivePeers();
        await Promise.allSettled(live.map(p => this.sendHeartbeatTo(p.url)));
        this.saveToDisk();
    }

    private async pingAll(): Promise<void> {
        const all = Array.from(this.peers.values());
        await Promise.allSettled(all.map(p => this.sendHeartbeatTo(p.url)));
    }

    private async sendHeartbeatTo(url: string): Promise<void> {
        if (!url || this.isSelfUrl(url)) return;
        const base = normalizePeerUrl(url);
        if (!base || this.heartbeatInFlight.has(base)) return;
        this.heartbeatInFlight.add(base);
        const start = Date.now();
        try {
            const payload = this.getSelfPayload();
            // LAN meshes (mDNS) use private addresses; set GSTD_ALLOW_PRIVATE_PEERS=false for public-only deployments.
            const resp = await safeFetch(`${base}/api/peers/heartbeat`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify(payload),
                timeoutMs: 10_000,
                maxBytes: 1024 * 1024,
                allowPrivate: process.env.GSTD_ALLOW_PRIVATE_PEERS !== 'false',
            });
            if (resp.status < 200 || resp.status >= 300) return;
            let data: any = {};
            try { data = JSON.parse(resp.body.toString('utf-8')); } catch { /* non-JSON reply */ }
            if (data.ok !== true || typeof data.node_id !== 'string' || !data.node_id || data.node_id === this.selfInfo.nodeId) return;
            const latency = Math.max(1, Date.now() - start);

            // The peer may send us peers we don't know about
            if (data.peers) {
                for (const p of data.peers) {
                    if (p.nodeId && p.url && normalizePeerUrl(p.url) && p.nodeId !== this.selfInfo.nodeId && !this.isSelfUrl(p.url) && !this.peers.has(p.nodeId)) {
                        this.peers.set(p.nodeId, this.placeholder(p.url, p.nodeId, p.capabilities));
                    }
                }
            }

            // Update latency for this peer
            for (const peer of this.peers.values()) {
                if (peer.url === url) {
                    peer.latencyMs = latency;
                    peer.lastSeen = Date.now();
                }
            }
        } catch {
            // Peer unreachable — don't remove, just let TTL expire
        } finally {
            this.heartbeatInFlight.delete(base);
        }
    }

    // ─── Disk persistence ─────────────────────────────────────────────

    /** Drops peers not seen for PEER_RETENTION_MS (and optionally never-seen placeholders). */
    private prune(includeUnseen = false): void {
        const now = Date.now();
        for (const [key, peer] of this.peers) {
            if (peer.lastSeen > 0) {
                if (now - peer.lastSeen > PEER_RETENTION_MS) this.peers.delete(key);
            } else if (includeUnseen) {
                this.peers.delete(key);
            }
        }
        if (this.peers.size > MAX_PEERS) {
            const oldest = [...this.peers.entries()]
                .sort((a, b) => a[1].lastSeen - b[1].lastSeen)
                .slice(0, this.peers.size - MAX_PEERS);
            for (const [key] of oldest) this.peers.delete(key);
        }
    }

    private loadFromDisk(): void {
        try {
            if (!existsSync(PEERS_FILE)) return;
            const raw = JSON.parse(readFileSync(PEERS_FILE, 'utf-8'));
            if (Array.isArray(raw)) {
                for (const p of raw) {
                    if (p.nodeId && p.url) this.peers.set(p.nodeId, { ...p, source: p.source || 'http-gossip' });
                }
            }
            this.prune();
        } catch { /* ignore corrupt file */ }
    }

    private saveToDisk(): void {
        try {
            this.prune();
            const data = JSON.stringify(Array.from(this.peers.values()), null, 2);
            // Atomic replace: a crash mid-write must not leave a truncated peers.json.
            const tmp = `${PEERS_FILE}.${process.pid}.tmp`;
            writeFileSync(tmp, data, 'utf-8');
            renameSync(tmp, PEERS_FILE);
        } catch { /* ignore */ }
    }

    private placeholder(url: string, nodeId?: string, capabilities?: string[]): PeerInfo {
        return {
            nodeId:       nodeId || url,
            url,
            capabilities: capabilities || [],
            version:      '?',
            cpuCores:     0,
            ramGb:        0,
            uptime:       0,
            tasksHandled: 0,
            lastSeen:     0, // will be updated on first successful ping
            latencyMs:    9999,
            source:       'http-gossip',
        };
    }
}
