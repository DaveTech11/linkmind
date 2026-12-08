import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dns from "node:dns/promises";
import { extractText } from "./lib/extract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const PORT = Number(process.env.PORT || 3000);
const AI_API_URL = (process.env.AI_API_URL || "https://text.pollinations.ai/openai").replace(
  /\/chat\/completions\/?$/,
  "",
);
const AI_MODEL = process.env.AI_MODEL || "openai";
const AI_API_KEY = process.env.AI_API_KEY || "";
const CHAT_API_KEY = process.env.CHAT_API_KEY || "";
const ALLOW_PRIVATE_URLS = process.env.ALLOW_PRIVATE_URLS === "1";
const MAX_BODY = 32 * 1024;
const UA = "LinkMind/1.0";

const PAGE_TTL = 10 * 60_000;
const MAX_PAGE_BYTES = 400_000;
const pageCache = new Map();
const rateBuckets = new Map();

function rateOk(ip, name, limit, windowMs) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || { chat: [], link: [] };
  const recent = bucket[name].filter((t) => now - t < windowMs);
  if (recent.length >= limit) {
    rateBuckets.set(ip, bucket);
    return false;
  }
  recent.push(now);
  bucket[name] = recent;
  rateBuckets.set(ip, bucket);
  return true;
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, x-api-key",
  });
  res.end(body);
}

function blockedV4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function blockedIp(ip) {
  if (ip.includes(":")) {
    if (ip === "::1" || ip === "::") return true;
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return blockedV4(mapped[1]);
    return ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80");
  }
  return blockedV4(ip);
}

async function assertPublicUrl(raw) {
  if (ALLOW_PRIVATE_URLS) return;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("only http(s) links are supported");
  }
  const host = url.hostname;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("that host is not allowed");
  }
  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  for (const entry of addresses) {
    if (blockedIp(entry.address)) throw new Error("that link points at a private address");
  }
}

async function readPage(rawUrl) {
  let current = rawUrl;
  for (let hop = 0; hop < 4; hop += 1) {
    await assertPublicUrl(current);
    const response = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: {
        "user-agent": `${UA} (+https://github.com/) Mozilla/5.0 compatible`,
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
      },
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("the page sent an unreadable redirect");
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) throw new Error(`the page returned HTTP ${response.status}`);

    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("application/xhtml")) {
      throw new Error("that link is not a web page");
    }

    let buffer = Buffer.alloc(0);
    for await (const chunk of response.body) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_PAGE_BYTES) break;
    }
    const { title, text } = extractText(buffer.toString("utf8"));
    return { title: title || new URL(current).hostname, text };
  }
  throw new Error("the page kept redirecting");
}

