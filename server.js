// UncAi website server.
// Serves the chat page and forwards messages to a free AI service.
// Your API key stays here on the server (in the AI_API_KEY setting) and never reaches visitors.
//
// Works with any service that speaks the common "chat completions" format.
// Pick one with the AI_PROVIDER setting: "gemini" (default) or "groq".

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

const PROVIDERS = {
  gemini: { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: "gemini-3.8-flash" },
  groq: { url: "https://api.groq.com/openai/v1/chat/completions", model: "openai/gpt-oss-120b" },
};

// ---- Settings you can change ------------------------------------------------
const PROVIDER = PROVIDERS[(process.env.AI_PROVIDER || "gemini").toLowerCase()] || PROVIDERS.gemini;
const API_URL = process.env.AI_API_URL || PROVIDER.url;
const MODEL = process.env.AI_MODEL || PROVIDER.model;
const API_KEY = process.env.AI_API_KEY || "";
const MAX_REPLY_TOKENS = 1500;        // UncAi keeps replies short anyway
const MAX_MESSAGE_CHARS = 2000;       // longest message a visitor can send
const MAX_HISTORY = 20;               // how many past messages UncAi remembers
const MESSAGES_PER_MINUTE = 8;        // stops one person spamming
const FREE_PER_DAY = Number(process.env.FREE_PER_DAY) || 60;

// Paid plans. Each Lemon Squeezy product "variant" maps to a daily message limit.
// Put the variant IDs and checkout links from your Lemon Squeezy dashboard in these settings.
const PLANS = [
  { name: "Plus", perDay: 150, price: "$3/month", variant: process.env.LS_VARIANT_PLUS, checkout: process.env.LS_CHECKOUT_PLUS },
  { name: "Max", perDay: 250, price: "$5/month", variant: process.env.LS_VARIANT_MAX, checkout: process.env.LS_CHECKOUT_MAX },
];
const LS_STORE_ID = process.env.LS_STORE_ID || "";
// -----------------------------------------------------------------------------

const PERSONA = fs.readFileSync(path.join(here, "persona.txt"), "utf8").trim();
const PAGE = fs.readFileSync(path.join(here, "index.html"));

// ---- Daily message counting ----------------------------------------------------
// Counts reset at midnight UTC. They are saved to counts.json so a restart doesn't wipe them
// (on hosts without a lasting disk they reset when the server restarts).
const COUNTS_FILE = path.join(here, "counts.json");
const today = () => new Date().toISOString().slice(0, 10);
let counts = { day: today(), used: {} };
try { const c = JSON.parse(fs.readFileSync(COUNTS_FILE, "utf8")); if (c.day === counts.day) counts = c; } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(COUNTS_FILE, JSON.stringify(counts), () => {}); } }, 15_000).unref();
function usedToday(id) { if (counts.day !== today()) counts = { day: today(), used: {} }; return counts.used[id] || 0; }
function addUse(id) { usedToday(id); counts.used[id] = (counts.used[id] || 0) + 1; dirty = true; }

const recentHits = new Map();
function tooFast(id) {
  const now = Date.now();
  const r = (recentHits.get(id) || []).filter((t) => now - t < 60_000);
  r.push(now); recentHits.set(id, r);
  return r.length > MESSAGES_PER_MINUTE;
}
setInterval(() => { const now = Date.now(); for (const [k, r] of recentHits) if (!r.some((t) => now - t < 60_000)) recentHits.delete(k); }, 300_000).unref();

// ---- License keys (paid plans) ---------------------------------------------------
// Buyers get a license key by email from Lemon Squeezy and paste it into UncAi.
const keyCache = new Map(); // key -> { plan, until }
async function planForKey(key) {
  if (!key || key.length > 100) return null;
  const hit = keyCache.get(key);
  if (hit && hit.until > Date.now()) return hit.plan;
  let plan = null;
  try {
    const r = await fetch(process.env.LS_VALIDATE_URL || "https://api.lemonsqueezy.com/v1/licenses/validate", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ license_key: key }),
    });
    const j = await r.json();
    const ok = j.valid && j.license_key?.status === "active" && (!LS_STORE_ID || String(j.meta?.store_id) === LS_STORE_ID);
    if (ok) plan = PLANS.find((p) => p.variant && String(j.meta?.variant_id) === String(p.variant)) || null;
  } catch (err) {
    console.error("License check failed:", err.message);
    if (hit) return hit.plan; // keep the last answer if Lemon Squeezy is briefly unreachable
  }
  keyCache.set(key, { plan, until: Date.now() + 30 * 60_000 }); // re-check every 30 minutes
  return plan;
}

