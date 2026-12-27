"use strict";
// Baggrunden: unbAIt DK's egne gratis-grænser (tællere, Kilo-pausen, plads til et kald) og sleep.

// =====================================================================
// Gratis-grænser: unbAIt DK's egne, justerbare grænser pr. tæller. Grænserne og deres lagernøgler står i
// PROVIDERS[p].tier (shared.js). Alle tælleropdateringer køres én ad gangen, forventet forbrug reserveres, og
// minuttællingen gemmes, så den overlever genstart af baggrundsscriptet.
// =====================================================================
const FREE_TIERS = Object.fromEntries(Object.entries(PROVIDERS).filter(([, P]) => P.tier).map(([p, P]) => [p, P.tier]));
// De øvrige Groq-modeller har hver sin tæller og sine egne grænser (samme tal som 120B hos Groq)
for (const m of GROQ_MODELS.slice(1)) FREE_TIERS["groq:" + m.id] = groqTierDef(m.id);
// Tælleren for en udbyder + model (null = ingen gratis-grænser). Betalte OpenRouter-modeller er ikke omfattet
function tierFor(provider, model) {
  if (isCustomModel(provider, model)) return customTier(provider, model);
  if (provider === "groq") return statsKey(provider, model);   // hver Groq-model har sin egen tæller, som forbruget
  if (provider === "openrouter" && listModel(provider, model).paid) return null;
  return FREE_TIERS[provider] ? provider : null;
}
// Tællerens opsætning – også for et eget Groq-model-id ("groq:<id>"), der ikke står i FREE_TIERS på forhånd
function tierDef(tier) {
  if (FREE_TIERS[tier]) return FREE_TIERS[tier];
  const id = /^groq:(.+)$/.exec(tier || "")?.[1];
  return id && CUSTOM_ID_RE.test(id) ? (FREE_TIERS[tier] = groqTierDef(id)) : undefined;
}

async function getFreeLimits(tier = "gemini_free") {
  const T = tierDef(tier);
  const got = await cachedKey(T.limitsKey, () => null).get();
  return { ...T.defaults, ...cleanLimits(got) };
}

// Skønnet over et kalds tokens (til minut- og dagsgrænsen) bygger hos Groq på de seneste kalds faktiske forbrug
// (tokens pr. tegn i prompt + besked, uden tokens fra cache) + 15 %. Før første kald: tegn ÷ 3 + 300.
const TOK_MARGIN = 1.15, TOK_SMOOTHING = 0.3;   // 15 % oveni skønnet; nyt kald vægter 30 % i det glidende gennemsnit
const TOK_FALLBACK = (chars) => Math.ceil(chars / 3) + 300;   // før første kald (og hos de andre udbydere): tegn ÷ 3 + 300
const tokPerChar = new StoredMap("tokPerChar");   // tier -> glidende gennemsnit (gemt i storage.session)
function estimateTokens(tier, chars) {
  const r = tier && tier.startsWith("groq") ? tokPerChar.get(tier) : null;
  return r ? Math.ceil(chars * r * TOK_MARGIN) : TOK_FALLBACK(chars);
}
function learnTokens(tier, chars, used) {
  if (!tier || !tier.startsWith("groq") || !(used > 0) || !(chars > 0)) return;
  const x = used / chars, old = tokPerChar.get(tier);
  tokPerChar.set(tier, old ? old * (1 - TOK_SMOOTHING) + x * TOK_SMOOTHING : x);
}

const withUsageLock = serialQueue();

// Minutvinduet er 61 s (lidt mere end udbydernes, så en stram tæller hos dem aldrig rammes), timevinduet 60 min.;
// GATE_SLACK_MS lægges til ventetiden, så kaldet ikke sendes præcis på grænsen
const MINUTE_WINDOW_MS = 61000, HOUR_WINDOW_MS = 3600000, GATE_SLACK_MS = 50;
async function readUsage(tier = "gemini_free") {
  const T = tierDef(tier);
  const stored = await cachedKey(T.usageKey, () => null).get();
  const day = T.day();
  // Ny dag nulstiller dagstællerne, men minutvinduet fortsætter hen over midnat
  const u = stored && stored.day === day ? { ...stored } : { day, requests: 0, tokens: 0 };
  u.minute = (stored?.minute || []).filter(t => Date.now() - t < MINUTE_WINDOW_MS);
  // Tokens i det seneste minut: [{ t: tidspunkt, n: tokens }]
  u.minuteTok = (stored?.minuteTok || []).filter(e => Date.now() - e.t < MINUTE_WINDOW_MS);
  // Tidspunkterne for kaldene i den seneste time (Kilo Code)
  u.hour = (stored?.hour || []).filter(t => Date.now() - t < HOUR_WINDOW_MS);
  return u;
}

function getFreeUsage(tier = "gemini_free") { return withUsageLock(() => readUsage(tier)); }

function adjustFreeTokens(delta, stamp, tier = "gemini_free") {
  return withUsageLock(async () => {
    const u = await readUsage(tier);
    u.tokens = Math.max(0, u.tokens + delta);
    const e = u.minuteTok.find(x => x.t === stamp);
    if (e) e.n = Math.max(0, e.n + delta);
    await cachedKey(tierDef(tier).usageKey, () => null).set(u);
  });
}