async function askModelPOST(messages) {
  const response = await fetch(`${AI_API_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(AI_API_KEY ? { authorization: `Bearer ${AI_API_KEY}` } : {}),
    },
    body: JSON.stringify({
      model: AI_MODEL,
      messages,
      temperature: 0.3,
      max_tokens: 800,
    }),
    signal: AbortSignal.timeout(45_000),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `model returned HTTP ${response.status}`);
  }
  const reply = data.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error("the model returned an empty answer");
  return reply;
}

const FALLBACK_GET =
  process.env.AI_FALLBACK_GET === "1" ||
  (/pollinations\.ai/i.test(AI_API_URL) && process.env.AI_FALLBACK_GET !== "0");

async function askModelGET(messages) {
  const prompt = messages
    .map((item) => (item.role === "system" ? `System: ${item.content}` : item.content))
    .join(" ")
    .replace(/\s+/g, " ");
  const url = `https://text.pollinations.ai/${encodeURIComponent(prompt.slice(0, 6000))}?model=${encodeURIComponent(AI_MODEL)}`;
  const response = await fetch(url, {
    headers: { "user-agent": UA },
    signal: AbortSignal.timeout(45_000),
  });
  const text = (await response.text()).trim();
  if (!response.ok) throw new Error(`free model returned HTTP ${response.status}: ${text.slice(0, 200)}`);
  if (!text) throw new Error("the model returned an empty answer");
  return text;
}

async function askModel(messages) {
  try {
    return await askModelPOST(messages);
  } catch (error) {
    if (FALLBACK_GET && /free limit|budget|quota/i.test(error.message)) {
      try {
        return await askModelGET(messages);
      } catch (fallbackError) {
        throw new Error(`${error.message} (fallback: ${fallbackError.message})`);
      }
    }
    throw error;
  }
}

const SYSTEM_PROMPT = [
  "You are LinkMind, a fast, friendly assistant.",
  "Answer in plain language: short paragraphs or tight bullets. No fluff, no restating the question.",
  "If a source page is included, answer primarily from it. Quote short exact phrases when they help.",
  "If the page does not contain the answer, say what it does cover, then answer from general knowledge if you can.",
  "If you do not know, say so plainly. Never invent facts, numbers, quotes, or links.",
  "Keep it under about 140 words unless the question clearly needs more detail.",
].join(" ");

function buildMessages(message, history, page) {
  const withPage = Boolean(page);
  const messages = [{ role: "system", content: SYSTEM_PROMPT }];
  const historyLimit = withPage ? 6 : 8;
  const contentLimit = withPage ? 500 : 1200;

  for (const item of history.slice(-historyLimit)) {
    messages.push({ role: item.role, content: item.content.slice(0, contentLimit) });
  }

  if (page) {
    const pageText = page.text.slice(0, 8000);
    messages.push({
      role: "user",
      content: `Answer using the source page below. If the answer is not on the page, say so plainly, then answer from general knowledge if you can.\n\nSOURCE: ${page.title}\n\n${pageText}\n\n---\n\nQUESTION: ${message.slice(0, 2000)}`,
    });
  } else {
    messages.push({ role: "user", content: message.slice(0, 4000) });
  }

  return messages;
}

async function handleChat(req, res, ip) {
  if (!rateOk(ip, "chat", 30, 60_000)) {
    return json(res, 429, { error: "too many questions, slow down for a minute" });
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return json(res, 413, { error: "request too large" });
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return json(res, 400, { error: "invalid JSON body" });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(res, 400, { error: "body must be a JSON object" });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return json(res, 400, { error: "message is required" });
  if (message.length > 4000) return json(res, 400, { error: "message must be 4000 characters or fewer" });

  let link = "";
  if (body.link !== undefined && body.link !== null && body.link !== "") {
    if (typeof body.link !== "string" || body.link.length > 2048) {
      return json(res, 400, { error: "link must be a string URL" });
    }
    try {
      const parsed = new URL(body.link);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad protocol");
      link = parsed.href;
    } catch {
      return json(res, 400, { error: "link must be an http(s) URL" });
    }
  }

  const history = Array.isArray(body.history)
    ? body.history
        .filter(
          (item) =>
            item &&
            (item.role === "user" || item.role === "assistant") &&
            typeof item.content === "string",
        )
        .slice(-12)
    : [];

  let page = null;
  if (link) {
    if (!rateOk(ip, "link", 8, 60_000)) {
      return json(res, 429, { error: "too many link reads, slow down for a minute" });
    }
    const cached = pageCache.get(link);
    if (cached && cached.expires > Date.now()) {
      page = cached.value;
    } else {
      try {
        const fetched = await readPage(link);
        pageCache.set(link, { value: fetched, expires: Date.now() + PAGE_TTL });
        page = fetched;
      } catch (error) {
        return json(res, 502, { error: `could not read that link: ${error.message}` });
      }
    }
  }

  try {
    const reply = await askModel(buildMessages(message, history, page));
    return json(res, 200, {
      reply,
      model: AI_MODEL,
      usedLink: Boolean(page),
      sourceChars: page ? page.text.length : 0,
    });
  } catch (error) {
    const message = /free limit reached|budget|too long/i.test(error.message)
      ? `${error.message} — set AI_API_KEY for a model key, or use a shorter link.`
      : error.message;
    return json(res, 502, { error: `model error: ${message}` });
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const STATIC = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/styles.css": "styles.css",
  "/widget.js": "widget.js",
};

async function serveStatic(res, pathname) {
  const file = STATIC[pathname];
  if (!file) {
    const body = "Not found";
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end(body);
  }
  try {
    const data = await readFile(path.join(PUBLIC_DIR, file));
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
      "content-length": data.length,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  const ip = req.socket.remoteAddress || "unknown";
  const origin = `http://${req.headers.host || `localhost:${PORT}`}`;

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, authorization, x-api-key",
      });
      return res.end();
    }

    const url = new URL(req.url, origin);

    if (url.pathname === "/api/health" && req.method === "GET") {
      return json(res, 200, { ok: true, model: AI_MODEL, linkMode: true, time: Date.now() });
    }

    if (url.pathname === "/api/chat") {
      if (req.method !== "POST") return json(res, 405, { error: "use POST" });
      if (CHAT_API_KEY) {
        const supplied = req.headers["x-api-key"] || "";
        const auth = req.headers.authorization || "";
        const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (supplied !== CHAT_API_KEY && bearer !== CHAT_API_KEY) {
          return json(res, 401, { error: "invalid API key" });
        }
      }
      return handleChat(req, res, ip);
    }

    if (req.method === "GET") return serveStatic(res, url.pathname);

    return json(res, 404, { error: "not found" });
  } catch (error) {
    return json(res, 500, { error: "internal error" });
  }
});

server.listen(PORT, () => {
  console.log(`LinkMind listening on http://localhost:${PORT} (model: ${AI_MODEL})`);
});
