# Accounts and Copilot backend (Supabase)

Everything here is optional. With `SYNC_URL`/`SYNC_KEY` empty in `index.html`, the app runs fully on the phone:
no accounts, Copilot answers offline, receipts are read on the phone. Nothing in this folder is used.

## 1. Accounts (free)
1. Create a project at supabase.com (free tier).
2. SQL Editor → New query → paste `setup.sql` → Run.
3. Authentication → Sign In / Providers → Email: turn **Confirm email** off.
4. Project Settings → API: copy the **Project URL** and the **anon / publishable** key into `SYNC_URL` / `SYNC_KEY` in `index.html`. Never the service_role key.

## 2. Copilot through the app (costs API money: a Claude subscription doesn't cover it)
Users who are signed in get Claude without their own key. Calls go through `functions/claude`, which holds the owner's
Anthropic API key and enforces:
- `AI_MONTHLY_BUDGET_USD` (default 5): a hard stop across all users. Before each call the worst case is checked against
  what's been spent this month; after it, the actual cost is recorded. At the cap, Copilot falls back to offline answers.
- `AI_DAILY_LIMIT` (default 150 calls per user per day).
- `AI_MODEL` (default `claude-haiku-5-5`, the cheapest). The app's requested model is ignored.

Setup: Edge Functions → Deploy a new function → name `claude`, paste `functions/claude/handler.js` (as handler.js) and
`functions/claude/index.ts`, and turn **Verify JWT** off (the function checks the session itself). Then Edge Functions →
Secrets: add `ANTHROPIC_API_KEY` (from console.anthropic.com) and optionally `AI_MONTHLY_BUDGET_USD`.
As a second safety net, set a monthly spend limit on the Anthropic Console too (Settings → Limits).

Anyone can still paste their own Claude API key in Settings → Copilot; those calls go straight to Anthropic and are
billed to them, never to the proxy.

Tests: `node tests/proxy.test.mjs`, `node tests/copilot.test.mjs` (needs `python3 -m http.server 8765` in the repo root).