// Kilo Code svarer 429, når dens egen grænse er nået, og spærringen varer op til en time.
// Den variant, der fik 429, holder pause i 15 minutter: med en reserve i puljen
// bruges reserven, ellers sendes intet til Kilo. Derefter prøves Kilo igen; giver den 429, kommer en ny pause.
// Pausen gemmes (kiloPause: { kilo: tidspunkt, kilo_key: tidspunkt }), så den overlever genstart af baggrundsscriptet.
// Gælder kun Kilo – de andre udbydere har ingen grænse pr. time.
const KILO_PAUSE_MS = 15 * 60000;
const isKiloTier = (tier) => tier === "kilo" || tier === "kilo_key";
const clockDK = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, "0") + "." + String(d.getMinutes()).padStart(2, "0"); };
// Der er intet automatisk genforsøg, så teksten lover det ikke
const kiloPauseMsg = (until) => `Kilo-grænsen er nået – kan bruges igen kl. ${clockDK(until)}. Genindlæs siden for at prøve igen.`;
async function readKiloPause(tier) {
  const p = await cachedKey("kiloPause").get();
  const until = Number(p[tier]) || 0;
  return until > Date.now() ? until : 0;
}
function setKiloPause(tier) {
  return withUsageLock(async () => {
    const p = { ...(await cachedKey("kiloPause").get()) };
    const until = Date.now() + KILO_PAUSE_MS;
    p[tier] = until;
    await cachedKey("kiloPause").set(p);
    ulog("warn", "Kilo Code:", MODEL_NAMES[tier], "gav HTTP 429 – pause til kl.", clockDK(until));
    return until;
  });
}

// unbAIt DK's egne grænser er nået (dag, time, tokens, Kilo-pause): ingen genforsøg, puljen går videre
const limitError = (msg) => new UnbaitError(msg, { code: "limit" });
// Ét forsøg på at få plads: { stamp } = reserveret, { wait } = vent så mange ms, { full } = dagsgrænsen er nået (fejl).
// Delt mellem freeTierGate (venter) og puljen (vælger en anden model i stedet for at vente)
function gateOnce(estimatedTokens, tier = "gemini_free") {
  return withUsageLock(async () => {
    // Kilo holder pause efter 429 – som en fyldt grænse: puljen går videre, ellers vises beskeden
    if (isKiloTier(tier)) { const until = await readKiloPause(tier); if (until) return { full: limitError(kiloPauseMsg(until)) }; }
    const L = await getFreeLimits(tier);
    const u = await readUsage(tier);
    if (L.rpd && u.requests >= L.rpd) return { full: limitError(tierDef(tier).dayMsg(L.rpd)) };
    // Grænse pr. time (Kilo Code) – som dagsgrænsen: puljen går videre, ellers vises beskeden
    if (L.rph && u.hour.length >= L.rph) return { full: limitError(tierDef(tier).hourMsg(L.rph)) };
    // Tokens pr. dag (Groq). Tokens fra Groqs cache tæller ikke med (rettes efter hvert kald)
    if (L.tpd && u.tokens + estimatedTokens > L.tpd) return { full: limitError(tierDef(tier).tokMsg || "Dagens tokens er brugt") };
    if (L.rpm && u.minute.length >= L.rpm) return { wait: MINUTE_WINDOW_MS - (Date.now() - Math.min(...u.minute)) + GATE_SLACK_MS };
    // Tokens pr. minut: vent, til der er plads (et enkelt kald må altid komme igennem i et tomt minut)
    const tokMinute = u.minuteTok.reduce((a, e) => a + e.n, 0);
    if (L.tpm && u.minuteTok.length && tokMinute + estimatedTokens > L.tpm) return { wait: MINUTE_WINDOW_MS - (Date.now() - Math.min(...u.minuteTok.map(e => e.t))) + GATE_SLACK_MS };
    let now = Date.now();
    while (u.minuteTok.some(e => e.t === now)) now++;   // unikt tidsstempel til rettelsen bagefter
    u.minute.push(now);
    if (L.rph) u.hour.push(now);
    u.minuteTok.push({ t: now, n: estimatedTokens });
    u.requests += 1;
    u.tokens += estimatedTokens; // reservation – rettes til det faktiske forbrug bagefter
    await cachedKey(tierDef(tier).usageKey, () => null).set(u);
    return { stamp: now };
  });
}

// Venter på plads i minutvinduet og reserverer en forespørgsel + forventede tokens
async function freeTierGate(estimatedTokens, signal, tier = "gemini_free") {
  for (;;) {
    if (signal?.aborted) throw offError("aborted: slukket");   // en annulleret opgave må ikke bruge af grænsen
    const r = await gateOnce(estimatedTokens, tier);
    if (r.full) throw r.full;
    if (r.stamp) return r.stamp;
    await sleep(r.wait, signal);
  }
}

// Chrome stopper baggrundsscriptet efter ca. 30 sekunder uden kald til et Chrome-API. En lang ventetid på plads i
// minutvinduet (op til 61 s) har ingen, så der kaldes et billigt API hvert 20. sekund, mens der ventes – ellers kunne scriptet
// dø midt i ventetiden, og fanen måtte vente på sin egen tidsgrænse (90 s) og prøve igen
const KEEP_ALIVE_MS = 20000;
function sleep(ms, signal) {
  // Et signal, der allerede er afbrudt, afviser straks, og lytteren fjernes igen ved normal afslutning
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(offError("aborted: slukket")); return; }
    // getPlatformInfo kaldes kun for at holde baggrunden vågen; svaret og en eventuel fejl er ligegyldige
    const ping = ms > KEEP_ALIVE_MS ? setInterval(() => { try { chrome.runtime.getPlatformInfo().catch(() => {}); } catch {} }, KEEP_ALIVE_MS) : null;
    const done = () => { clearInterval(ping); signal?.removeEventListener("abort", onAbort); };
    const onAbort = () => { clearTimeout(t); done(); reject(offError("aborted: slukket")); };
    const t = setTimeout(() => { done(); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
