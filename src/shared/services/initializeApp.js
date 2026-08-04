import os from "os";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { cleanupProviderConnections, getSettings, updateSettings, getApiKeys } from "@/lib/localDb";
import {
  enableTunnel, enableTailscale,
  isTunnelManuallyDisabled, isTunnelReconnecting, isTailscaleReconnecting,
  getTunnelService, getTailscaleService, setTunnelUnexpectedExitCallback,
  killCloudflared, isCloudflaredRunning, ensureCloudflared,
  isTailscaleRunning, isTailscaleRunningStrict, isDaemonAlive, startFunnel,
  checkInternet,
  RESTART_COOLDOWN_MS, NETWORK_SETTLE_MS,
  WATCHDOG_INTERVAL_MS, NETWORK_CHECK_INTERVAL_MS, VIRTUAL_IFACE_REGEX,
} from "@/lib/tunnel";
import { getMitmStatus, startMitm, loadEncryptedPassword, initDbHooks, restoreToolDNS, removeAllDNSEntriesSync } from "@/mitm/manager";
import { syncToJson as syncMitmAliasCache } from "@/lib/mitmAliasCache";
import { killAllBridges } from "@/lib/mcp/stdioSseBridge";

// Inject correct paths and DB hooks into manager.js (CJS) from ESM context
(function bootstrapMitm() {
  if (!process.env.MITM_SERVER_PATH) {
    try {
      const thisFile = fileURLToPath(import.meta.url);
      const appSrc = dirname(dirname(thisFile));
      const candidate = join(appSrc, "mitm", "server.js");
      if (existsSync(candidate)) process.env.MITM_SERVER_PATH = candidate;
    } catch { /* ignore */ }
  }
  try { initDbHooks(getSettings, updateSettings); } catch { /* ignore */ }
})();

process.setMaxListeners(20);

// Defer heavy startup work so the first HTTP request (login → dashboard) isn't
// starved by DB cleanup, cloudflared download, lsof/DNS probes and OAuth pings.
const STARTUP_DEFER_MS = 3000;

// Survive Next.js hot reload
const g = global.__appSingleton ??= {
  signalHandlersRegistered: false,
  watchdogInterval: null,
  networkMonitorInterval: null,
  lastNetworkFingerprint: null,
  lastWatchdogTick: Date.now(),
  lastOnline: null,
  mitmStartInProgress: false,
  tunnelAutoResumed: false,
  tailscaleAutoResumed: false,
};

