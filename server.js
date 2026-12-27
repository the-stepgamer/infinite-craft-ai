// server.js — Fastify + Groq
require("dotenv").config();
const fastify = require("fastify")({ logger: true, bodyLimit: 1024 });

const GROQ_API_KEY = process.env.GROQ_API_KEY;
if (!GROQ_API_KEY) throw new Error("GROQ_API_KEY is required");

const GROQ_MODEL = "openai/gpt-oss-20b";
const PLAYER_COOLDOWN_MS = 800;
const GLOBAL_LIMIT_PER_MINUTE = 60; // protects your Groq quota

const cache = new Map();
const lastByPlayer = new Map();
let recentCalls = [];

// Returns how many ms to wait, or 0 if the call is allowed
function rateLimit(userId) {
  const now = Date.now();
  const wait = (lastByPlayer.get(userId) || 0) + PLAYER_COOLDOWN_MS - now;
  if (wait > 0) return wait;
  recentCalls = recentCalls.filter((t) => now - t < 60000);
  if (recentCalls.length >= GLOBAL_LIMIT_PER_MINUTE) return 60000 - (now - recentCalls[0]);
  lastByPlayer.set(userId, now);
  recentCalls.push(now);
  return 0;
}

setInterval(() => {
  const cutoff = Date.now() - PLAYER_COOLDOWN_MS;
  for (const [id, time] of lastByPlayer) if (time < cutoff) lastByPlayer.delete(id);
}, 60000).unref();

function extractResult(text) {
  if (!text) return null;
  let line = text.split("\n")[0].trim();
  line = line.split(/=|→|:/).pop().trim();
  line = line.replace(/^[^\p{L}\p{Extended_Pictographic}]+/u, "");
  return line || null;
}

async function callGroq(a, b) {
  const TEMPERATURE = 0.9; // lower = predictable, higher = more surprising

async function callGroq(a, b) {
  const prompt = `You are the crafting engine of a game like Little Alchemy 2.
Combine two elements into ONE new element that helps the player progress.

Rules:
- The result must be different from both inputs.
- Two identical elements make something bigger or more advanced.
- Prefer simple, concrete nouns that can be combined further.
- Move forward: nature, then life, then people, tools and inventions.
- Avoid just joining the two input words.
- Use 1 or 2 words.
- If the result could be sexual, explicit or inappropriate, reply exactly: Unknown

Output only: [one related emoji] [Result Name]

Examples:
Water/Water → 🏞️ Lake
Fire/Fire → ⚡ Energy
Earth/Earth → ⛰️ Mountain
Water/Earth → 🟤 Mud
Rain/Earth → 🌱 Plant
Tree/Tree → 🌲 Forest

Now combine: "${a}/${b}"`;

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${GROQ_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: TEMPERATURE,
      max_completion_tokens: 500,
      reasoning_effort: "low",
      include_reasoning: false,
    }),
  });
  if (!res.ok) throw new Error(`Groq Error ${res.status}`);
  const data = await res.json();
  return extractResult(data.choices?.[0]?.message?.content?.trim());
}

const validName = (s) => typeof s === "string" && /^[\p{L}\p{N} '-]{1,40}$/u.test(s);

fastify.post("/merge", async (request, reply) => {
  const { element1, element2, userId } = request.body || {};
  if (!validName(element1) || !validName(element2) || !Number.isSafeInteger(userId)) {
    return reply.code(400).send({ error: "element1, element2 and userId are required" });
  }

  const key = [element1.toLowerCase(), element2.toLowerCase()].sort().join("+");
  if (cache.has(key)) return { result: cache.get(key) }; // cache hits are free

  const wait = rateLimit(userId);
  if (wait > 0) return reply.code(429).send({ error: "Too many requests", retryAfterMs: wait });

  try {
    const result = await callGroq(element1, element2);
    if (result) cache.set(key, result);
    return { result };
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({ error: "Groq API error" });
  }
});

fastify.listen({ port: Number(process.env.PORT) || 3000, host: "0.0.0.0" }, (err) => {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
});
