// Supabase Edge Function entrypoint. Logic lives in handler.js so it can be tested with Node (tests/proxy.test.mjs).
import { handle } from './handler.js';
Deno.serve((req: Request) => handle(req, Deno.env.toObject()));
