// server.js — Fastify + Cloudflare Workers AI
require("dotenv").config();
const fastify = require("fastify")({ logger: true, bodyLimit: 1024 });

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
if (!ACCOUNT_ID || !API_TOKEN) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");

const AI_MODEL = process.env.CF_MODEL || "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
const AI_URL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/v1/chat/completions`;
const PLAYER_COOLDOWN_MS = 800;
const GLOBAL_LIMIT_PER_MINUTE = 30; // protects your daily AI quota

const cache = new Map();
const STARTERS = [
  ["water", "water", "🏞️ Lake"],
  ["fire", "fire", "⚡ Energy"],
  ["earth", "earth", "⛰️ Mountain"],
  ["air", "air", "🌬️ Wind"],
  ["water", "fire", "♨️ Steam"],
  ["water", "earth", "🟤 Mud"],
  ["water", "air", "🌫️ Mist"],
  ["fire", "earth", "🌋 Lava"],
  ["fire", "air", "🌁 Smoke"],
  ["earth", "air", "🏜️ Dust"],
  ["lake", "lake", "🌊 Sea"],
  ["sea", "sea", "🐋 Ocean"],
  ["lava", "water", "🪨 Stone"],
  ["lava", "air", "🪨 Stone"],
  ["mist", "air", "☁️ Cloud"],
  ["cloud", "water", "🌧️ Rain"],
  ["cloud", "energy", "⛈️ Storm"],
  ["storm", "energy", "🌩️ Lightning"],
  ["cloud", "fire", "☀️ Sun"],
  ["sun", "rain", "🌈 Rainbow"],
  ["rain", "earth", "🌱 Plant"],
  ["plant", "earth", "🌳 Tree"],
  ["tree", "tree", "🌲 Forest"],
  ["plant", "water", "🦠 Algae"],
  ["ocean", "energy", "✨ Life"],
  ["life", "earth", "🐾 Animal"],
  ["life", "stone", "🥚 Egg"],
  ["egg", "air", "🐦 Bird"],
  ["egg", "water", "🐟 Fish"],
  ["egg", "earth", "🦎 Lizard"],
  ["lizard", "fire", "🐉 Dragon"],
  ["animal", "earth", "🧑 Human"],
  ["stone", "fire", "⛓️ Metal"],
  ["stone", "air", "⏳ Sand"],
  ["sand", "fire", "🪟 Glass"],
  ["mud", "fire", "🧱 Brick"],
  ["brick", "brick", "🏗️ Wall"],
  ["wall", "wall", "🏠 House"],
  ["house", "house", "🏘️ Village"],
  ["village", "village", "🏙️ City"],
  ["human", "metal", "🔨 Tool"],
  ["tool", "tree", "🪵 Wood"],
  ["wood", "water", "⛵ Boat"],
  ["human", "plant", "🌾 Farmer"],
  ["farmer", "plant", "🌾 Wheat"],
  ["wheat", "stone", "🥣 Flour"],
  ["flour", "fire", "🍞 Bread"],
  ["metal", "energy", "🔌 Electricity"],
  ["electricity", "glass", "💡 Lamp"],
  ["electricity", "tool", "⚙️ Machine"],
  ["machine", "air", "✈️ Airplane"],
  ["machine", "earth", "🚗 Car"],
  ["machine", "human", "🤖 Robot"],
  ["airplane", "fire", "🚀 Rocket"],
];
for (const [a, b, result] of STARTERS) cache.set([a, b].sort().join("+"), result);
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

const TEMPERATURE = 0.9; // lower = predictable, higher = more surprising

async function callAI(a, b) {
  const prompt = `Crafting game like Little Alchemy 2. Combine two elements into ONE new element.

Rules:
- Different from both inputs; don't just join their words.
- Identical inputs make something bigger or more advanced.
- A simple 1-2 word noun that can be combined further, progressing from nature to life, people and inventions.
- If sexual, explicit or inappropriate, reply: Unknown

Output only: [emoji] [Name]
Examples: Water/Water → 🏞️ Lake, Rain/Earth → 🌱 Plant

Now combine: "${a}/${b}"`;

  const res = await fetch(AI_URL, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: AI_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: TEMPERATURE,
      max_tokens: 30,
    }),
  });
  if (!res.ok) {
    const error = new Error(`Cloudflare Error ${res.status}: ${await res.text()}`);
    error.status = res.status;
    error.retryAfter = Number(res.headers.get("retry-after")) || 5;
    throw error;
  }
  const data = await res.json();
  return extractResult(data.choices?.[0]?.message?.content?.trim());
}

// Retries once if the AI repeats an ingredient
async function combine(a, b) {
  const inputs = [a.toLowerCase(), b.toLowerCase()];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await callAI(a, b);
    const name = result?.replace(/^[^\p{L}]+/u, "").toLowerCase();
    if (name && name !== "unknown" && !inputs.includes(name)) return result;
  }
  return null;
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
    const result = await combine(element1, element2);
    if (result) cache.set(key, result);
    return { result };
  } catch (error) {
    request.log.error(error);
    if (error.status === 429) {
      return reply.code(429).send({ error: "AI is busy", retryAfterMs: error.retryAfter * 1000 });
    }
    return reply.code(502).send({ error: "AI API error" });
  }
});

fastify.listen({ port: Number(process.env.PORT) || 3000, host: "0.0.0.0" }, (err) => {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
});
