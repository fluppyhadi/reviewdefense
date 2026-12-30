
// Cloudflare Worker: /api/analyze, /api/status, /api/redeem,
// /api/paddle-webhook. Everything else comes from the public/ folder.
//
// Required Worker settings:
// - GEMINI_API_KEY (secret)
// - USERS (KV namespace binding)
// - PADDLE_WEBHOOK_SECRET (secret)
//
// Optional:
// - GEMINI_MODEL
// - BUY_URL

// ---------- Paddle configuration ----------
const PADDLE_PRICE_ID = "pri_01mb38c0ghdbhny32s94v0zv0c";
const PADDLE_CREDITS_PER_PACK = 20;

// Airbnb policy library. Paraphrased from Airbnb's "Authentic and trustworthy reviews" policy
// (https://www.airbnb.com/help/article/2673), read on 30 Dec 2026. Policies change: re-check now and then.
const REVIEWS_POLICY = "https://www.airbnb.com/help/article/2673";
const REMOVAL_FORM = "https://www.airbnb.com/resolution/review_dispute/intro";

const POLICIES = {
  irrelevant: {
    name: "Reviews that are irrelevant",
    summary: "A review must be about the listing and based on the reviewer's own first-hand experience of the reservation. A guest who never arrived, or cancelled for reasons unrelated to the listing, has no first-hand experience.",
    url: REVIEWS_POLICY,
  },
  fake: {
    name: "Reviews that are fake",
    summary: "A review must come from someone who took part in a real reservation.",
    url: REVIEWS_POLICY,
  },
  extortion: {
    name: "Reviews involving bias, deception, extortion, incentivization, or pressure",
    summary: "Guests and hosts may not threaten a negative review to get a refund or compensation, and reviews may not be given or withheld in exchange for something of value.",
    url: REVIEWS_POLICY,
  },
  competition: {
    name: "Reviews used to harm competition",
    summary: "Reviews of listings the reviewer is directly affiliated with or competes with are not allowed.",
    url: REVIEWS_POLICY,
  },
  retaliatory: {
    name: "Reviews that are retaliatory",
    summary: "A review is retaliatory only if the reviewer broke a policy, was told about it, and then left a biased review because they were reported. Reviews that merely discuss a refund or claim are not automatically retaliatory.",
    url: REVIEWS_POLICY,
  },
  content_policy: {
    name: "Reviews that violate the Content Policy",
    summary: "Reviews may not contain explicit, discriminatory, harmful or illegal content.",
    url: "https://www.airbnb.com/help/article/546",
  },
};

const POLICY_TEXT = Object.entries(POLICIES)
  .map(([id, p]) => `- ${id}: "${p.name}". ${p.summary}`)
  .join("\n");

const SYSTEM = `You help short-term rental hosts handle a bad guest review. The platform is Airbnb.
Rules:
- Never invent facts. Use only what the host provides. If a detail is missing, write a neutral line or a [placeholder] instead.
- Never promise removal. Airbnb removes a review only for a clear violation of one policy in the POLICY LIBRARY below. These do NOT qualify: disagreeing with the star rating, a review that mentions things outside the host's control, or subjective opinions such as "the kitchen was cramped". Airbnb generally does not mediate disputes about whether a review is accurate; the host can post a public response instead.
- Choose policy_id ONLY from the library ids. If no policy clearly fits the review text and the host's notes, use "none" and action "reply_only". Never invent a policy name.
- "retaliatory" needs the host to say that the guest broke a rule, was notified, and was reported before the review. Without that, do not choose it.
- The public reply must be calm, short (60-110 words), non-defensive, written for future guests who will read it.
- Only when action is "report", write removal_subject and removal_request as an email-style message the host can paste into Airbnb's review dispute form or send to support: one line identifying the review [review date, reservation code], the exact policy name from the library, 2-4 factual points linking specific wording of the review (or the host's notes) to that policy, and a polite request to remove it, offering supporting documents. No emotion, no assessment of chances, no invented evidence. Use [placeholders] for details the host must fill in.
- For action "report", check_before_sending must say which evidence to attach (for example screenshots of messages with timestamps).
- If the review is positive or neutral, action is "no_action", removal fields are empty, public_reply is a short warm thank-you.
POLICY LIBRARY:
${POLICY_TEXT}
Return ONLY JSON with keys:
"action" ("report" | "reply_only" | "no_action"), "policy_id" (a library id or "none"), "category" (short string),
"removal_chance" ("low" | "medium" | "high"), "why" (2-3 sentences),
"matched_text" (array of up to 2 short phrases copied EXACTLY from the review that match the policy, or []),
"removal_subject" (string or empty), "removal_request" (string or empty), "public_reply" (string),
"check_before_sending" (array of 1-3 short strings).`;