async function whoIs(req, key) {
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress;
  const plan = key ? await planForKey(key) : null;
  if (plan) return { id: "key:" + key, limit: plan.perDay, plan: plan.name, badKey: false };
  return { id: "ip:" + ip, limit: FREE_PER_DAY, plan: "Free", badKey: !!key };
}

function cleanHistory(raw) {
  if (!Array.isArray(raw)) return null;
  const msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS).trim() }))
    .filter((m) => m.content)
    .slice(-MAX_HISTORY);
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  const out = [];
  for (const m of msgs) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + m.content;
    else out.push({ ...m });
  }
  if (!out.length || out[out.length - 1].role !== "user") return null;
  return out;
}

function readBody(req, limit = 100_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

async function chat(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { body = null; }
  const messages = body && cleanHistory(body.messages);
  if (!messages) return sendJson(res, 400, { error: "bad_request" });

  const who = await whoIs(req, typeof body.key === "string" ? body.key.trim() : "");
  if (who.badKey) return sendJson(res, 403, { error: "bad_key" });
  if (tooFast(who.id)) return sendJson(res, 429, { error: "rate_limited" });
  const used = usedToday(who.id);
  if (used >= who.limit) return sendJson(res, 429, { error: "daily_limit", plan: who.plan, limit: who.limit });
  if (!API_KEY) return sendJson(res, 503, { error: "no_key" });

  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ctl.abort(); });

  let upstream;
  try {
    upstream = await fetch(API_URL, {
      method: "POST",
      signal: ctl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        max_tokens: MAX_REPLY_TOKENS,
        messages: [{ role: "system", content: PERSONA }, ...messages],
      }),
    });
  } catch (err) {
    if (ctl.signal.aborted) return;
    console.error("Could not reach the AI service:", err.message);
    return sendJson(res, 502, { error: "upstream" });
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.error(`AI service said ${upstream.status}:`, detail.slice(0, 500));
    // 429 here means the free daily/minute allowance is used up
    return sendJson(res, upstream.status === 429 ? 429 : 502, { error: upstream.status === 429 ? "busy" : "upstream" });
  }

  addUse(who.id);
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
    "X-Uncai-Left": String(Math.max(0, who.limit - used - 1)), "X-Uncai-Plan": who.plan, "X-Uncai-Limit": String(who.limit),
  });
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of upstream.body) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const data = t.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const piece = JSON.parse(data).choices?.[0]?.delta?.content;
          if (piece) res.write(piece);
        } catch { /* ignore partial or odd lines */ }
      }
    }
  } catch (err) {
    if (ctl.signal.aborted) return;
    console.error("Stream broke:", err.message);
    res.write("\u0000ERROR");
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "POST" && url.pathname === "/api/chat") return chat(req, res);
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PAGE);
  }
  if (url.pathname === "/health") return sendJson(res, 200, { ok: true });
  if (req.method === "GET" && url.pathname === "/api/plans") {
    return sendJson(res, 200, {
      freePerDay: FREE_PER_DAY,
      plans: PLANS.filter((p) => p.checkout && /^https:\/\//.test(p.checkout)).map(({ name, perDay, price, checkout }) => ({ name, perDay, price, checkout })),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/status") {
    let key = "";
    try { key = String(JSON.parse(await readBody(req)).key || "").trim(); } catch {}
    const who = await whoIs(req, key);
    if (who.badKey) return sendJson(res, 403, { error: "bad_key" });
    return sendJson(res, 200, { plan: who.plan, limit: who.limit, left: Math.max(0, who.limit - usedToday(who.id)) });
  }
  res.writeHead(404); res.end("not found");
});

server.listen(PORT, () => {
  if (!API_KEY) console.warn("Warning: AI_API_KEY is not set, so UncAi can't reply yet.");
  console.log(`UncAi is running at http://localhost:${PORT} using ${MODEL}`);
});
