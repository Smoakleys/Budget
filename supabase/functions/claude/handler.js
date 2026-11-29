// Margin's Claude proxy. The app calls this instead of api.anthropic.com, so users don't need their own API key.
// The owner's Anthropic key lives only in the function's secrets (ANTHROPIC_API_KEY) and never reaches a phone.
// Guards: signed-in users only, one server-chosen model, a max_tokens cap, a body-size cap, a per-user daily limit,
// and a hard monthly dollar budget across everyone (AI_MONTHLY_BUDGET_USD) so usage stays inside the owner's credits.
// The model is AI_MODEL (default Claude Haiku 5.5, the cheapest); whatever model the app asks for is replaced.
// $ per million tokens. Cache reads/writes are charged at >= input price here, so the estimate never runs low.
// Haiku 5.5 is $0.10/$0.50 for prompts up to 100K tokens and $0.50/$2.50 beyond (third pair).
export const PRICES = {'claude-haiku-5-5':[0.10, 0.50, 0.50, 2.50], 'claude-sonnet-5-5':[2, 10], 'claude-opus-5-5':[4, 20]};
const MAX_TOKENS = 8000, MAX_BODY = 8 * 1024 * 1024;
const cost = (model, inTok, outTok) => { const p = PRICES[model], big = p.length > 2 && inTok > 100000;
  const [i, o] = big ? p.slice(2) : p; return (inTok * i + outTok * o) / 1e6; };
const month = () => new Date().toISOString().slice(0, 7);

function cors(req){
  const h = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    // Echo what the browser asks for: "*" doesn't cover Authorization, and the SDK sends several x-stainless-* headers.
    'Access-Control-Allow-Headers': req.headers.get('Access-Control-Request-Headers') || 'authorization, content-type, anthropic-version, anthropic-beta',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'request-id, x-should-retry',
  });
  return h;
}
const fail = (req, status, type, message) => new Response(JSON.stringify({type:'error', error:{type, message}}),
  {status, headers: (()=>{ const h = cors(req); h.set('Content-Type','application/json'); if (status===429) h.set('x-should-retry','false'); return h; })()});   // limits aren't worth retrying

export async function handle(req, env, fetchImpl = fetch){
  if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors(req)});
  if (req.method !== 'POST' || !new URL(req.url).pathname.endsWith('/v1/messages')) return fail(req, 404, 'not_found_error', 'Only POST /v1/messages is served here.');
  if (!env.ANTHROPIC_API_KEY) return fail(req, 500, 'api_error', 'The proxy has no ANTHROPIC_API_KEY secret set.');

  // Who is asking: verify the session token with Supabase Auth.
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return fail(req, 401, 'authentication_error', 'Sign in to use Copilot.');
  const who = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/user`, {headers: {Authorization: `Bearer ${token}`, apikey: env.SUPABASE_ANON_KEY}});
  if (!who.ok) return fail(req, 401, 'authentication_error', 'Your session expired. Sign in again.');
  const user = await who.json();
  if (!user?.id) return fail(req, 401, 'authentication_error', 'Sign in to use Copilot.');

  const raw = await req.text();
  if (raw.length > MAX_BODY) return fail(req, 413, 'request_too_large', 'That request is too large.');
  let body; try{ body = JSON.parse(raw); }catch(e){ return fail(req, 400, 'invalid_request_error', 'Body must be JSON.'); }
  const model = env.AI_MODEL || 'claude-haiku-5-5';
  if (!PRICES[model]) return fail(req, 500, 'api_error', `AI_MODEL ${model} has no price set in handler.js.`);
  body.model = model;
  if (model === 'claude-haiku-5-5') delete body.fallbacks;   // no server-side refusal fallback on Haiku
  if (!(body.max_tokens > 0) || body.max_tokens > MAX_TOKENS) body.max_tokens = MAX_TOKENS;
  if (body.stream) return fail(req, 400, 'invalid_request_error', 'Streaming is not enabled on this proxy.');

  // Daily limit per user, counted atomically in Postgres (see supabase/setup.sql: ai_bump).
  const limit = +env.AI_DAILY_LIMIT || 150;
  const bump = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/ai_bump`, {method: 'POST',
    headers: {apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({uid: user.id})});
  if (!bump.ok) return fail(req, 500, 'api_error', 'Usage counter unavailable.');
  const used = await bump.json();
  if (used > limit) return fail(req, 429, 'rate_limit_error', `Daily Copilot limit reached (${limit}). It resets at midnight UTC.`);

  // Monthly budget: refuse unless the worst case of this call still fits (input ~ bytes/3 tokens, output = max_tokens).
  const rpc = (fn, args) => fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {method: 'POST',
    headers: {apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(args)});
  const budget = env.AI_MONTHLY_BUDGET_USD != null && env.AI_MONTHLY_BUDGET_USD !== '' ? +env.AI_MONTHLY_BUDGET_USD : 5;
  const sp = await rpc('ai_spend_get', {m: month()}); if (!sp.ok) return fail(req, 500, 'api_error', 'Spend counter unavailable.');
  const spent = (+(await sp.json()) || 0) / 1e6, worst = cost(model, Math.ceil(raw.length / 3), body.max_tokens);
  if (spent + worst > budget) return fail(req, 429, 'rate_limit_error', 'Monthly Copilot budget reached. Offline answers still work, and Claude is back next month.');

  const url = 'https://api.anthropic.com/v1/messages' + (new URL(req.url).searchParams.get('beta') === 'true' ? '?beta=true' : '');
  const headers = {'x-api-key': env.ANTHROPIC_API_KEY, 'content-type': 'application/json',
    'anthropic-version': req.headers.get('anthropic-version') || '2023-06-01'};
  const beta = req.headers.get('anthropic-beta'); if (beta) headers['anthropic-beta'] = beta;
  if (model === 'claude-haiku-5-5' && headers['anthropic-beta']) headers['anthropic-beta'] = headers['anthropic-beta'].split(',').map(x=>x.trim()).filter(x=>!x.startsWith('server-side-fallback')).join(',') || undefined;
  if (!headers['anthropic-beta']) delete headers['anthropic-beta'];
  const res = await fetchImpl(url, {method: 'POST', headers, body: JSON.stringify(body)});
  const text = await res.text();
  // Charge what was actually used (every billed token kind, at input price or higher).
  try{ const u = JSON.parse(text).usage;
    if (u){ const inTok = (u.input_tokens||0) + (u.cache_read_input_tokens||0) + 1.25 * (u.cache_creation_input_tokens||0);
      await rpc('ai_spend_add', {m: month(), micro: Math.ceil(cost(model, inTok, u.output_tokens||0) * 1e6)}); } }catch(e){}
  const out = cors(req); out.set('Content-Type', res.headers.get('content-type') || 'application/json');
  const rid = res.headers.get('request-id'); if (rid) out.set('request-id', rid);
  return new Response(text, {status: res.status, headers: out});
}