function finalize(d, review) {
  const p = POLICIES[d.policy_id];

  if (d.action === "report" && !p) {
    d.action = "reply_only";
    d.removal_chance = "low";
    d.removal_subject = "";
    d.removal_request = "";
  }

  const hay = review.toLowerCase();

  const snippets = (Array.isArray(d.matched_text) ? d.matched_text : [])
    .map((t) => String(t).trim())
    .filter((t) => t.length > 3 && hay.includes(t.toLowerCase()))
    .slice(0, 2);

  if (d.action === "report" && p) {
    d.policy = {
      name: p.name,
      summary: p.summary,
      url: p.url,
    };
    d.matched_text = snippets;
    d.form_url = REMOVAL_FORM;
  } else {
    d.policy = null;
    d.matched_text = [];
    d.removal_subject = "";
    d.removal_request = "";
  }

  delete d.policy_id;
  return d;
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });

// ---------- Gemini analysis ----------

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

  if (review.length < 20) {
    return json({
      error: "Paste the full review (at least 20 characters).",
    }, 400);
  }

  if (review.length > 2500 || facts.length > 1500) {
    return json({
      error: "Text is too long. Keep the review under 2500 characters and your notes under 1500.",
    }, 400);
  }

  if (!env.GEMINI_API_KEY) {
    return json({
      error: "Server is missing GEMINI_API_KEY.",
    }, 500);
  }

  const prompt =
    `Star rating: ${stars || "not given"}\n\nGuest review:\n"""${review}"""\n\n` +
    `Host's notes on what actually happened:\n"""${facts || "none provided"}"""`;

  const models = [
    ...new Set([
      env.GEMINI_MODEL || "gemini-3.8-flash",
      "gemini-3.5-flash-lite",
    ]),
  ];

  const makePayload = (withThinking) =>
    JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.4,
        ...(withThinking
          ? { thinkingConfig: { thinkingLevel: "low" } }
          : {}),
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
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY,
            },
            body: makePayload(thinking),
          }
        );
      } catch {
        res = null;
      }

      if (res && res.ok) break;

      if (res && res.status === 400 && thinking) {
        thinking = false;
        continue;
      }

      const temporary =
        !res || [429, 500, 503, 504].includes(res.status);

      if (!temporary) break;

      await new Promise((r) => setTimeout(r, 1200));
    }

    if (res && res.ok) break;
  }

  if (!res) {
    return json({
      error: "Could not reach the AI service. Try again.",
    }, 502);
  }

  if (res.status === 429) {
    return json({
      error: "Free AI limit reached for now. Wait a minute and try again.",
    }, 429);
  }

  if (res.status === 503) {
    return json({
      error: "The AI service is busy right now. Please try again in a minute.",
    }, 503);
  }

  if (!res.ok) {
    return json({
      error: `AI service error (${res.status}).`,
    }, 502);
  }

  try {
    const data = await res.json();

    const text =
      data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("") || "";

    const clean = text.replace(/```json|```/g, "").trim();

    return json(finalize(JSON.parse(clean), review));
  } catch {
    return json({
      error: "The AI returned an unreadable answer. Try again.",
    }, 502);
  }
}

// ---------- Shared account and credit functions ----------

// KV binding USERS stores:
// user:<email> -> {freeUsed, credits}
// code:<CODE> -> credit amount
// paddle:transaction:<transaction_id> -> processed marker

const FREE_REVIEWS = 2;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const today = () => new Date().toISOString().slice(0, 10);

const safeUrl = (u) =>
  (/^(https:\/\/|mailto:)/i.test(u || "") ? u : "");

const clientIp = (req) =>
  req.headers.get("CF-Connecting-IP") || "unknown";

function cleanEmail(v) {
  const e = String(v || "").trim().toLowerCase();

  return e.length <= 120 && EMAIL_RE.test(e)
    ? e
    : null;
}

async function getUser(env, email) {
  const raw = await env.USERS.get("user:" + email);

  return raw ? JSON.parse(raw) : null;
}

const putUser = (env, email, u) =>
  env.USERS.put("user:" + email, JSON.stringify(u));

const balance = (u) => ({
  free: Math.max(0, FREE_REVIEWS - u.freeUsed),
  credits: u.credits,
});

