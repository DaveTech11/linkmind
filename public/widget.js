(function () {
  if (window.__linkmindWidgetLoaded) return;
  window.__linkmindWidgetLoaded = true;

  const script = document.currentScript;
  const origin = new URL(script.src).origin;

  const style = document.createElement("style");
  style.textContent = `
    .linkmind-fab {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483646;
      width: 56px; height: 56px; border-radius: 50%; border: 0;
      background: linear-gradient(135deg, #7c5cff, #22d3ee);
      color: #08090c; font-size: 24px; line-height: 1; cursor: pointer;
      box-shadow: 0 12px 34px rgba(0,0,0,.45);
    }
    .linkmind-fab:hover { filter: brightness(1.06); }
    .linkmind-frame {
      position: fixed; right: 20px; bottom: 88px; z-index: 2147483645;
      width: min(380px, calc(100vw - 40px)); height: 560px;
      border: 1px solid #202634; border-radius: 18px; overflow: hidden;
      background: #07080b; box-shadow: 0 24px 70px rgba(0,0,0,.6);
    }
    .linkmind-frame[hidden] { display: none; }
    @media (max-width: 480px) {
      .linkmind-frame { right: 12px; left: 12px; width: auto; bottom: 80px; height: min(620px, calc(100vh - 110px)); }
      .linkmind-fab { right: 14px; bottom: 16px; }
    }
  `;
  document.head.appendChild(style);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "linkmind-fab";
  button.setAttribute("aria-label", "Open LinkMind chat");
  button.textContent = "💬";

  const frame = document.createElement("iframe");
  frame.className = "linkmind-frame";
  frame.title = "LinkMind chat";
  frame.src = `${origin}/?embed=1`;
  frame.hidden = true;

  document.body.append(button, frame);

  let open = false;
  function toggle() {
    open = !open;
    frame.hidden = !open;
    button.textContent = open ? "✕" : "💬";
    button.setAttribute("aria-label", open ? "Close LinkMind chat" : "Open LinkMind chat");
  }

  button.addEventListener("click", toggle);

  window.addEventListener("message", (event) => {
    if (event.data?.type === "linkchat:reply") {
      window.dispatchEvent(new CustomEvent("linkchat:reply", { detail: event.data }));
    }
  });

  window.LinkChat = {
    ask(question, opts = {}) {
      const headers = { "content-type": "application/json" };
      if (opts.apiKey) headers["x-api-key"] = opts.apiKey;

      return fetch(`${origin}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          message: question,
          link: opts.link,
          history: opts.history,
        }),
      }).then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);
        window.postMessage({ type: "linkchat:reply", question, reply: data.reply }, "*");
        if (opts.onAnswer) opts.onAnswer(data.reply);
        return data.reply;
      });
    },
    open: toggle,
    close: () => {
      if (open) toggle();
    },
  };
})();
