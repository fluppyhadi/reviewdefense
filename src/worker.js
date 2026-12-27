// Cloudflare Worker: serves /api/analyze, everything else comes from the public/ folder.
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/analyze") {
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);
      return analyze(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
