// Cloudflare Worker: /api/analyze, /api/status, /api/redeem. Everything else comes from the public/ folder.
// Needs secret GEMINI_API_KEY (and optional GEMINI_MODEL) in the Worker's settings.

const SYSTEM = `You help short-term rental hosts respond to a bad guest review.
Rules:
- Never invent facts. Use only what the host provides. If a detail is missing, write a neutral line instead.
- Never promise the review will be removed. Removal is only plausible when a review breaks the platform's content policy (typical categories: irrelevant to the stay, retaliation or extortion, discriminatory or abusive language, private information, a stay that never happened). A review that is simply negative or unfair-but-honest usually stays up.
- Tell the host to confirm against the platform's current review policy, because rules change.
- The public reply must be calm, short (60-110 words), non-defensive, written for future guests who will read it.
- Only write a removal request when removal_chance is "medium" or "high". Otherwise set removal_request to an empty string. Never put your own assessment of the chances inside the removal request: it must read as the host's own factual, polite request to the platform and name the specific policy category it relies on.
- If the review is positive or neutral (no complaint), action is "no_action", removal_request is empty, and public_reply is a short, warm thank-you.
Return ONLY JSON with keys:
"action" ("report" when removal_chance is medium or high; "reply_only" for a negative review that cannot realistically be removed; "no_action" for positive or neutral reviews),
"category" (short string), "removal_chance" ("low" | "medium" | "high"), "why" (2-3 sentences),
"removal_request" (string, ready to paste, or empty), "public_reply" (string, ready to paste), "check_before_sending" (array of 1-3 short strings).`;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });

async function analyze(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Send valid JSON." }, 400);
  }

  const review = String(body.review || "").trim();
  const facts = String(body.facts || "").trim();
  const stars = String(body.stars || "").trim();

  if (review.length < 20) return json({ error: "Paste the full review (at least 20 characters)." }, 400);
  if (review.length > 2500 || facts.length > 1500)
    return json({ error: "Text is too long. Keep the review under 2500 characters and your notes under 1500." }, 400);
  if (!env.GEMINI_API_KEY) return json({ error: "Server is missing GEMINI_API_KEY." }, 500);

  const prompt =
    `Star rating: ${stars || "not given"}\n\nGuest review:\n"""${review}"""\n\n` +
    `Host's notes on what actually happened:\n"""${facts || "none provided"}"""`;

  // Try the main model first, then a backup. Low "thinking" keeps answers fast.
  // If a model rejects that setting (400), retry once without it. Retry once on temporary errors.
  const models = [...new Set([env.GEMINI_MODEL || "gemini-3.8-flash", "gemini-3.5-flash-lite"])];
  const makePayload = (withThinking) =>
    JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.4,
        ...(withThinking ? { thinkingConfig: { thinkingLevel: "low" } } : {}),
      },
    });

  let res = null;
  for (const model of models) {
    let thinking = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
            body: makePayload(thinking),
          }
        );
      } catch {
        res = null;
      }
      if (res && res.ok) break;
      if (res && res.status === 400 && thinking) { thinking = false; continue; }
      const temporary = !res || [429, 500, 503, 504].includes(res.status);
      if (!temporary) break; // e.g. 404 wrong model name: go straight to the next model
      await new Promise((r) => setTimeout(r, 1200));
    }
    if (res && res.ok) break;
  }

  if (!res) return json({ error: "Could not reach the AI service. Try again." }, 502);
  if (res.status === 429)
    return json({ error: "Free AI limit reached for now. Wait a minute and try again." }, 429);
  if (res.status === 503)
    return json({ error: "The AI service is busy right now. Please try again in a minute." }, 503);
  if (!res.ok) return json({ error: `AI service error (${res.status}).` }, 502);

  try {
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const clean = text.replace(/```json|```/g, "").trim();
    return json(JSON.parse(clean));
  } catch {
    return json({ error: "The AI returned an unreadable answer. Try again." }, 502);
  }
}

// ---------- accounts: 2 free reviews, then credits ----------
// KV binding USERS stores: user:<email> -> {freeUsed, credits}, code:<CODE> -> credits (you add codes by hand).
const FREE_REVIEWS = 2;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const today = () => new Date().toISOString().slice(0, 10);
const safeUrl = (u) => (/^(https:\/\/|mailto:)/i.test(u || "") ? u : "");
const clientIp = (req) => req.headers.get("CF-Connecting-IP") || "unknown";