export async function initializeApp() {
  try {
    // Register cleanup + exit-respawn callback immediately so signals and
    // unexpected cloudflared exits are handled even during the deferred window.
    if (!g.signalHandlersRegistered) {
      const cleanup = () => {
        try { removeAllDNSEntriesSync(); } catch { /* best effort */ }
        try { killAllBridges(); } catch { /* best effort */ }
        killCloudflared();
        process.exit();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      process.on("exit", () => { try { removeAllDNSEntriesSync(); } catch { /* ignore */ } });
      g.signalHandlersRegistered = true;
    }

    setTunnelUnexpectedExitCallback(() => {
      safeRestartTunnel("unexpected-exit").catch(() => {});
    });

    startWatchdog();
    startNetworkMonitor();
    autoStartMitm();
    startQuotaAutoPing();
    // Stage 5.4: hydrate OAuth anti-ban runtime config from persisted settings
    // so the guards pick up the operator's last-known state on container boot.
    // Fail-open: any error here is swallowed so app init never breaks.
    try {
      applyOAuthAntiBanSettings(settings);
    } catch (e) {
      console.warn("[InitApp] OAuth anti-ban settings sync failed:", e?.message || String(e));
    }

    // Stage C3: hydrate QuotaPool from persisted sources on startup so
    // rate-limit/TPM windows are pre-aggregated before the first request.
    // Fail-open: any error here is swallowed so app init never breaks.
    try {
      const { loadAllSources } = await import("@/lib/db/repos/quotaPoolRepo");
      const { hydrateFromRepo } = await import("open-sse/services/quotaPool.js");
      const sources = await loadAllSources();
      const stats = await hydrateFromRepo(sources);
      console.log(`[InitApp] QuotaPool hydrated: ${stats.success}/${stats.total} sources`);
    } catch (e) {
      console.warn("[InitApp] QuotaPool hydrate failed:", e?.message || String(e));
    }

    // D3: Pre-register all active apikey connections so the quota pool is
    // populated immediately on startup. Without this, the pool is empty
    // until each model is called for the first time, which means:
    //   1. Dashboard shows no sources on fresh deployment
    //   2. First request to each model triggers a registration (slight latency)
    //   3. Per-key cooldown tracking only starts after first call
    // Pre-registration is idempotent (registerSource dedupes by sourceId).
    // Strategy: collect (provider, model) pairs from combos + connection
    // defaultModels, then register every active apikey connection of that
    // provider under each pair — so multiple keys per provider all land in
    // the pool and the first-key-failure → second-key fallback works.
    // Fail-open: any error here is swallowed so app init never breaks.
    try {
      const { getProviderConnections } = await import("@/lib/db/repos/connectionsRepo");
      const { getCombos } = await import("@/lib/db/repos/combosRepo");
      const { registerSource, getLogicalModelId } = await import("open-sse/services/quotaPool.js");

      const activeConns = await getProviderConnections({ isActive: true });

      // Group active apikey connections by provider (only those carrying a
      // real apiKey — OAuth/access_token connections lazy-register at runtime
      // when their tokens refresh, so we don't pre-register them here).
      const connsByProvider = new Map();
      for (const conn of activeConns) {
        if (!conn.provider || !conn.apiKey) continue;
        if (!connsByProvider.has(conn.provider)) connsByProvider.set(conn.provider, []);
        connsByProvider.get(conn.provider).push(conn);
      }

      // Collect (provider|model) pairs to pre-register.
      const pairs = new Set();

      // Source 1: combos table — model strings in "provider/model" form.
      try {
        const combos = await getCombos();
        for (const combo of combos) {
          if (!Array.isArray(combo.models)) continue;
          for (const m of combo.models) {
            if (typeof m !== "string" || !m) continue;
            const slash = m.indexOf("/");
            if (slash > 0) {
              const p = m.slice(0, slash);
              const modelName = m.slice(slash + 1);
              if (p && modelName) pairs.add(`${p}|${modelName}`);
            }
          }
        }
      } catch (e) {
        console.warn("[InitApp] Combos read failed:", e?.message || String(e));
      }

      // Source 2: each active connection's defaultModel.
      for (const conn of activeConns) {
        if (!conn.defaultModel || !conn.provider) continue;
        const dm = String(conn.defaultModel);
        const slash = dm.indexOf("/");
        const modelName = slash > 0 ? dm.slice(slash + 1) : dm;
        if (modelName) pairs.add(`${conn.provider}|${modelName}`);
      }

      let registered = 0;
      let skipped = 0;
      for (const pair of pairs) {
        const sepIdx = pair.indexOf("|");
        const provider = pair.slice(0, sepIdx);
        const model = pair.slice(sepIdx + 1);
        const conns = connsByProvider.get(provider) || [];
        if (conns.length === 0) { skipped++; continue; }
        const logicalId = getLogicalModelId(`${provider}/${model}`);
        for (const conn of conns) {
          const id = registerSource(logicalId, {
            provider,
            apiKey: conn.apiKey,
            model,
          });
          if (id) registered++;
          else skipped++;
        }
      }

      console.log(`[InitApp] QuotaPool pre-registered: ${registered} sources (${skipped} skipped, ${connsByProvider.size} providers)`);
    } catch (e) {
      console.warn("[InitApp] QuotaPool pre-registration failed:", e?.message || String(e));
    }
    // Defer the heavy work — nothing here blocks incoming requests.
    setTimeout(() => {
      runHeavyStartup().catch((e) => console.error("[InitApp] deferred startup failed:", e.message));
    }, STARTUP_DEFER_MS);
  } catch (error) {
    console.error("[InitApp] Error:", error);
  }
}

async function runHeavyStartup() {
  await cleanupProviderConnections();
  const settings = await getSettings();

  // Auto-resume tunnel (once per process)
  if (settings.tunnelEnabled && !g.tunnelAutoResumed) {
    g.tunnelAutoResumed = true;
    console.log("[InitApp] Tunnel was enabled, auto-resuming...");
    safeRestartTunnel("startup").catch((e) => console.log("[InitApp] Tunnel resume failed:", e.message));
  }

  // Auto-resume tailscale (once per process)
  if (settings.tailscaleEnabled && !g.tailscaleAutoResumed) {
    g.tailscaleAutoResumed = true;
    console.log("[InitApp] Tailscale was enabled, auto-resuming...");
    safeRestartTailscale("startup").catch((e) => console.log("[InitApp] Tailscale resume failed:", e.message));
  }

  if (settings.tunnelEnabled) ensureCloudflared().catch(() => {});

  if (settings.mitmEnabled) {
    // Sync mitmAlias DB → JSON cache so standalone MITM server can read it.
    syncMitmAliasCache().catch(() => {});
    autoStartMitm(settings);
  }

  configureTunnelMonitoring(settings);

  if (hasQuotaAutoPingEnabled(settings)) {
    import("@/shared/services/quotaAutoPing")
      .then(({ startQuotaAutoPing }) => startQuotaAutoPing())
      .catch((e) => console.log("[AutoPing] scheduler start failed:", e.message));
  }

  // Hydrate OAuth anti-ban runtime config from persisted settings so the
  // guards pick up the operator's last-known state on boot. Fail-open.
  try {
    const { applyOAuthAntiBanSettings } = await import("@/shared/services/oauthAntiBanSettings");
    applyOAuthAntiBanSettings(settings);
  } catch (e) {
    console.warn("[InitApp] OAuth anti-ban settings sync failed:", e?.message || String(e));
  }

  // Hydrate QuotaPool from persisted sources so rate-limit/TPM windows are
  // pre-aggregated before the first request. Fail-open.
  try {
    const { loadAllSources } = await import("@/lib/db/repos/quotaPoolRepo");
    const { hydrateFromRepo } = await import("open-sse/services/quotaPool.js");
    const sources = await loadAllSources();
    const stats = await hydrateFromRepo(sources);
    console.log(`[InitApp] QuotaPool hydrated: ${stats.success}/${stats.total} sources`);
  } catch (e) {
    console.warn("[InitApp] QuotaPool hydrate failed:", e?.message || String(e));
  }

  // Pre-register all active apikey connections so the quota pool is populated
  // immediately instead of lazily on first call per model (D3). Idempotent.
  // Fail-open: any error here is swallowed so app init never breaks.
  try {
    const { getProviderConnections } = await import("@/lib/db/repos/connectionsRepo");
    const { getCombos } = await import("@/lib/db/repos/combosRepo");
    const { registerSource, getLogicalModelId } = await import("open-sse/services/quotaPool.js");

    const activeConns = await getProviderConnections({ isActive: true });

    // OAuth/access_token connections lazy-register at runtime on token
    // refresh; only pre-register connections carrying a real apiKey.
    const connsByProvider = new Map();
    for (const conn of activeConns) {
      if (!conn.provider || !conn.apiKey) continue;
      if (!connsByProvider.has(conn.provider)) connsByProvider.set(conn.provider, []);
      connsByProvider.get(conn.provider).push(conn);
    }

    // Collect (provider|model) pairs from combos + connection defaultModels.
    const pairs = new Set();
    try {
      const combos = await getCombos();
      for (const combo of combos) {
        if (!Array.isArray(combo.models)) continue;
        for (const m of combo.models) {
          if (typeof m !== "string" || !m) continue;
          const slash = m.indexOf("/");
          if (slash > 0) {
            const p = m.slice(0, slash);
            const modelName = m.slice(slash + 1);
            if (p && modelName) pairs.add(`${p}|${modelName}`);
          }
        }
      }
    } catch (e) {
      console.warn("[InitApp] Combos read failed:", e?.message || String(e));
    }
    for (const conn of activeConns) {
      if (!conn.defaultModel || !conn.provider) continue;
      const dm = String(conn.defaultModel);
      const slash = dm.indexOf("/");
      const modelName = slash > 0 ? dm.slice(slash + 1) : dm;
      if (modelName) pairs.add(`${conn.provider}|${modelName}`);
    }

    let registered = 0;
    let skipped = 0;
    for (const pair of pairs) {
      const sepIdx = pair.indexOf("|");
      const provider = pair.slice(0, sepIdx);
      const model = pair.slice(sepIdx + 1);
      const conns = connsByProvider.get(provider) || [];
      if (conns.length === 0) { skipped++; continue; }
      const logicalId = getLogicalModelId(`${provider}/${model}`);
      for (const conn of conns) {
        const id = registerSource(logicalId, {
          provider,
          apiKey: conn.apiKey,
          model,
        });
        if (id) registered++;
        else skipped++;
      }
    }

    console.log(`[InitApp] QuotaPool pre-registered: ${registered} sources (${skipped} skipped, ${connsByProvider.size} providers)`);
  } catch (e) {
    console.warn("[InitApp] QuotaPool pre-registration failed:", e?.message || String(e));
  }
}

function hasQuotaAutoPingEnabled(settings) {
  return [settings?.claudeAutoPing, settings?.codexAutoPing]
    .some((config) => Object.values(config?.connections || {}).some(Boolean));
}

async function autoStartMitm(settings) {
  if (g.mitmStartInProgress) return;
  g.mitmStartInProgress = true;
  try {
    if (!settings.mitmEnabled) return;
    const mitmStatus = await getMitmStatus();
    if (mitmStatus.running) return;

    const password = await loadEncryptedPassword();
    if (!password && process.platform !== "win32") {
      console.log("[InitApp] MITM was enabled but no saved password found, skipping auto-start");
      return;
    }

    const keys = await getApiKeys();
    const activeKey = keys.find(k => k.isActive !== false);

    console.log("[InitApp] MITM was enabled, auto-starting...");
    await startMitm(activeKey?.key || "sk_oninoneproxy", password);
    console.log("[InitApp] MITM auto-started");
    try {
      await restoreToolDNS(password);
      console.log("[InitApp] DNS restored from saved state");
    } catch (e) {
      console.log("[InitApp] DNS restore failed:", e.message);
    }
  } catch (err) {
    console.log("[InitApp] MITM auto-start failed:", err.message);
  } finally {
    g.mitmStartInProgress = false;
  }
}

// Cooldown only applies to repeating watchdog ticks (anti hammer-loop).
// Network/exit events are one-shot transitions → bypass to recover fast.
const FORCE_RESTART_REASONS = /^(startup|netchange|sleep|sleep\+netchange|online|unexpected-exit)$/;

// ─── Safe restart (4 guards: spawn / cooldown / alive / internet) ────────────

async function safeRestartTunnel(reason) {
  const svc = getTunnelService();
  const settings = await getSettings();
  if (!settings.tunnelEnabled) return;
  if (svc.cancelToken.cancelled) return;
  if (svc.spawnInProgress) return;

  const force = FORCE_RESTART_REASONS.test(reason);

  // Process alive = trust cloudflared (self-reconnects via --retries 99, keeps same URL).
  // Killing a live process on network change drops the tunnel and rotates the quick-tunnel URL.
  if (isCloudflaredRunning()) return;

  if (!force && Date.now() - svc.lastRestartAt < RESTART_COOLDOWN_MS) {
    console.log(`[Tunnel] degraded but cooldown active, skip (${reason})`);
    return;
  }
  if (!await checkInternet()) return;

  console.log(`[Tunnel] safeRestart (${reason}) — tunnel unreachable${force ? " [force]" : ""}`);
  try {
    await enableTunnel();
    svc.lastRestartAt = Date.now();
    console.log("[Tunnel] restart success");
  } catch (err) {
    if (!/cloudflared killed|tunnel cancelled/.test(err.message)) {
      console.log("[Tunnel] restart failed:", err.message);
    }
  }
}

async function safeRestartTailscale(reason) {
  const svc = getTailscaleService();
  const settings = await getSettings();
  if (!settings.tailscaleEnabled) return;
  if (svc.cancelToken.cancelled) return;
  if (svc.spawnInProgress) return;

  // Tailscale daemon is OS-level with built-in reconnect; trust it when running (even on netchange).
  // Startup uses strict probe — cached state is cold after process/dev reload.
  const running = reason === "startup" ? await isTailscaleRunningStrict() : isTailscaleRunning();
  if (running) return;

  // Daemon alive but funnel dropped → recover funnel only; never full-restart (preserves login/daemon).
  if (isDaemonAlive() && svc.activeLocalPort) {
    try {
      await startFunnel(svc.activeLocalPort);
      svc.lastRestartAt = Date.now();
      console.log("[Tailscale] funnel re-established (daemon alive)");
    } catch (err) {
      console.log("[Tailscale] funnel recovery failed:", err.message);
    }
    return;
  }

  const force = FORCE_RESTART_REASONS.test(reason);
  if (!force && Date.now() - svc.lastRestartAt < RESTART_COOLDOWN_MS) {
    console.log(`[Tailscale] degraded but cooldown active, skip (${reason})`);
    return;
  }
  if (!await checkInternet()) return;

  console.log(`[Tailscale] safeRestart (${reason}) — daemon not running${force ? " [force]" : ""}`);
  try {
    await enableTailscale();
    svc.lastRestartAt = Date.now();
    console.log("[Tailscale] restart success");
  } catch (err) {
    console.log("[Tailscale] restart failed:", err.message);
  }
}

// ─── Watchdog: 60s tick check both services ──────────────────────────────────

function startWatchdog() {
  if (g.watchdogInterval) return;
  g.watchdogInterval = setInterval(() => {
    safeRestartTunnel("watchdog").catch(() => {});
    safeRestartTailscale("watchdog").catch(() => {});
  }, WATCHDOG_INTERVAL_MS);
  if (g.watchdogInterval.unref) g.watchdogInterval.unref();
}

function stopWatchdog() {
  if (!g.watchdogInterval) return;
  clearInterval(g.watchdogInterval);
  g.watchdogInterval = null;
}

// ─── Network monitor: detect IPv4 fingerprint change + sleep/wake ────────────

function getNetworkFingerprint() {
  const interfaces = os.networkInterfaces();
  const active = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    if (VIRTUAL_IFACE_REGEX.test(name)) continue;
    for (const addr of addrs) {
      if (!addr.internal && addr.family === "IPv4") {
        active.push(`${name}:${addr.address}`);
      }
    }
  }
  return active.sort().join("|");
}

