import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

const [MOCK_PORT, PAGE_PORT, APP_PORT, APP_PRIVATE_PORT] = await Promise.all(
  Array.from({ length: 4 }, freePort),
);

const PAGE_HTML = `<!doctype html>
<html>
  <head><title>Qux Test Article</title>
  <style>body { color: red; }</style></head>
  <body>
    <header>Navigation that should disappear</header>
    <h1>Qux test article</h1>
    <p>The quick brown fox jumps over the lazy dog.</p>
    <p>Unique marker: QUXMARKER-4242.</p>
    <script>var DECOY = "DECOY-SCRIPT-SHOULD-NOT-APPEAR";</script>
  </body>
</html>`;

const children = [];

function start(server, port) {
  children.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

const mockLLM = (await import("node:http")).createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const last = [...messages].reverse().find((m) => m.role === "user")?.content || "";
    const reply = last.includes("QUXMARKER-4242")
      ? "GROUNDED: the page contains QUXMARKER-4242."
      : `ANSWER: ${last.slice(0, 80)}`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "mock",
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: reply } }],
    }));
  });
});

const pageServer = (await import("node:http")).createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE_HTML);
});

await start(mockLLM, MOCK_PORT);
await start(pageServer, PAGE_PORT);

function spawnApp(port, extraEnv = {}) {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), AI_API_URL: `http://127.0.0.1:${MOCK_PORT}/v1`, AI_MODEL: "mock", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.logs = [];
  child.stdout.on("data", (chunk) => child.logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => child.logs.push(String(chunk)));
  children.push(child);
  child.__port = port;
  return child;
}

const app = spawnApp(APP_PORT, { ALLOW_PRIVATE_URLS: "1" });
const appPrivate = spawnApp(APP_PRIVATE_PORT);

async function waitHealthy(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const app = children.find((c) => c.__port === port);
  throw new Error(`app on ${port} did not become healthy\n${(app?.logs || []).join("")}`);
}

async function chat(port, payload) {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

try {
  await waitHealthy(APP_PORT);
  await waitHealthy(APP_PRIVATE_PORT);

  const health = await fetch(`http://127.0.0.1:${APP_PORT}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.linkMode, true);

  const home = await fetch(`http://127.0.0.1:${APP_PORT}/`);
  assert.equal(home.status, 200);
  assert.equal((await home.text()).includes("LinkMind"), true);

  const widget = await fetch(`http://127.0.0.1:${APP_PORT}/widget.js`);
  assert.equal(widget.status, 200);
  assert.equal(widget.headers.get("content-type").includes("javascript"), true);
  assert.equal((await widget.text()).includes("linkmind-fab"), true);

  const noLink = await chat(APP_PORT, { message: "hello there" });
  assert.equal(noLink.status, 200);
  assert.equal(noLink.body.usedLink, false);
  assert.ok(noLink.body.reply.startsWith("ANSWER:"));

  const withLink = await chat(APP_PORT, {
    message: "What is the unique marker?",
    link: `http://127.0.0.1:${PAGE_PORT}/page`,
  });
  assert.equal(withLink.status, 200);
  assert.equal(withLink.body.usedLink, true);
  assert.ok(withLink.body.reply.includes("GROUNDED"));
  assert.ok(withLink.body.reply.includes("QUXMARKER-4242"));
  assert.ok(withLink.body.sourceChars > 50);

  const noMessage = await chat(APP_PORT, {});
  assert.equal(noMessage.status, 400);
  assert.ok(noMessage.body.error);

  const badLink = await chat(APP_PORT, { message: "hi", link: "ftp://example.com" });
  assert.equal(badLink.status, 400);

  const badJson = await fetch(`http://127.0.0.1:${APP_PORT}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(badJson.status, 400);

  const blocked = await chat(APP_PRIVATE_PORT, {
    message: "hi",
    link: `http://127.0.0.1:${PAGE_PORT}/page`,
  });
  assert.equal(blocked.status, 502);
  assert.ok(blocked.body.error.includes("private address"));

  console.log("smoke: all checks passed");
  console.log("  grounded reply:", withLink.body.reply);
  console.log("  sourceChars:", withLink.body.sourceChars);
} finally {
  for (const child of children) {
    try {
      if (typeof child.close === "function") child.close();
      if (typeof child.kill === "function") child.kill("SIGKILL");
    } catch {
      // ignore cleanup errors
    }
  }
}
