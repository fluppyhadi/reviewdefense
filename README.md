# Review Defense Kit

AI tool that helps short-term rental hosts handle a bad guest review: a read on whether it can be reported,
a removal request draft, and a calm public reply.

- `public/index.html`: the page
- `src/worker.js`: backend (`POST /api/analyze`, calls Gemini)
- `wrangler.jsonc`: Cloudflare Worker config

Secret needed in Cloudflare (never commit it): `GEMINI_API_KEY`.
Optional variable: `GEMINI_MODEL` (default in code: gemini-3.8-flash, backup: gemini-3.5-flash-lite).
