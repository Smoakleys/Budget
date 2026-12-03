// Margin's free AI helper: a Cloudflare Worker that turns the app's own numbers into a plain-English answer with
// Gemini's free tier. Paste this file into a new Worker (dashboard -> Workers -> Create -> Edit code) and add the secret
// GEMINI_API_KEY. Make that key in Google AI Studio on a project with NO billing account, so it can never be charged.
//
// What it does and doesn't do:
// - The app computes every number. Gemini gets those facts (totals only, never raw transactions) and only explains them.
// - No sign-in. Requests are limited per device and per IP, and only accepted from the app's own site (ALLOWED_ORIGINS).
// - When Google's free quota is used up it answers 429 and the app shows its offline answer instead.
// Optional settings (Worker -> Settings -> Variables): GEMINI_MODEL (pin one model), ALLOWED_ORIGINS (comma list),
// PER_DEVICE_PER_HOUR (default 20), PER_IP_PER_HOUR (default 60).

const API = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_BODY = 24 * 1024;
const SYSTEM = `You are Copilot inside Margin, a personal budgeting app. You explain the user's finances in plain, warm, direct English.
Rules:
- FACTS were computed by the app and are correct. Use only numbers that appear in FACTS. Never calculate, estimate or invent a number.
- If ENGINE_ANSWER is present, it is the app's own answer to the question: keep its verdict and numbers, and make it clearer and more useful.
- If the question needs a number that isn't in FACTS, say so and suggest the What-if simulator in the app.
- Be brief: 2 to 5 short sentences, or a short list. Use **bold** for the single most important number. No headings, no disclaimers.
- You are not a licensed advisor; don't mention it unless asked about investing or taxes.`;

// Nothing is stored or logged: no console output, no KV, no cache. The only state is this in-memory hourly counter,
// keyed by a SHA-256 hash of the device id / IP (never the raw values), which disappears when the isolate does.
// Also turn off Workers Logs (Worker -> Settings -> Observability) so Cloudflare doesn't keep request records.
const hits = new Map();   // best-effort per-isolate counter; the Rate Limiting binding (RATE_LIMITER) is used when present
const hash = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
function over(key, limit){
  const hour = Math.floor(Date.now() / 3.6e6), k = key + ':' + hour, n = (hits.get(k) || 0) + 1; hits.set(k, n);
  if (hits.size > 5000) for (const x of hits.keys()) if (!x.endsWith(':' + hour)) hits.delete(x);
  return n > limit;
}

let modelCache = {at: 0, list: []};
export const cooldown = new Map();   // model -> time it may be tried again (after a timeout, 429 or 503)
const MODEL_MS = 9000, TOTAL_MS = 28000, COOL_MS = 10 * 60 * 1000;
// Picks free text models the key can use, best first: newest Flash, then Flash-Lite, then Gemma. GEMINI_MODEL pins one.
export async function models(env, fetchImpl){
  if (env.GEMINI_MODEL) return env.GEMINI_MODEL.split(',').map(s => s.trim()).filter(Boolean);
  if (modelCache.list.length && Date.now() - modelCache.at < 6 * 3.6e6) return modelCache.list;
  const r = await fetchImpl(`${API}/models?pageSize=200`, {headers: {'x-goog-api-key': env.GEMINI_API_KEY}});
  if (!r.ok) throw Object.assign(new Error('model list failed'), {status: r.status});
  const all = ((await r.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, '')).filter(n => !/preview|exp|image|tts|live|audio|embed|vision|thinking|computer|robotics/.test(n));
  const ver = n => parseFloat((n.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1]);
  const rank = n => /^gemini-[\d.]+-flash$/.test(n) ? 0 : /^gemini-[\d.]+-flash-lite$/.test(n) ? 1 : /^gemma-/.test(n) && /it$/.test(n) ? 2 : 9;
  const list = all.filter(n => rank(n) < 9).sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a) || a.length - b.length);
  modelCache = {at: Date.now(), list: list.slice(0, 5)};
  return modelCache.list;
}

// Gemini 2.5 takes a thinking budget (0 = off); Gemini 3 and later take a level, where 'minimal' is the lowest.
export const thinking = m => /^gemma/.test(m) ? null : /^gemini-2\./.test(m) ? {thinkingBudget: 0} : {thinkingLevel: 'minimal'};

