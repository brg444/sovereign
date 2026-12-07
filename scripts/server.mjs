// Sovereign all-in-one server for Railway (Mutinynet default, or Bitcoin mainnet with NETWORK=bitcoin).
// Runs the stateless DIA fixing oracle, bilateral RFQ desk, keyless settler, and
// hardened static page server pinned to this server's desk and oracle pubkeys.
// Only the page port is exposed publicly; oracle (8789), desk (8788), and settler (8790)
// stay strictly on container loopback.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

import { getPublicKey } from "nostr-tools/pure";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = path.resolve(process.env.SOVEREIGN_DATA_DIR?.trim() || path.join(os.homedir(), ".sovereign-server"));
const rawNetwork = (process.env.NETWORK?.trim() || "mutinynet").toLowerCase();
const netId = rawNetwork === "mainnet" ? "bitcoin" : rawNetwork;
const isMainnet = netId === "bitcoin";
if (!["bitcoin", "mutinynet", "regtest", "testnet", "signet"].includes(netId)) {
  throw new Error(`Unsupported NETWORK=${rawNetwork}`);
}

const PORTS = {
  oracle: 8789,
  desk: 8788,
  settler: 8790,
  page: Number(process.env.PAGE_PORT?.trim() || process.env.PORT?.trim() || 4180),
};
const oracleUrl = `http://127.0.0.1:${PORTS.oracle}`;
const deskUrl = `http://127.0.0.1:${PORTS.desk}`;

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self' https: wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const SECURITY_HEADERS = {
  "content-security-policy": PAGE_CSP,
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const POOL_QUOTE_WINDOW_MS = 60_000;
const POOL_QUOTE_MAX_PER_IP = 20;
const POOL_QUOTE_MAX_IPS = 5_000;
const poolQuoteHits = new Map();
const apiRfqHits = new Map();
const apiActionHits = new Map();

const API_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function allowSlidingIp(map, ip, maxPerWindow, windowMs = 60_000, nowMs = Date.now()) {
  const cutoff = nowMs - windowMs;
  const prev = map.get(ip);
  const active = prev ? prev.filter((t) => t > cutoff) : [];
  if (prev) map.delete(ip);
  if (active.length >= maxPerWindow) {
    map.set(ip, active);
    return false;
  }
  active.push(nowMs);
  if (map.size >= POOL_QUOTE_MAX_IPS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(ip, active);
  return true;
}

const TRUST_PROXY_HOPS = Math.max(0, Number.isFinite(Number(process.env.TRUST_PROXY_HOPS)) ? Math.floor(Number(process.env.TRUST_PROXY_HOPS)) : 1);

function isPrivateProxyPeer(addr) {
  if (!addr) return false;
  const ip = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  if (ip === "::1" || ip === "127.0.0.1" || ip.startsWith("127.")) return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  const m172 = /^172\.(\d+)\./.exec(ip);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = /^100\.(\d+)\./.exec(ip);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true; // RFC 6598 CGNAT / Railway mesh
  const lower = ip.toLowerCase();
  if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:")) return true;
  return false;
}

function clientIp(req) {
  const remote = req.socket?.remoteAddress || "";
  if (TRUST_PROXY_HOPS > 0 && isPrivateProxyPeer(remote)) {
    const parts = String(req.headers["x-forwarded-for"] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length >= TRUST_PROXY_HOPS) {
      return parts[parts.length - TRUST_PROXY_HOPS];
    }
  }
  return remote || "unknown";
}

function allowPoolQuote(ip, nowMs = Date.now()) {
  const cutoff = nowMs - POOL_QUOTE_WINDOW_MS;
  const prev = poolQuoteHits.get(ip);
  const active = prev ? prev.filter((t) => t > cutoff) : [];
  if (prev) poolQuoteHits.delete(ip);
  if (active.length >= POOL_QUOTE_MAX_PER_IP) {
    poolQuoteHits.set(ip, active);
    return false;
  }
  active.push(nowMs);
  if (poolQuoteHits.size >= POOL_QUOTE_MAX_IPS) {
    const oldest = poolQuoteHits.keys().next().value;
    if (oldest !== undefined) poolQuoteHits.delete(oldest);
  }
  poolQuoteHits.set(ip, active);
  return true;
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const children = [];
const logStreams = [];
let stopping = false;

const ORACLE_STALE_S = 90;

const statusState = {
  ok: true,
  network: netId,
  stage: "starting",
  oracle: { pubkey: "", latestAt: null },
  desk: { pubkey: "", address: "", balance: "0" },
  pools: { enabled: true, deployed: 0 },
};

function say(line = "") {
  process.stdout.write(`${line}\n`);
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const writer of logStreams) writer.close();
  if (children.length === 0) process.exit(code);
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 400);
}

