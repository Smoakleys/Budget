# Free AI for Copilot (Gemini free tier)

Optional. With `AI_URL` empty in `index.html`, Copilot answers offline and nothing leaves the phone.

## Set up (about 10 minutes, $0)
1. **Google key that can't be billed.** Go to aistudio.google.com → Get API key → Create API key → *Create in a new project*.
   Don't add a billing account to that project. Without billing, Google can only refuse requests past the free quota; it can't charge.
2. **Cloudflare Worker (free plan).** dash.cloudflare.com → Workers & Pages → Create → Worker → name it `margin-ai` → Deploy →
   Edit code → replace everything with `worker.js` → Deploy.
3. **Secret.** Worker → Settings → Variables and Secrets → Add → type *Secret*, name `GEMINI_API_KEY`, value = the key.
4. Copy the Worker's URL (like `https://margin-ai.<you>.workers.dev`) into `AI_URL` in `index.html`.

## How it keeps to $0 and protects data
- The app computes every number. It sends Gemini its totals (budgets, balances, plan, forecast) and its own answer,
  never individual transactions, store names or loan names. Gemini only rewrites that into plain English.
- If Gemini's reply contains a number that isn't in the facts, the app shows its own answer instead.
- Free-tier prompts may be used by Google to improve its products. That's why only totals are sent.
- Limits: 20 questions per device per hour, 60 per IP, only from the app's own site. When the free quota is used up
  (it differs by model and changes over time), the Worker tries the next free model, then the app falls back to offline.
- Optional variables: `GEMINI_MODEL` (pin a model), `ALLOWED_ORIGINS`, `PER_DEVICE_PER_HOUR`, `PER_IP_PER_HOUR`.

Tests: `node tests/worker.test.mjs`, `node tests/gemini-e2e.test.mjs` (needs `python3 -m http.server 8765` in the repo root).