function startNetworkMonitor() {
  if (g.networkMonitorInterval) return;

  g.lastNetworkFingerprint = getNetworkFingerprint();
  g.lastWatchdogTick = Date.now();
  g.lastOnline = null;

  g.networkMonitorInterval = setInterval(async () => {
    try {
      const now = Date.now();
      const elapsed = now - g.lastWatchdogTick;
      g.lastWatchdogTick = now;

      const currentFingerprint = getNetworkFingerprint();
      const networkChanged = currentFingerprint !== g.lastNetworkFingerprint;
      const wasSleep = elapsed > NETWORK_CHECK_INTERVAL_MS * 6;
      if (networkChanged) g.lastNetworkFingerprint = currentFingerprint;

      // Real reachability check (TCP 1.1.1.1:443) — not just interface presence
      const online = await checkInternet();
      const wasOffline = g.lastOnline === false;
      g.lastOnline = online;

      if (!online) return; // no internet → idle, don't restart

      const onlineEdge = wasOffline; // offline → online transition
      if (!networkChanged && !wasSleep && !onlineEdge) return;

      // Wait for DHCP/DNS to settle before probing
      await new Promise((r) => setTimeout(r, NETWORK_SETTLE_MS));

      const reason = onlineEdge ? "online"
        : wasSleep && networkChanged ? "sleep+netchange"
        : wasSleep ? "sleep" : "netchange";
      safeRestartTunnel(reason).catch(() => {});
      safeRestartTailscale(reason).catch(() => {});
    } catch (err) {
      console.log("[NetworkMonitor] error:", err.message);
    }
  }, NETWORK_CHECK_INTERVAL_MS);

  if (g.networkMonitorInterval.unref) g.networkMonitorInterval.unref();
}


function stopNetworkMonitor() {
  if (!g.networkMonitorInterval) return;
  clearInterval(g.networkMonitorInterval);
  g.networkMonitorInterval = null;
  g.lastNetworkFingerprint = null;
  g.lastOnline = null;
}

export function configureTunnelMonitoring(settings) {
  if (settings?.tunnelEnabled || settings?.tailscaleEnabled) {
    startWatchdog();
    startNetworkMonitor();
    return;
  }
  stopWatchdog();
  stopNetworkMonitor();
}

export default initializeApp;