function die(line) {
  say(`\n${line}`);
  stop(1);
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

function preflight() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) die(`Node 22.12 or later is required; got ${process.version}.`);
  if (!existsSync(path.join(root, "node_modules", "@arkade-os", "sdk"))) die("Run pnpm install first.");
  for (const dir of ["", "oracle", "desk", "settler", "logs", "site"]) {
    mkdirSync(path.join(home, dir), { recursive: true });
  }
}

function keys() {
  const envOracle = process.env.ORACLE_KEY?.trim().toLowerCase() || "";
  const envDesk = process.env.DESK_KEY?.trim().toLowerCase() || "";
  const envAdmin = process.env.ORACLE_ADMIN?.trim() || "";
  const backup = (process.env.SOVEREIGN_BACKUP_PUBKEY || process.env.BACKUP_EMULATOR_PUBKEY || "").trim().toLowerCase();
  if (isMainnet) {
    if (!/^[0-9a-f]{64}$/.test(envOracle)) die("Bitcoin mainnet requires a 64-hex ORACLE_KEY env var.");
    if (!/^[0-9a-f]{64}$/.test(envDesk)) die("Bitcoin mainnet requires a 64-hex DESK_KEY env var.");
    if (envOracle === envDesk) die("ORACLE_KEY and DESK_KEY must be distinct on Bitcoin mainnet.");
    if (envAdmin.length < 16) die("Bitcoin mainnet requires ORACLE_ADMIN (>= 16 chars).");
    if (!/^[0-9a-f]{64}$/.test(backup)) die("Bitcoin mainnet requires a 64-hex x-only BACKUP_EMULATOR_PUBKEY / SOVEREIGN_BACKUP_PUBKEY.");
    const deskPub = getPublicKey(Uint8Array.from(Buffer.from(envDesk, "hex")));
    const oraclePub = getPublicKey(Uint8Array.from(Buffer.from(envOracle, "hex")));
    if (backup === deskPub || backup === oraclePub) die("Backup pubkey must differ from oracle and desk pubkeys.");
    return { oracleKey: envOracle, deskKey: envDesk, admin: envAdmin, backupPubkey: backup };
  }
  if (envOracle && envDesk && envAdmin) {
    return { oracleKey: envOracle, deskKey: envDesk, admin: envAdmin, backupPubkey: backup };
  }
  const file = path.join(home, "keys.json");
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    return { ...saved, backupPubkey: backup };
  }
  const made = {
    oracleKey: randomBytes(32).toString("hex"),
    deskKey: randomBytes(32).toString("hex"),
    admin: randomBytes(16).toString("hex"),
  };
  writeFileSync(file, JSON.stringify(made, null, 2), { mode: 0o600 });
  return { ...made, backupPubkey: backup };
}

function networkEnv() {
  const extra = { NETWORK: netId };
  for (const name of ["ARK_URL", "EMULATOR_URL", "EXECUTOR_URL", "WALLET_URL", "EXPLORER_TX_URL", "RELAYS"]) {
    const val = process.env[name]?.trim();
    if (val) extra[name] = val;
  }
  return extra;
}

const MAX_LOG_BYTES = 10 * 1024 * 1024;
function createRotatingLog(logPath, maxBytes = MAX_LOG_BYTES) {
  let written = 0;
  try {
    if (existsSync(logPath)) written = statSync(logPath).size;
  } catch {
    written = 0;
  }
  const open = () => {
    const stream = createWriteStream(logPath, { flags: "a" });
    stream.on("error", () => {});
    return stream;
  };
  let stream = open();
  let closed = false;
  const writer = {
    write(chunk) {
      if (closed) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      written += buf.length;
      if (written > maxBytes) {
        stream.end();
        try {
          renameSync(logPath, `${logPath}.1`);
        } catch {
          // Best-effort log rotation.
        }
        written = buf.length;
        stream = open();
      }
      stream.write(buf);
    },
    close() {
      if (closed) return;
      closed = true;
      stream.end();
    },
  };
  logStreams.push(writer);
  return writer;
}