function cleanEmail(v) {
  const e = String(v || "").trim().toLowerCase();
  return e.length <= 120 && EMAIL_RE.test(e) ? e : null;
}
async function getUser(env, email) {
  const raw = await env.USERS.get("user:" + email);
  return raw ? JSON.parse(raw) : null;
}
const putUser = (env, email, u) => env.USERS.put("user:" + email, JSON.stringify(u));
const balance = (u) => ({ free: Math.max(0, FREE_REVIEWS - u.freeUsed), credits: u.credits });
async function bump(env, key) {
  const n = Number(await env.USERS.get(key)) + 1;
  await env.USERS.put(key, String(n), { expirationTtl: 172800 });
  return n;
}
async function readBody(request) {
  try { return await request.json(); } catch { return null; }
}

async function status(request, env) {
  const body = await readBody(request);
  const buy_url = safeUrl(env.BUY_URL);
  const email = cleanEmail(body?.email);
  if (!email) return json({ buy_url, balance: null });
  const user = (await getUser(env, email)) || { freeUsed: 0, credits: 0 };
  return json({ buy_url, balance: balance(user) });
}

async function metered(request, env) {
  if (!env.USERS) return json({ error: "Server is missing the USERS storage binding." }, 500);
  const body = await readBody(request);
  if (!body) return json({ error: "Send valid JSON." }, 400);
  const email = cleanEmail(body.email);
  if (!email) return json({ error: "Enter a valid email address." }, 400);
  if (String(body.review || "").trim().length < 20)
    return json({ error: "Paste the full review (at least 20 characters)." }, 400);

  const ip = clientIp(request);
  if ((await bump(env, `ipcalls:${ip}:${today()}`)) > 40)
    return json({ error: "Too many requests from this network today. Try again tomorrow." }, 429);

  let user = await getUser(env, email);
  if (!user) {
    if ((await bump(env, `ipnew:${ip}:${today()}`)) > 5)
      return json({ error: "Too many new accounts from this network today. Try again tomorrow." }, 429);
    user = { freeUsed: 0, credits: 0 };
  }

  let used;
  if (user.freeUsed < FREE_REVIEWS) { user.freeUsed++; used = "free"; }
  else if (user.credits > 0) { user.credits--; used = "credit"; }
  else
    return json({ error: "You have used your 2 free reviews. Redeem a credit code or buy credits to continue.",
      needs_credits: true, buy_url: safeUrl(env.BUY_URL), balance: balance(user) }, 402);
  await putUser(env, email, user);

  const res = await analyze(new Request(request.url, { method: "POST", body: JSON.stringify(body) }), env);
  if (!res.ok) { // the AI failed: give the review back
    const fresh = (await getUser(env, email)) || user;
    if (used === "free") fresh.freeUsed = Math.max(0, fresh.freeUsed - 1); else fresh.credits++;
    await putUser(env, email, fresh);
    return res;
  }
  const data = await res.json();
  return json({ ...data, balance: balance((await getUser(env, email)) || user) });
}

async function redeem(request, env) {
  if (!env.USERS) return json({ error: "Server is missing the USERS storage binding." }, 500);
  const body = await readBody(request);
  const email = cleanEmail(body?.email);
  const code = String(body?.code || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 40);
  if (!email) return json({ error: "Enter a valid email address first." }, 400);
  if (code.length < 4) return json({ error: "Enter your credit code." }, 400);
  if ((await bump(env, `ipredeem:${clientIp(request)}:${today()}`)) > 10)
    return json({ error: "Too many attempts. Try again tomorrow." }, 429);

  const raw = await env.USERS.get("code:" + code);
  const n = Number(raw);
  if (!raw || !(n > 0)) return json({ error: "That code is not valid or was already used." }, 400);
  await env.USERS.delete("code:" + code);
  const user = (await getUser(env, email)) || { freeUsed: 0, credits: 0 };
  user.credits += n;
  await putUser(env, email, user);
  return json({ added: n, balance: balance(user) });
}

const routes = { "/api/analyze": metered, "/api/status": status, "/api/redeem": redeem };

export default {
  async fetch(request, env) {
    const handler = routes[new URL(request.url).pathname];
    if (handler) {
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);
      return handler(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
