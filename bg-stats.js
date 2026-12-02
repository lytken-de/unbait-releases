"use strict";
// Baggrunden: forbrug og anslået pris pr. tæller og modellens status (prikken ved »Model« i indstillingerne).

// =====================================================================
// Eget forbrug pr. udbyder: kald og tokens fra hvert svar (læses af API-formen, API_FORMATS), uden udbyderens
// forsinkelse. Tokens ud tæller også modellens tænkning med, da den afregnes som output.
// =====================================================================

// ---- Anslået pris: USD pr. million tokens pr. forbrugstæller (statsKey). Gratis udbydere har ingen pris. ----
// Priserne står i PROVIDERS (udbyderens prices, eller modellens i en modelliste)
const PRICES = {};
for (const [p, P] of Object.entries(PROVIDERS)) {
  if (P.prices) PRICES[p] = P.prices;
  for (const m of P.models || []) if (m.prices) PRICES[statsKey(p, m.id)] = m.prices;
}
// DeepSeeks dyre tidsrum: isDeepseekPeak i shared.js
function costOf(provider, usage, when = new Date()) {
  const P = PRICES[provider];
  if (!P) return 0;
  const k = provider === "deepseek" && isDeepseekPeak(when) ? 2 : 1;
  const cached = usage.cached || 0, write = usage.cacheWrite || 0;
  const normal = Math.max(0, (usage.input || 0) - cached - write);
  return k * (normal * P.in + write * (P.cacheWrite ?? P.in) + cached * P.cache + (usage.output || 0) * P.out) / 1e6;
}

const withStatsLock = serialQueue();
// Forbruget holdes i hukommelsen og gemmes samlet kort efter sidste ændring (STATS_SAVE_MS) – ikke ved hvert kald.
// Indstillingssiden får tallene fra baggrunden (handlingen tokenStats) og tegner forfra, når de er gemt
const STATS_SAVE_MS = 1000;
const tokenStatsStore = cachedKey("tokenStats");
let statsTimer = null;
// fn ændrer i hele tokenStats; giver den false, var der intet at ændre
function updateStats(fn) {
  return withStatsLock(async () => {
    if (fn(await tokenStatsStore.get()) === false) return;
    clearTimeout(statsTimer);
    statsTimer = setTimeout(saveStats, STATS_SAVE_MS);
  }).catch(warnErr("kunne ikke gemme forbrug"));
}
function saveStats() {
  statsTimer = null;
  return withStatsLock(async () => tokenStatsStore.set(await tokenStatsStore.get())).catch(warnErr("kunne ikke gemme forbrug"));
}

function recordUsage(provider, usage) {
  return updateStats((tokenStats) => {
    const s = tokenStats[provider] ||= { calls: 0, input: 0, output: 0, since: Date.now() };
    s.calls += 1; s.input += usage.input; s.output += usage.output;
    s.cached = (s.cached || 0) + (usage.cached || 0);
    // Svartid: summen og antal målte kald (ældre tællere har ingen målinger)
    if (usage.ms > 0) { s.ms = (s.ms || 0) + usage.ms; s.timed = (s.timed || 0) + 1; }
    // Genforsøg (andet forsøg efter en afvisning) og anslået pris for alle kald
    s.retries = (s.retries || 0) + (usage.retry ? 1 : 0);
    s.cost = (s.cost || 0) + costOf(provider, usage);
    s.ok = s.ok || 0;
    // Resumeer holdes i egne bunker (også med i tallene ovenfor): »sum« = resume i eget kald, »inl« = omskrivning med
    // resume i samme kald. Så kan »Omskrivninger pr. USD« regnes uden resumeernes tokens (options.js, statsSplit)
    if (usage.kind === "summary" || usage.kind === "inline") {
      const b = s[usage.kind === "summary" ? "sum" : "inl"] ||= { calls: 0, cost: 0, ms: 0, timed: 0, ok: 0 };
      b.calls += 1; b.cost += costOf(provider, usage);
      if (usage.ms > 0) { b.ms += usage.ms; b.timed += 1; }
    }
  });
}

// Et resume, AI'en skrev i samme kald som overskriften (tælles under »Resumeer«)
function recordInlineSummary(provider) {
  return updateStats((tokenStats) => {
    const b = tokenStats[provider]?.inl;
    if (!b) return false;
    b.made = (b.made || 0) + 1;
  });
}

// En godkendt omskrivning fra AI'en (ikke fra UnbaitDK's cache). inline = svaret kom fra et kald med resume
function recordApproved(provider, inline = false) {
  return updateStats((tokenStats) => {
    const s = tokenStats[provider];
    if (!s) return false;
    s.ok = (s.ok || 0) + 1;
    if (inline) (s.inl ||= { calls: 0, cost: 0, ms: 0, timed: 0, ok: 0 }).ok += 1;
  });
}

function getTokenStats(provider) {
  return withStatsLock(async () => (await tokenStatsStore.get())[provider] || null);
}

// Nulstilling gemmes med det samme
function resetTokenStats(provider) {
  return withStatsLock(async () => {
    const tokenStats = await tokenStatsStore.get();
    delete tokenStats[provider];
    await tokenStatsStore.set(tokenStats);
    return { ok: true };
  });
}

// ---- Modellens status (prikken ved »Model« i indstillingerne; modelHealthState i shared.js) ----
// Sidste kald pr. "udbyder|model": lykkedes, eller nøglen/modellen blev afvist. En afvist nøgle gemmes under "udbyder|*",
// så den gælder alle udbyderens modeller, til et kald lykkes igen. Midlertidige fejl (429, 5xx, tidsgrænse, intet net)
// ændrer intet. Et vellykket kald skrives højst én gang i timen pr. model.
const healthQueue = serialQueue();
const HEALTH_WRITE_MS = 3600 * 1000;
function recordHealth(provider, model, ok, kind) {
  return healthQueue(async () => {
    const modelHealth = await cachedKey("modelHealth").get();
    const key = provider + "|" + (model || ""), any = provider + "|*", now = Date.now(), prev = modelHealth[key];
    if (ok) {
      const keyBad = modelHealth[any]?.ok === false;
      if (prev?.ok && now - prev.t < HEALTH_WRITE_MS && !keyBad) return;
      modelHealth[key] = { t: now, ok: true };
      if (keyBad) modelHealth[any] = { t: now, ok: true };
    } else if (kind === "key") modelHealth[any] = { t: now, ok: false, kind };
    else modelHealth[key] = { t: now, ok: false, kind };
    await cachedKey("modelHealth").set(modelHealth);
  }).catch(warnErr("modellens status"));
}
// Betyder en HTTP-fejl, at nøglen ("key") eller modellen ("model") er afvist? Ellers null
function rejectKind(provider, status, raw) {
  if (provider === "ollama") return status === 404 && /model/i.test(raw) ? "model" : null;
  if (status === 401) return NEEDS_KEY(provider) ? "key" : null;
  if (status === 403) return NEEDS_KEY(provider) && !/moderat|flagged/i.test(raw) ? "key" : null;
  if (status === 400 && /api[ _-]?key/i.test(raw) && /invalid|not valid|expired/i.test(raw)) return "key";
  if (status === 404) return "model";
  if ((status === 400 || status === 422) && /model/i.test(raw) &&
    /not found|not exist|does not exist|not a valid model|invalid model|unknown model|model_not_found|no such model/i.test(raw)) return "model";
  return null;
}