const json = (obj, status, cors) => new Response(JSON.stringify(obj), {status, headers: {...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});

export async function handle(req, env, fetchImpl = fetch){
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || 'https://smoakleys.github.io').split(',').map(s => s.trim());
  const ok = allowed.includes(origin);
  const cors = ok ? {'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin'} : {};
  if (req.method === 'OPTIONS') return new Response(null, {status: ok ? 204 : 403, headers: cors});
  if (!ok) return json({error: 'origin not allowed'}, 403, cors);
  if (req.method !== 'POST' || !new URL(req.url).pathname.endsWith('/ask')) return json({error: 'not found'}, 404, cors);
  if (!env.GEMINI_API_KEY) return json({error: 'GEMINI_API_KEY is not set'}, 500, cors);

  const raw = await req.text(); if (raw.length > MAX_BODY) return json({error: 'too large'}, 413, cors);
  let b; try{ b = JSON.parse(raw); }catch(e){ return json({error: 'bad json'}, 400, cors); }
  const q = String(b.question || '').slice(0, 500).trim(), device = String(b.device || '').slice(0, 64);
  if (!q || !/^[a-z0-9]{8,64}$/i.test(device) || typeof b.facts !== 'object') return json({error: 'bad request'}, 400, cors);

  const ip = req.headers.get('CF-Connecting-IP') || 'ip';
  const limited = async (key, n) => env.RATE_LIMITER ? !(await env.RATE_LIMITER.limit({key})).success : over(key, n);
  if (await limited('d:' + await hash(device), +env.PER_DEVICE_PER_HOUR || 20) || await limited('i:' + await hash(ip), +env.PER_IP_PER_HOUR || 60))
    return json({error: 'limit', fallback: true, message: "You've asked a lot this hour. Here's the offline answer."}, 429, cors);

  const user = `FACTS:\n${JSON.stringify(b.facts)}\n\n${b.engine ? `ENGINE_ANSWER:\n${String(b.engine).slice(0, 2000)}\n\n` : ''}QUESTION:\n${q}`;
  let list; try{ list = await models(env, fetchImpl); }catch(e){ return json({error: 'models', fallback: true}, 502, cors); }
  // Models that recently hung or ran out go last, so a slow model costs at most one user one wait.
  const t0 = Date.now(), order = [...list].sort((a, b) => ((cooldown.get(a) || 0) > t0) - ((cooldown.get(b) || 0) > t0));
  // tried lists each model and what happened (status code or 'timeout'), so a failure can be diagnosed with one request.
  const tried = [];
  for (const m of order){
    if (Date.now() - t0 > TOTAL_MS - 4000) break;
    const gemma = m.startsWith('gemma');
    const body = {contents: [{role: 'user', parts: [{text: gemma ? SYSTEM + '\n\n' + user : user}]}],
      generationConfig: {temperature: 0.3, maxOutputTokens: 2048}};
    if (!gemma) body.systemInstruction = {parts: [{text: SYSTEM}]};
    // Newer Flash models think before answering by default, which can take longer than the timeout on the free tier.
    // These answers only rephrase the app's numbers, so thinking is turned down. A model that rejects it is retried without.
    const think = thinking(m); if (think) body.generationConfig.thinkingConfig = think;
    let r = await call(m, body);
    if (r && r.status === 400 && think){ delete body.generationConfig.thinkingConfig; r = await call(m, body); }
    tried.push([m, r ? r.status : 'timeout']);
    if (!r){ cooldown.set(m, Date.now() + COOL_MS); continue; }   // too slow: try the next model
    if (r.status === 429 || r.status === 503 || r.status === 404 || r.status >= 520){ cooldown.set(m, Date.now() + COOL_MS); continue; }   // out of free quota, overloaded or gone: next
    if (!r.ok) return json({error: 'upstream ' + r.status, fallback: true, tried}, 502, cors);
    const j = await r.json(), c = j.candidates?.[0];
    const text = (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
    if (!text || c.finishReason === 'SAFETY'){ tried[tried.length - 1][1] = 'empty'; continue; }
    cooldown.delete(m); return json({text, model: m}, 200, cors);
  }
  return json({error: 'quota', fallback: true, tried, message: 'The free AI is out of answers for today. Here is the offline answer.'}, 429, cors);

  async function call(m, body){
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), Math.max(1, Math.min(+env.MODEL_TIMEOUT_MS || MODEL_MS, TOTAL_MS - (Date.now() - t0))));
    try{ return await fetchImpl(`${API}/models/${m}:generateContent`, {method: 'POST', signal: ctl.signal,
      headers: {'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json'}, body: JSON.stringify(body)}); }
    catch(e){ return null; }
    finally{ clearTimeout(timer); }
  }
}

export default { fetch: (req, env) => handle(req, env) };