function startService(name, script, env) {
  const logPath = path.join(home, "logs", `${name}.log`);
  const writer = createRotatingLog(logPath);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-eventsource", "--no-warnings", script], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const relay = (stream) => {
    let rest = "";
    stream.on("data", (chunk) => {
      writer.write(chunk);
      const lines = (rest + chunk.toString()).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) say(`[${name}] ${line}`);
    });
  };
  relay(child.stdout);
  relay(child.stderr);
  child.on("exit", (code) => {
    if (!stopping) die(`${name} exited with code ${code}. See ${logPath}`);
  });
  children.push(child);
  return child;
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, body: text ? JSON.parse(text) : {} };
  } catch {
    return { ok: res.ok, status: res.status, body: {} };
  }
}

async function until(read, label, everyMs = 2_000) {
  let announced = false;
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
    } catch {
      // Service starting.
    }
    if (!announced && label) {
      say(label);
      announced = true;
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

function buildPage(key, oraclePubkey) {
  const deskPubkey = getPublicKey(Uint8Array.from(Buffer.from(key.deskKey, "hex")));
  const deskName = process.env.SOVEREIGN_DESK_NAME?.trim() || "Sovereign";
  const env = {
    ...process.env,
    ...networkEnv(),
    SOVEREIGN_DESKS: process.env.SOVEREIGN_DESKS?.trim() || `${deskName}:${deskPubkey}`,
    SOVEREIGN_ORACLE_PUBKEY: oraclePubkey,
    ...(key.backupPubkey ? { SOVEREIGN_BACKUP_PUBKEY: key.backupPubkey } : {}),
    OUT_DIR: path.join(home, "site"),
  };
  const built = spawnSync(process.execPath, [path.join(root, "scripts/app-build.mjs")], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (built.status !== 0) die(`app build failed:\n${built.stderr || built.stdout}`);

  const builtBuilder = spawnSync(process.execPath, [path.join(root, "scripts/builder-build.mjs")], {
    cwd: root,
    env: { ...env, OUT_DIR: path.join(home, "site", "builder") },
    encoding: "utf8",
  });
  if (builtBuilder.status !== 0) die(`builder build failed:\n${builtBuilder.stderr || builtBuilder.stdout}`);
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function startPageServer(siteDir) {
  const siteRoot = path.resolve(siteDir);
  const srv = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return;
    }

    if (url.pathname === "/healthz") {
      const nowSec = Math.floor(Date.now() / 1000);
      const latestAt = statusState.oracle.latestAt;
      const oracleAgeS = typeof latestAt === "number" ? Math.max(0, nowSec - latestAt) : null;
      const oracleStale = oracleAgeS === null || oracleAgeS > ORACLE_STALE_S;
      const body = isMainnet
        ? { ok: true, network: statusState.network, stage: statusState.stage, oracleAgeS, oracleStale }
        : { ...statusState, oracleAgeS, oracleStale };
      sendJson(res, 200, body);
      return;
    }

    if (url.pathname === "/oracle/fixing" && req.method === "OPTIONS") {
      res.writeHead(204, {
        ...SECURITY_HEADERS,
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (url.pathname === "/oracle/fixing" && req.method === "GET") {
      const expiry = url.searchParams.get("expiry");
      if (!expiry || !/^[0-9]{1,12}$/.test(expiry)) {
        res.writeHead(400, {
          ...SECURITY_HEADERS,
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, OPTIONS",
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "expiry" }));
        return;
      }
      fetch(`${oracleUrl}/api/fixing?expiry=${expiry}`, { signal: AbortSignal.timeout(8_000) })
        .then(async (upstream) => {
          const text = await upstream.text();
          if (res.headersSent) return;
          res.writeHead(upstream.status, {
            ...SECURITY_HEADERS,
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, OPTIONS",
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(text);
        })
        .catch(() => {
          if (res.headersSent) return;
          res.writeHead(502, {
            ...SECURITY_HEADERS,
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, OPTIONS",
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(JSON.stringify({ error: "oracle" }));
        });
      return;
    }

    if (url.pathname === "/oracle/prices" && req.method === "GET") {
      const query = new URLSearchParams();
      for (const name of ["from", "to", "limit"]) {
        const value = url.searchParams.get(name);
        if (value != null && /^[0-9]{1,12}$/.test(value)) query.set(name, value);
      }
      fetch(`${oracleUrl}/api/prices?${query}`, { signal: AbortSignal.timeout(8_000) })
        .then(async (upstream) => {
          const text = upstream.ok ? await upstream.text() : JSON.stringify({ error: "oracle" });
          if (res.headersSent) return;
          res.writeHead(upstream.ok ? 200 : 502, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(text);
        })
        .catch(() => sendJson(res, 502, { error: "oracle" }));
      return;
    }

    if (url.pathname === "/oracle/hashprice" && req.method === "GET") {
      fetch(`${oracleUrl}/api/hashprice`, { signal: AbortSignal.timeout(8_000) })
        .then(async (upstream) => {
          const text = await upstream.text();
          if (res.headersSent) return;
          res.writeHead(upstream.status, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(text);
        })
        .catch(() => sendJson(res, 502, { error: "oracle" }));
      return;
    }

    if (url.pathname === "/oracle/hashprice/attestation" && req.method === "GET") {
      const startBlock = url.searchParams.get("startBlock") ?? "";
      const endBlock = url.searchParams.get("endBlock") ?? "";
      if (!/^[0-9]{1,9}$/.test(startBlock) || !/^[0-9]{1,9}$/.test(endBlock)) {
        sendJson(res, 400, { error: "startBlock and endBlock required" });
        return;
      }
      fetch(`${oracleUrl}/api/hashprice/attestation?startBlock=${startBlock}&endBlock=${endBlock}`, {
        signal: AbortSignal.timeout(10_000),
      })
        .then(async (upstream) => {
          const text = await upstream.text();
          if (res.headersSent) return;
          res.writeHead(upstream.status, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(text);
        })
        .catch(() => sendJson(res, 502, { error: "oracle" }));
      return;
    }

    if (url.pathname === "/builder" && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(302, {
        ...SECURITY_HEADERS,
        location: `/builder/${url.search}`,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (url.pathname.startsWith("/api/v1/")) {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...SECURITY_HEADERS,
          ...API_CORS_HEADERS,
          "cache-control": "no-store",
        });
        res.end();
        return;
      }
      if (req.method !== "GET" && req.method !== "POST") {
        res.writeHead(405, {
          ...SECURITY_HEADERS,
          ...API_CORS_HEADERS,
          allow: "GET, POST, OPTIONS",
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      const ip = clientIp(req);
      const isRfqPost = req.method === "POST" && (url.pathname === "/api/v1/rfq" || url.pathname === "/api/v1/rfq/batch");
      const isActionPost = req.method === "POST" && !isRfqPost;
      if (isRfqPost && !allowSlidingIp(apiRfqHits, ip, 30)) {
        res.writeHead(429, {
          ...SECURITY_HEADERS,
          ...API_CORS_HEADERS,
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "Too many quote requests. Try again shortly." }));
        return;
      }
      if (isActionPost && !allowSlidingIp(apiActionHits, ip, 10)) {
        res.writeHead(429, {
          ...SECURITY_HEADERS,
          ...API_CORS_HEADERS,
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "Too many action requests. Try again shortly." }));
        return;
      }
      const targetPath = url.pathname.slice("/api".length);
      const upstreamUrl = `${deskUrl}${targetPath}${url.search}`;
      const forwardHeaders = {
        "x-sovereign-client": `ip:${ip}`,
      };
      if (req.method === "GET") {
        fetch(upstreamUrl, { headers: forwardHeaders, signal: AbortSignal.timeout(10_000) })
          .then(async (upstream) => {
            const text = await upstream.text();
            if (res.headersSent) return;
            res.writeHead(upstream.status, {
              ...SECURITY_HEADERS,
              ...API_CORS_HEADERS,
              "content-type": "application/json; charset=utf-8",
              "cache-control": upstream.headers.get("cache-control") || "no-store",
            });
            res.end(text);
          })
          .catch(() => {
            if (res.headersSent) return;
            res.writeHead(502, {
              ...SECURITY_HEADERS,
              ...API_CORS_HEADERS,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(JSON.stringify({ error: "desk" }));
          });
        return;
      }
      const maxBytes = isRfqPost ? 16_384 : 4_096;
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          if (!tooBig) {
            tooBig = true;
            res.writeHead(413, {
              ...SECURITY_HEADERS,
              ...API_CORS_HEADERS,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(JSON.stringify({ error: "body too large" }));
            req.destroy();
          }
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooBig || res.headersSent) return;
        const rawBody = Buffer.concat(chunks).toString("utf8");
        fetch(upstreamUrl, {
          method: "POST",
          headers: { ...forwardHeaders, "content-type": "application/json" },
          body: rawBody,
          signal: AbortSignal.timeout(25_000),
        })
          .then(async (upstream) => {
            const text = await upstream.text();
            if (res.headersSent) return;
            res.writeHead(upstream.status, {
              ...SECURITY_HEADERS,
              ...API_CORS_HEADERS,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(text);
          })
          .catch(() => {
            if (res.headersSent) return;
            res.writeHead(502, {
              ...SECURITY_HEADERS,
              ...API_CORS_HEADERS,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(JSON.stringify({ error: "desk" }));
          });
      });
      return;
    }

    if (url.pathname === "/api/pools" && req.method === "GET") {
      fetch(`${deskUrl}/pools`, { signal: AbortSignal.timeout(8_000) })
        .then(async (upstream) => {
          const text = await upstream.text();
          if (res.headersSent) return;
          res.writeHead(upstream.status, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(text);
        })
        .catch(() => sendJson(res, 502, { error: "desk" }));
      return;
    }

    if (url.pathname === "/api/pools/orders" && req.method === "GET") {
      const address = url.searchParams.get("address")?.trim() ?? "";
      if (!address || !/^[a-z0-9]{10,120}$/.test(address)) {
        sendJson(res, 400, { error: "address required" });
        return;
      }
      fetch(`${deskUrl}/pools/orders?address=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(8_000) })
        .then(async (upstream) => {
          const text = await upstream.text();
          if (res.headersSent) return;
          res.writeHead(upstream.status, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(text);
        })
        .catch(() => sendJson(res, 502, { error: "desk" }));
      return;
    }

    if (url.pathname === "/api/pools/quote" && req.method === "POST") {
      if (!allowPoolQuote(clientIp(req))) {
        sendJson(res, 429, { error: "Too many quote requests. Try again shortly." });
        return;
      }
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 4096) {
          if (!tooBig) {
            tooBig = true;
            sendJson(res, 413, { error: "body too large" });
            req.destroy();
          }
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooBig || res.headersSent) return;
        const rawBody = Buffer.concat(chunks).toString("utf8");
        fetch(`${deskUrl}/pools/quote`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: rawBody,
          signal: AbortSignal.timeout(10_000),
        })
          .then(async (upstream) => {
            const text = await upstream.text();
            if (res.headersSent) return;
            res.writeHead(upstream.status, {
              ...SECURITY_HEADERS,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(text);
          })
          .catch(() => sendJson(res, 502, { error: "desk" }));
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        ...SECURITY_HEADERS,
        allow: "GET, HEAD",
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }

    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    if (rel.includes("\0")) {
      sendJson(res, 400, { error: "bad request" });
      return;
    }
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.resolve(siteRoot, rel.replace(/^\/+/, ""));
    const ext = path.extname(file).toLowerCase();
    if (ext === ".map" || !file.startsWith(siteRoot + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("not found");
      return;
    }

    const hashed = (ext === ".js" || ext === ".css") && url.search.length > 1;
    const gzip = (ext === ".html" || ext === ".js" || ext === ".css") && /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-store",
      ...(gzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(file);
    stream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    if (gzip) {
      const gz = createGzip();
      gz.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(gz).pipe(res);
    } else {
      stream.pipe(res);
    }
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(PORTS.page, "0.0.0.0", () => resolve(srv));
  });
}

async function oracleUp(key) {
  startService("oracle", "oracle/main.ts", {
    ...networkEnv(),
    ORACLE_KEY: key.oracleKey,
    ORACLE_ADMIN: key.admin,
    SAMPLE_MS: process.env.SAMPLE_MS?.trim() || "20000",
    ...(process.env.HASHPRICE_API_URL?.trim() ? { HASHPRICE_API_URL: process.env.HASHPRICE_API_URL.trim() } : {}),
    DATA_DIR: path.join(home, "oracle"),
    HOST: "127.0.0.1",
    PORT: String(PORTS.oracle),
  });
  return until(async () => {
    const body = (await fetchJson(`${oracleUrl}/api/status`)).body;
    return Array.isArray(body.pubkeys) && body.pubkeys.length > 0 && body;
  }, "Starting oracle…");
}

async function deskUp(key, oraclePubkey) {
  const deskEnv = {
    ...networkEnv(),
    DESK_KEY: key.deskKey,
    DESK_ADMIN: process.env.DESK_ADMIN?.trim() || key.admin,
    ORACLE_ADMIN: key.admin,
    ORACLE_PUBKEY: oraclePubkey,
    ORACLE_URL: oracleUrl,
    ...(key.backupPubkey ? { BACKUP_EMULATOR_PUBKEY: key.backupPubkey } : {}),
    DATA_DIR: path.join(home, "desk"),
    HOST: "127.0.0.1",
    PORT: String(PORTS.desk),
  };
  for (const name of [
    "DESK_DRAIN",
    "DESK_STRIKE_CAP",
    "DESK_TOTAL_CAP",
    "DESK_SPREAD_BPS",
    "DESK_CLOSE_SPREAD_BPS",
    "DESK_MAX_BUILDER_FEE_BPS",
    "DESK_HTTP_RFQ_RPM",
    "DESK_RENEWAL_WINDOW_S",
    "TRUST_PROXY_HOPS",
    "DESK_VOL",
    "DESK_ALLOWED_KINDS",
    "DESK_ALLOWED_SIDES",
    "DESK_MIN_TENOR_S",
    "DESK_MAX_TENOR_S",
    "DESK_POOLS_ENABLED",
    "DESK_POOL_TENORS",
    "DESK_POOL_MAX_UNITS",
    "DESK_HASHPRICE_SPREAD_BPS",
    "HASHPRICE_API_URL",
    "DESK_LOG",
  ]) {
    const val = process.env[name]?.trim();
    if (val) deskEnv[name] = val;
  }
  startService("desk", "desk/main.ts", deskEnv);
  statusState.stage = "desk";
  return until(async () => {
    const body = (await fetchJson(`${deskUrl}/status`)).body;
    return body.pubkey && body.address && body;
  }, "Starting desk…");
}

function settlerUp(pinnedDeskPubkey) {
  startService("settler", "settle/main.ts", {
    ...networkEnv(),
    ORACLE_URL: oracleUrl,
    DESK_PUBKEYS: process.env.DESK_PUBKEYS?.trim() || pinnedDeskPubkey,
    POSITIONS: path.join(home, "desk", "positions.json"),
    DATA_DIR: path.join(home, "settler"),
    HOST: "127.0.0.1",
    PORT: String(PORTS.settler),
  });
}

async function watchDesk() {
  for (;;) {
    try {
      const oracleStatus = (await fetchJson(`${oracleUrl}/api/status`)).body;
      const latestTime = oracleStatus?.latest?.time;
      if (typeof latestTime === "number" && Number.isFinite(latestTime) && latestTime > 0) {
        statusState.oracle.latestAt = latestTime;
      }
    } catch {
      // Keep last oracle reading.
    }
    try {
      const desk = (await fetchJson(`${deskUrl}/status`)).body;
      if (desk.address) {
        statusState.desk.address = desk.address;
        statusState.desk.balance = String(desk.balance ?? "0");
        statusState.stage = BigInt(desk.balance ?? 0) > 0n ? "ready" : "fund-desk";
      }
      if (desk.pools && typeof desk.pools === "object") {
        statusState.pools = {
          enabled: Boolean(desk.pools.enabled),
          deployed: Number(desk.pools.deployed ?? 0),
        };
      }
    } catch {
      // Keep last status reading.
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

preflight();
const key = keys();
const initialOraclePubkey = getPublicKey(Uint8Array.from(Buffer.from(key.oracleKey, "hex")));
const deskPubkey = getPublicKey(Uint8Array.from(Buffer.from(key.deskKey, "hex")));
statusState.oracle.pubkey = initialOraclePubkey;
statusState.desk.pubkey = deskPubkey;

say(`Sovereign · ${netId} · data in ${home}`);
buildPage(key, initialOraclePubkey);
await startPageServer(path.join(home, "site"));
say(`Page listening on http://0.0.0.0:${PORTS.page}/ (healthcheck /healthz)`);

const oracle = await oracleUp(key);
const liveOraclePubkey = oracle.pubkeys[0];
if (liveOraclePubkey !== initialOraclePubkey) {
  statusState.oracle.pubkey = liveOraclePubkey;
  buildPage(key, liveOraclePubkey);
}
const desk = await deskUp(key, liveOraclePubkey);
statusState.desk.address = desk.address;
statusState.desk.balance = String(desk.balance ?? "0");
statusState.stage = BigInt(desk.balance ?? 0) > 0n ? "ready" : "fund-desk";

settlerUp(desk.pubkey || deskPubkey);
void watchDesk();

say("");
say("Sovereign services running:");
say(`  Page    http://0.0.0.0:${PORTS.page}/`);
say(`  Oracle  ${oracleUrl}/api/status  (pubkey ${liveOraclePubkey})`);
say(`  Desk    ${deskUrl}/status        (pubkey ${desk.pubkey})`);
say(`  Float   ${desk.address} (${desk.balance} sats)`);
say(`  Settler http://127.0.0.1:${PORTS.settler}/status`);