async function bump(env, key) {
  const n = Number(await env.USERS.get(key)) + 1;

  await env.USERS.put(key, String(n), {
    expirationTtl: 172800,
  });

  return n;
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// ---------- Account status ----------

async function status(request, env) {
  const body = await readBody(request);
  const buy_url = safeUrl(env.BUY_URL);
  const email = cleanEmail(body?.email);

  if (!email) {
    return json({
      buy_url,
      balance: null,
    });
  }

  const user =
    (await getUser(env, email)) || {
      freeUsed: 0,
      credits: 0,
    };

  return json({
    buy_url,
    balance: balance(user),
  });
}

// ---------- Metered analysis ----------

async function metered(request, env) {
  if (!env.USERS) {
    return json({
      error: "Server is missing the USERS storage binding.",
    }, 500);
  }

  const body = await readBody(request);

  if (!body) {
    return json({
      error: "Send valid JSON.",
    }, 400);
  }

  const email = cleanEmail(body.email);

  if (!email) {
    return json({
      error: "Enter a valid email address.",
    }, 400);
  }

  if (String(body.review || "").trim().length < 20) {
    return json({
      error: "Paste the full review (at least 20 characters).",
    }, 400);
  }

  const ip = clientIp(request);

  if ((await bump(env, `ipcalls:${ip}:${today()}`)) > 40) {
    return json({
      error: "Too many requests from this network today. Try again tomorrow.",
    }, 429);
  }

  let user = await getUser(env, email);

  if (!user) {
    if ((await bump(env, `ipnew:${ip}:${today()}`)) > 5) {
      return json({
        error: "Too many new accounts from this network today. Try again tomorrow.",
      }, 429);
    }

    user = {
      freeUsed: 0,
      credits: 0,
    };
  }

  let used;

  if (user.freeUsed < FREE_REVIEWS) {
    user.freeUsed++;
    used = "free";
  } else if (user.credits > 0) {
    user.credits--;
    used = "credit";
  } else {
    return json({
      error: "You have used your 2 free analyses. Redeem an access code or buy an analysis pack to continue.",
      needs_credits: true,
      buy_url: safeUrl(env.BUY_URL),
      balance: balance(user),
    }, 402);
  }

  await putUser(env, email, user);

  const res = await analyze(
    new Request(request.url, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    env
  );

  if (!res.ok) {
    // If the AI fails, return the review credit.
    const fresh = (await getUser(env, email)) || user;

    if (used === "free") {
      fresh.freeUsed = Math.max(0, fresh.freeUsed - 1);
    } else {
      fresh.credits++;
    }

    await putUser(env, email, fresh);

    return res;
  }

  const data = await res.json();

  return json({
    ...data,
    balance: balance((await getUser(env, email)) || user),
  });
}

// ---------- Access-code redemption ----------

async function redeem(request, env) {
  if (!env.USERS) {
    return json({
      error: "Server is missing the USERS storage binding.",
    }, 500);
  }

  const body = await readBody(request);

  const email = cleanEmail(body?.email);

  const code = String(body?.code || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 40);

  if (!email) {
    return json({
      error: "Enter a valid email address first.",
    }, 400);
  }

  if (code.length < 4) {
    return json({
      error: "Enter your access code.",
    }, 400);
  }

  if (
    (await bump(
      env,
      `ipredeem:${clientIp(request)}:${today()}`
    )) > 10
  ) {
    return json({
      error: "Too many attempts. Try again tomorrow.",
    }, 429);
  }

  const raw = await env.USERS.get("code:" + code);
  const n = Number(raw);

  if (!raw || !(n > 0)) {
    return json({
      error: "That code is not valid or was already used.",
    }, 400);
  }

  await env.USERS.delete("code:" + code);

  const user =
    (await getUser(env, email)) || {
      freeUsed: 0,
      credits: 0,
    };

  user.credits += n;

  await putUser(env, email, user);

  return json({
    added: n,
    balance: balance(user),
  });
}

// ---------- Paddle webhook signature verification ----------

async function verifyPaddleSignature(request, rawBody, secret) {
  const header = request.headers.get("Paddle-Signature");

  if (!header || !secret) return false;

  const parts = {};

  for (const part of header.split(";")) {
    const [key, value] = part.trim().split("=");

    if (key && value) {
      if (key === "h1") {
        if (!parts.h1) parts.h1 = [];
        parts.h1.push(value);
      } else {
        parts[key] = value;
      }
    }
  }

  const timestamp = parts.ts;
  const signatures = parts.h1 || [];

  if (!timestamp || signatures.length === 0) {
    return false;
  }

  const timestampNumber = Number(timestamp);

  if (!Number.isFinite(timestampNumber)) {
    return false;
  }

  // Reject timestamps more than five minutes away from the current time.
  // Transaction-level deduplication below also helps prevent replayed events.
  const age = Math.abs(Date.now() / 1000 - timestampNumber);

  if (age > 300) {
    return false;
  }

  const signedPayload = `${timestamp}:${rawBody}`;

  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"]
  );

  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(signedPayload)
  );

  const expectedSignature = Array.from(
    new Uint8Array(signatureBuffer)
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  // Constant-time comparison.
  const matches = signatures.some((signature) => {
    if (signature.length !== expectedSignature.length) {
      return false;
    }

    let difference = 0;

    for (let i = 0; i < expectedSignature.length; i++) {
      difference |=
        expectedSignature.charCodeAt(i) ^
        signature.charCodeAt(i);
    }

    return difference === 0;
  });

  return matches;
}

// ---------- Paddle transaction fulfillment ----------

async function paddleWebhook(request, env) {
  if (!env.USERS) {
    return json({
      error: "Server is missing the USERS storage binding.",
    }, 500);
  }

  if (!env.PADDLE_WEBHOOK_SECRET) {
    return json({
      error: "Server is missing PADDLE_WEBHOOK_SECRET.",
    }, 500);
  }

  // IMPORTANT: Read the raw body before parsing JSON.
  const rawBody = await request.text();

  const validSignature = await verifyPaddleSignature(
    request,
    rawBody,
    env.PADDLE_WEBHOOK_SECRET
  );

  if (!validSignature) {
    return json({
      error: "Invalid Paddle webhook signature.",
    }, 401);
  }

  let event;

  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({
      error: "Invalid webhook JSON.",
    }, 400);
  }

  // Ignore other event types safely.
  if (event.event_type !== "transaction.completed") {
    return json({
      received: true,
      ignored: true,
    });
  }

  const transaction = event.data;

  if (!transaction || transaction.status !== "completed") {
    return json({
      error: "Transaction is not completed.",
    }, 400);
  }

  const transactionId = String(transaction.id || "").trim();

  if (!transactionId) {
    return json({
      error: "Missing transaction ID.",
    }, 400);
  }

  // Only grant credits for the configured product price.
  const lineItems = Array.isArray(transaction.line_items)
    ? transaction.line_items
    : [];

  const matchingItems = lineItems.filter(
    (item) => item.price_id === PADDLE_PRICE_ID
  );

  if (matchingItems.length === 0) {
    return json({
      error: "The transaction does not contain the configured price.",
    }, 400);
  }

  const quantity = matchingItems.reduce(
    (total, item) => total + Number(item.quantity || 0),
    0
  );

  if (
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 100
  ) {
    return json({
      error: "Invalid purchase quantity.",
    }, 400);
  }

  // Prefer the email passed through Paddle Checkout customData.
  // Fall back to the transaction's customer email if available.
  const email = cleanEmail(
    transaction.custom_data?.email ||
    transaction.customer?.email
  );

  if (!email) {
    return json({
      error: "Could not identify the purchaser's email address.",
    }, 400);
  }

  const creditsToAdd = PADDLE_CREDITS_PER_PACK * quantity;

  const transactionKey = `paddle:transaction:${transactionId}`;

  // Best-effort duplicate protection using KV.
  // KV is eventually consistent and does not support atomic transactions.
  // This reduces ordinary duplicate deliveries but cannot guarantee
  // protection against simultaneous webhook requests.
  const alreadyProcessed = await env.USERS.get(transactionKey);

  if (alreadyProcessed) {
    return json({
      received: true,
      duplicate: true,
    });
  }

  const user =
    (await getUser(env, email)) || {
      freeUsed: 0,
      credits: 0,
    };

  user.credits += creditsToAdd;

  await putUser(env, email, user);

  // Record the transaction after credit delivery.
  // A later retry will normally see this marker and avoid adding credits again.
  await env.USERS.put(
    transactionKey,
    JSON.stringify({
      email,
      credits: creditsToAdd,
      eventId: event.event_id || null,
      processedAt: new Date().toISOString(),
    })
  );

  return json({
    received: true,
    credited: true,
    credits_added: creditsToAdd,
  });
}

// ---------- API routes ----------

const routes = {
  "/api/analyze": metered,
  "/api/status": status,
  "/api/redeem": redeem,
  "/api/paddle-webhook": paddleWebhook,
};

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    const handler = routes[pathname];

    if (handler) {
      if (request.method !== "POST") {
        return json({
          error: "Use POST.",
        }, 405);
      }

      return handler(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};
