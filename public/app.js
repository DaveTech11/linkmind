const form = document.querySelector("#form");
const input = document.querySelector("#input");
const messagesEl = document.querySelector("#messages");
const statusEl = document.querySelector("#status");
const counter = document.querySelector("#counter");
const linkInput = document.querySelector("#link");
const sendBtn = document.querySelector("#send");
const clearBtn = document.querySelector("#clear");
const useLinkBtn = document.querySelector("#useLink");

const params = new URLSearchParams(location.search);
const embedded = params.get("embed") === "1";
if (embedded) document.body.classList.add("embed");

let history = [];
let busy = false;

const HOST = location.origin;

document.querySelectorAll("pre code, code").forEach((node) => {
  if (node.textContent.includes("YOUR-HOST")) {
    node.innerHTML = node.innerHTML.split("YOUR-HOST").join(HOST);
  }
});

function setStatus(text) {
  statusEl.textContent = text;
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function renderMarkdown(text) {
  const safe = escapeHtml(text);
  const withBlocks = safe.replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code) => `<pre><code>${code.trimEnd()}</code></pre>`);
  const withInline = withBlocks.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  const withBold = withInline.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return withBold
    .split(/\n{2,}/)
    .map((para) => `<p>${para.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

function addMessage(role, text) {
  const row = document.createElement("div");
  row.className = `row ${role}`;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.innerHTML = renderMarkdown(text);
  row.append(bubble);
  messagesEl.append(row);
  scrollToBottom();
  return row;
}

function showTyping() {
  const row = document.createElement("div");
  row.className = "row bot";
  row.id = "typing";
  row.innerHTML = '<div class="bubble typing"><i></i><i></i><i></i></div>';
  messagesEl.append(row);
  scrollToBottom();
  return row;
}

function notifyParent(message) {
  if (embedded && window.parent !== window) {
    window.parent.postMessage(message, "*");
  }
}

function notifyResize() {
  if (embedded && window.parent !== window) {
    window.parent.postMessage(
      { type: "linkchat:resize", height: document.documentElement.scrollHeight },
      "*",
    );
  }
}

input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  counter.textContent = `${input.value.length} / 4000`;
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  }
});

useLinkBtn.addEventListener("click", () => {
  const value = linkInput.value.trim();
  if (!value) {
    setStatus("Paste a link first, or just ask your question.");
    return;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad protocol");
    setStatus(`Link ready — ${url.hostname}. Send your question.`);
  } catch {
    setStatus("That link isn't a valid http(s) URL.");
  }
});

clearBtn.addEventListener("click", () => {
  messagesEl.replaceChildren();
  history = [];
  addMessage("bot", "Hi — ask me anything. You can also paste a link above and I'll answer from that page.");
  input.focus();
  notifyResize();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = input.value.trim();
  if (!question || busy) return;

  const link = linkInput.value.trim();
  if (link) {
    try {
      const url = new URL(link);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad protocol");
    } catch {
      setStatus("That link isn't a valid http(s) URL. Check it or clear it.");
      linkInput.focus();
      return;
    }
  }

  busy = true;
  sendBtn.disabled = true;
  input.value = "";
  input.style.height = "auto";
  counter.textContent = "0 / 4000";
  addMessage("user", question);
  const typing = showTyping();
  setStatus(link ? "Reading the page…" : "Thinking…");

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: question,
        link: link || undefined,
        history,
      }),
    });
    const data = await response.json().catch(() => ({}));
    typing.remove();

    if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);

    addMessage("assistant", data.reply);
    history.push({ role: "user", content: question }, { role: "assistant", content: data.reply });
    if (history.length > 12) history = history.slice(-12);
    setStatus(data.usedLink ? "Answered from the page." : "Answered.");
    notifyParent({ type: "linkchat:reply", question, reply: data.reply });
  } catch (error) {
    typing.remove();
    addMessage("assistant", `I couldn't get an answer: ${error.message}`);
    setStatus("Something went wrong. Try again in a moment.");
  } finally {
    busy = false;
    sendBtn.disabled = false;
    input.focus();
    notifyResize();
  }
});

counter.textContent = "0 / 4000";
if (embedded) input.focus();
