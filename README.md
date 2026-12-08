# LinkMind

An AI website you can reach through a link. Ask it a question, or give it a URL and it will
read the page and answer from that page. Your project can call it over HTTP and get the reply
back as JSON, or embed the floating chat widget.

No build step, no dependencies — Node 20+ and plain `fetch`.

## Run it

```bash
cd linkmind
node server.js
```

Open http://localhost:3000.

Set a model endpoint if you don't want the default:

```bash
AI_API_URL=https://api.openai.com/v1 \
AI_API_KEY=sk-... \
AI_MODEL=gpt-4o-mini \
node server.js
```

Defaults:

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | Render injects this. |
| `AI_API_URL` | `https://text.pollinations.ai/openai` | Base URL of an OpenAI-compatible `/chat/completions` endpoint. |
| `AI_MODEL` | `openai` | Model name for that endpoint. |
| `AI_API_KEY` | empty | Optional bearer token. |
| `CHAT_API_KEY` | empty | If set, `/api/chat` requires `x-api-key` or `Authorization: Bearer …`. |
| `ALLOW_PRIVATE_URLS` | off | Development only. Lets the link reader fetch localhost/private IPs. |

The default endpoint is free but rate-limited. If it answers with a budget/limit message, create a
free Pollinations key and set `AI_API_KEY`, or point `AI_API_URL`/`AI_MODEL` at a provider you have
an account with.

## API

`POST /api/chat`

```json
{
  "message": "What is this page about?",
  "link": "https://example.com/article",
  "history": [
    { "role": "user", "content": "Hi" },
    { "role": "assistant", "content": "Hello!" }
  ]
}
```

- `message` — required, max 4000 characters.
- `link` — optional. When present, the server fetches the page (max 8s, ~400KB, up to 3 redirects)
  and answers from the extracted text.
- `history` — optional. Last 12 user/assistant messages are kept.

Response:

```json
{
  "reply": "The page is about …",
  "model": "openai",
  "usedLink": true,
  "sourceChars": 12345
}
```

Errors are JSON: `{"error": "..."}` with a 400/401/429/502 status.

CORS is open, so a browser in your project can call it directly. If you set `CHAT_API_KEY`, send it
as `x-api-key` or a bearer token.

## Embed

Floating button on any page:

```html
<script src="https://YOUR-HOST/widget.js" defer></script>
```

Full-window iframe:

```html
<iframe src="https://YOUR-HOST/?embed=1" style="width:100%;height:600px;border:0"></iframe>
```

From your own JavaScript, with no widget:

```js
const reply = await fetch("https://YOUR-HOST/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ message: "Hello" }),
}).then((r) => r.json());

console.log(reply.reply);
```

The widget also posts `{ type: "linkchat:reply", question, reply }` to the parent window after each
answer, and exposes `window.LinkChat.ask(question, { onAnswer, link, history, apiKey })`.

## How link reading works

1. The URL is checked against private/link-local addresses (SSRF guard) and redirects are followed
   manually with re-checks.
2. The HTML is trimmed to ~400KB, scripts/styles/noscript are removed, tags are stripped, and the
   text is capped at 30,000 characters.
3. The text goes into the prompt as a `SOURCE` block; the model answers primarily from it and says
   when the page doesn't cover the question.
4. Pages are cached for 10 minutes per URL.

Rate limits: 30 questions/minute and 8 link reads/minute per IP.

## Deploy to Render

The included `render.yaml` defines a free web service. Push this folder to a GitHub repo, then either
use the Render dashboard's New → Blueprint flow or point the Render CLI at the repo. Set `AI_API_KEY`
in the service environment if you want a model key beyond the free default.

## Files

- `server.js` — HTTP API, static serving, SSRF guard, rate limits, caching.
- `lib/extract.js` — HTML to readable text.
- `public/` — the chat UI, embed widget, and styles.
- `test/smoke.mjs` — end-to-end test against a mock model and a local page.
