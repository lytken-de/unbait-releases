"use strict";
// Fælles værdier og fælles liste over siderne
importScripts("shared.js", "sites.js");

// Udbyderne står i registret PROVIDERS; her afledes de tabeller, baggrunden bruger.
// Én fast model pr. udbyder (ved en modelliste standardvalget) og modellens navn
const FIXED_MODELS = Object.fromEntries(Object.entries(PROVIDERS).map(([p, P]) => [p, P.model]));
const MODEL_NAMES = Object.fromEntries(Object.entries(PROVIDERS).map(([p, P]) => [p, P.modelName]));

// ---- Log: de samme beskeder som i konsollen, også i fanen "Log" i indstillingerne ----
// Gemmes i storage.session (ryddes, når browseren lukkes), højst 500. Ingen API-nøgler i beskederne.
const LOG_MAX = 500;
// Én hjælper til alle køer, hvor opgaverne skal køre én ad gangen (log, lokal AI, tællere, forbrug, sider, menu,
// »Behold originalen«). En fejl i én opgave stopper ikke de næste; den, der stillede opgaven, får fejlen.
function serialQueue() {
  let chain = Promise.resolve();
  return (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };   // kæden går videre; den, der stillede opgaven, får fejlen
}
const logQueue = serialQueue();
// Linjerne samles og gemmes samlet (højst LOG_SAVE_MS efter den første), ikke én læsning og skrivning af hele loggen pr. linje.
// Loggen læses ved hver gemning, så »Ryd« på indstillingssiden gælder
const LOG_SAVE_MS = 250;
const logBuffer = [];
let logTimer = null;

// Et Map, der også gemmes i storage.session, så det overlever, at baggrundsscriptet stopper efter ca. 30 sekunders ro.
// Det gemte læses ind ved opstart; de poster, der er sat i mellemtiden, vinder. Ryddes, når browseren lukkes.
const STORED_SAVE_MS = 100;
class StoredMap extends Map {
  constructor(name) {
    super();
    this.name = name;
    this.ready = chrome.storage.session.get(name).then(r => { for (const [k, v] of Object.entries(r[name] || {})) if (!super.has(k)) super.set(k, v); }).catch(warnErr("kunne ikke læse " + name));
  }
  // Flere ændringer lige efter hinanden gemmes samlet (STORED_SAVE_MS)
  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.ready.then(() => chrome.storage.session.set({ [this.name]: Object.fromEntries(this) }))
      .catch(warnErr("kunne ikke gemme " + this.name)), STORED_SAVE_MS);
  }
  set(k, v) { super.set(k, v); this.save(); return this; }
  delete(k) { const r = super.delete(k); this.save(); return r; }
  clear() { super.clear(); this.save(); }
}
function logText(args) {
  return args.map(a => a instanceof Error ? a.message : typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()).join(" ");
}
// Navnet på den udbyder og model, der gav advarslen/fejlen (vises i loggen under ADVARSEL/FEJL)
const logModel = (s) => s && PROVIDER_NAMES[s.provider] ? PROVIDER_NAMES[s.provider] + " · " + modelNameFor(s) : "";
function ulog(level, ...args) { ulogM(level, "", ...args); }
// Præfikset »[UnbaitDK]« sættes her (kun i konsollen) – ikke i hvert kald
function ulogM(level, model, ...args) {
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)("[UnbaitDK]", ...args);
  const entry = { t: Date.now(), level, msg: logText(args) };
  if (model) entry.model = model;
  logBuffer.push(entry);
  logTimer ??= setTimeout(flushLog, LOG_SAVE_MS);
}
function flushLog() {
  logTimer = null;
  const batch = logBuffer.splice(0);
  if (!batch.length) return Promise.resolve();
  return logQueue(async () => {
    const { logEntries = [] } = await chrome.storage.session.get("logEntries");
    await chrome.storage.session.set({ logEntries: logEntries.concat(batch).slice(-LOG_MAX) });
  }).catch(warnErr("kunne ikke gemme i loggen"));
}

// Modellisterne står i PROVIDERS; listens første er standardvalget,
// og et ukendt eller fjernet id giver standardvalget
const OPENROUTER_MODELS = PROVIDERS.openrouter.models, OPENAI_MODELS = PROVIDERS.openai.models, GROQ_MODELS = PROVIDERS.groq.models;
const openrouterModel = (id) => OPENROUTER_MODELS.find(m => m.id === id) || OPENROUTER_MODELS[0];
const openaiModel = (id) => OPENAI_MODELS.find(m => m.id === id) || OPENAI_MODELS[0];
const groqModel = (id) => GROQ_MODELS.find(m => m.id === id) || GROQ_MODELS[0];
// Den valgte model: et eget model-id som det er; ellers modellen i listen (ukendt/fjernet -> standardvalget).
// Udbydere med én fast model giver null (kaldet bruger FIXED_MODELS)
const pickModel = (provider, id) => isCustomModel(provider, id) ? { id, name: id, custom: true }
  : provider === "openrouter" ? openrouterModel(id) : provider === "openai" ? openaiModel(id)
  : provider === "groq" ? groqModel(id) : null;
// Navnet på den model, der bruges (statusboks og indstillinger)
// Ollama: modellens navn er det, Ollama selv bruger (fx "gemma4:e4b")
const modelNameFor = (s) => s.provider === "ollama" ? (s.model || MODEL_NAMES.ollama) : pickModel(s.provider, s.model)?.name || MODEL_NAMES[s.provider] || "";
// Alle udbyderes modeller samlet ét sted: indstillingerne viser én liste "Model" ud fra denne.
// value = det, listen gemmer; provider = den udbyder, valget betyder; model = modellens id (OpenAI/OpenRouter).
// Gemini: de to modeller er to udbydere (gemini/gemini_free) med hver sin nøgle og grænse.
// Hvert punkt har også sin tæller for gratis-grænser (tier, null = ingen), sin forbrugstæller (statsKey) og sit
// id i puljen (poolId), så indstillingssiden ikke selv skal regne dem ud
function modelGroups() {
  const item = (provider, model, name, extra = {}) => ({ value: model || provider, name, provider, ...(model ? { model } : {}), ...extra,
    tier: tierFor(provider, model), statsKey: statsKey(provider, model), poolId: poolId(provider, model) });
  const one = (p) => [item(p, "", MODEL_NAMES[p])];
  return {
    nova_free: one("nova_free"), anthropic: one("anthropic"), chrome_local: one("chrome_local"), deepseek: one("deepseek"),
    kilo: ["kilo", "kilo_key"].map(p => item(p, "", MODEL_NAMES[p])),   // Uden og med nøgle
    groq: GROQ_MODELS.map(m => item("groq", m.id, m.name)),
    gemini: ["gemini", "gemini_free"].map(p => item(p, "", MODEL_NAMES[p])),
    openai: OPENAI_MODELS.map(m => item("openai", m.id, m.name)),
    openrouter: OPENROUTER_MODELS.map(m => item("openrouter", m.id, m.name, { paid: !!m.paid })),
    ollama: []   // Modellerne hentes fra Ollama på indstillingssiden (»Hent modeller fra Ollama«)
  };
}
// Forbrug tælles pr. OpenAI-model; GPT-6 Luna beholder sin gamle tæller "openai"
// Også betalte OpenRouter-modeller tælles for sig ("openrouter:<id>"); de gratis deler "openrouter".
// Et eget model-id tælles for sig ("<udbyder>:<id>") og har ingen kendt pris
const statsKey = (provider, model) => isCustomModel(provider, model) ? provider + ":" + model
  : provider === "openai" && openaiModel(model).id !== OPENAI_MODELS[0].id ? "openai:" + openaiModel(model).id
  : provider === "openrouter" && openrouterModel(model).paid ? "openrouter:" + openrouterModel(model).id
  : provider === "groq" && groqModel(model).id !== GROQ_MODELS[0].id ? "groq:" + groqModel(model).id : provider;

// ---- Pulje: flere gratis modeller i prioriteret rækkefølge ----
// Kun modeller med egne gratis-grænser (tællere) kan indgå, for det er dem, unbAIt DK kan se er fyldt. id = "udbyder|model".
const poolId = (provider, model) => provider + "|" + (pickModel(provider, model)?.id || "");
function poolEntries() {
  const e = (provider, model, name, label) => ({ id: poolId(provider, model), provider, model: model || "", name: label + " · " + name });
  return [
    e("gemini_free", "", MODEL_NAMES.gemini_free, "Google Gemini"),
    ...GROQ_MODELS.map(m => e("groq", m.id, m.name, "Groq")),
    e("nova_free", "", MODEL_NAMES.nova_free, "Amazon Nova"),
    ...OPENROUTER_MODELS.filter(m => !m.paid).map(m => e("openrouter", m.id, m.name, "OpenRouter")),
    // Begge Kilo-varianter; »kilo« kræver ingen nøgle
    e("kilo", "", MODEL_NAMES.kilo, "Kilo Code"),
    e("kilo_key", "", MODEL_NAMES.kilo_key, "Kilo Code")
  ];
}

// =====================================================================
// Chromes indbyggede AI (Prompt API / Gemini Nano) – eksperimentel
// Kører på computeren: gratis, ingen nøgle, intet sendes ud af huset.
// Dansk er ikke officielt understøttet (kun en, ja, es, de, fr), så vi beder om
// dansk, men falder tilbage til ingen sprogangivelse, hvis Chrome afviser det.
// LanguageModel bruges direkte i baggrunden; findes det ikke dér, bruges et
// skjult extension-dokument (offscreen), hvor det er tilgængeligt.
// =====================================================================
const localQueue = serialQueue();   // én lokal forespørgsel ad gangen

// Chromes modeltjeneste kan kortvarigt svare "unavailable" lige efter opstart – prøv én gang til
const LOCAL_RETRY_MS = 1500;
async function localAvailability() {
  const r = await localAvailabilityOnce();
  if (r.state !== "unavailable") return r;
  await new Promise(res => setTimeout(res, LOCAL_RETRY_MS));
  return localAvailabilityOnce();
}
// Dansk er ikke understøttet endnu: Chrome svarer "unavailable" (eller fejler) -> prøv uden sprogangivelse (shared.js)
async function localAvailabilityOnce() {
  if (typeof LanguageModel === "undefined") return viaOffscreen({ action: "localAvailability" });
  const { state, danish } = await localModelState();
  return { state, danish };
}

const localPromptDirect = localSessionCache();   // Basissessionen pr. systemprompt står i shared.js (også local-ai.js)

let lastLocalMs = 0;   // svartid for seneste lokale kald (uden ventetid i køen)
function localPrompt(system, user, signal) {
  return localQueue(() => {
    if (signal?.aborted) throw offError("aborted: slukket");
    const t0 = Date.now();
    return (typeof LanguageModel === "undefined"
      ? viaOffscreen({ action: "localPrompt", system, user }).then(r => { if (r.error) throw new Error(r.error); return r.text; })
      : localPromptDirect(system, user, signal)).finally(() => { lastLocalMs = Date.now() - t0; });
  });
}

async function viaOffscreen(msg) {
  if (!chrome.offscreen) return { state: "unavailable", error: "Chromes indbyggede AI er ikke tilgængelig i denne Chrome-version" };
  const url = chrome.runtime.getURL("local-ai.html");
  const exists = (await chrome.runtime.getContexts?.({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [url] }))?.length;
  if (!exists) {
    try {
      await chrome.offscreen.createDocument({ url, reasons: ["WORKERS"], justification: "Kører Chromes indbyggede AI-model lokalt til omskrivning af overskrifter" });
    } catch (e) { if (!/single offscreen/i.test(e.message)) throw e; }
  }
  return chrome.runtime.sendMessage({ ...msg, target: "local-ai" });
}

// =====================================================================
// Indstillinger
// - Udbyder, prompt og tænd/sluk ligger i storage.sync (følger Chrome-kontoen).
// - API-nøgler ligger KUN i storage.local (synkroniseres ikke). storage.local kan fra Chromes side kun læses af
//   extensionens egne sider og baggrundsscriptet (standardniveauet TRUSTED_CONTEXTS), ikke af indholdsscriptet.
// =====================================================================

// Et felt i chrome.storage.local, der også holdes i hukommelsen, så det ikke læses ved hver overskrift. Egne skrivninger
// genkendes i storage.onChanged (own); ændrer andre feltet (indstillingssiden, en gendannelse, en test), læses det
// forfra næste gang. Værdien er ét fælles objekt: den, der ændrer i det, gemmer det bagefter med set
class CachedKey {
  constructor(key, fallback) { this.key = key; this.fallback = fallback; this.p = null; this.own = new Set(); }
  get() {
    return this.p ??= chrome.storage.local.get(this.key).then(r => r[this.key] ?? this.fallback(), (e) => { this.p = null; throw e; });
  }
  async set(v) {
    this.p = Promise.resolve(v);
    if (this.own.size > 50) this.own.clear();   // Chrome sender ingen ændring, når værdien er den samme
    this.own.add(JSON.stringify(v));
    await chrome.storage.local.set({ [this.key]: v });
  }
  changed(newValue) { if (!this.own.delete(JSON.stringify(newValue))) this.p = null; }
}
const cachedKeys = new Map();
const cachedKey = (key, fallback = () => ({})) => cachedKeys.get(key) || cachedKeys.set(key, new CachedKey(key, fallback)).get(key);

// Indstillingerne holdes i hukommelsen og læses forfra, når storage.sync eller nøglerne ændres (storage.onChanged).
// Hver opgave får sin egen kopi
let settingsP = null;
async function getSettings() {
  settingsP ??= readSettings().catch((e) => { settingsP = null; throw e; });
  return { ...(await settingsP) };
}
async function readSettings() {
  const s = await chrome.storage.sync.get({ provider: "openai", prompt: DEFAULT_PROMPT, enabled: true, sites: null,
    maxWordsFirst: MAX_WORDS_FIRST, maxWordsRetry: MAX_WORDS_RETRY, openrouterModel: "", openaiModel: "", groqModel: "", ollamaModel: "", customModels: {}, pool: [], summaryMode: "excerpt" });
  const { apiKeys = {} } = await chrome.storage.local.get("apiKeys");
  // Siderne (»Sider«): kun kendte id'er; intet gemt valg -> standardsiderne
  const ids = new Set(UNBAIT_SITES.map(x => x.id));
  s.sites = Array.isArray(s.sites) ? s.sites.filter(id => ids.has(id)) : [...DEFAULT_SITES];
  s.summaryMode = summaryModeOf(s.summaryMode);
  if (!isProvider(s.provider)) s.provider = "openai"; // ukendt udbyder (fx fra en ændret sikkerhedskopi) -> standardvalget
  s.prompt = s.prompt || DEFAULT_PROMPT;
  s.apiKey = apiKeys[s.provider] || "";
  s.keys = apiKeys;   // Puljens modeller bruger deres egne nøgler
  s.pool = Array.isArray(s.pool) ? s.pool.filter(x => typeof x === "string") : [];
  // OpenRouter: den valgte model (ukendt eller fjernet model -> standardvalget). Modellen indgår i cache-nøglen.
  s.model = pickModel(s.provider, { openrouter: s.openrouterModel, openai: s.openaiModel, groq: s.groqModel }[s.provider])?.id || FIXED_MODELS[s.provider];
  if (s.provider === "ollama") s.model = String(s.ollamaModel || "").trim();   // Modellen, brugeren har valgt i Ollama
  const own = activeCustomId(s.customModels, s.provider);
  if (own) s.model = own;   // Eget model-id
  // Brugerens egne ordgrænser: 5–40, og andet forsøg aldrig under første
  const w = (x, d) => { x = parseInt(x, 10); return Number.isInteger(x) && x >= WORDS_MIN && x <= WORDS_MAX ? x : d; };
  s.maxWordsFirst = w(s.maxWordsFirst, MAX_WORDS_FIRST);
  s.maxWordsRetry = Math.max(w(s.maxWordsRetry, MAX_WORDS_RETRY), s.maxWordsFirst);
  return s;
}

async function isEnabled() {
  return (await getSettings()).enabled !== false;
}

// =====================================================================
// Hash og cache-nøgler
// Nøglen består af artikelens adresse + overskrift + et fast øjebliksbillede af
// indstillingerne (prompt, udbyder, model). Uddragets hash gemmes i posten, så en
// opdateret artikel får en ny omskrivning.
// =====================================================================
async function sha(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Parametre, der peger på et bestemt liveindlæg, er en del af artiklens identitet –
// TV 2 `?entry=<id>` og Se og Hør `?p=lc-<id>`. Andre parametre (fx sporing, y.dk's `?o=`) fjernes.
const ENTRY_PARAMS = [["entry", /^.+$/], ["p", /^lc-/i]];
function normalizeUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    const keep = ENTRY_PARAMS.map(([k, re]) => [k, u.searchParams.get(k), re]).filter(([, v, re]) => v && re.test(v));
    return pagePath(u) + (keep.length ? "?" + keep.map(([k, v]) => k + "=" + v).join("&") : "");
  } catch { return ""; }
}

// Indstillingernes øjebliksbillede i cache-nøglen; huskes, så prompten ikke hashes ved hver overskrift
const sigCache = new Map();
function settingsSignature(s) {
  const k = s.prompt + "|" + s.provider + "|" + s.model;
  if (!sigCache.has(k)) { if (sigCache.size > 20) sigCache.clear(); sigCache.set(k, sha(k)); }
  return sigCache.get(k);
}

async function cacheKeyFor(article, text, sig) {
  return "c6_" + await sha(normalizeUrl(article) + "\n" + text + "\n" + sig);
}

// ---- Udløb: omskrevne overskrifter huskes i 30 dage, afviste svar i 1 dag ----
const DAY = 24 * 60 * 60 * 1000;
const TTL_OK = 30 * DAY, TTL_SKIP = 1 * DAY;
const REVALIDATE_AFTER = 2 * 60 * 60 * 1000; // efter 2 timer tjekkes artiklen for ændringer
const SKIP = "__unbait_skip__";

// Poster: { v: tekst, t: tidspunkt, x: uddragets hash, s: resume (kun når AI'en skrev et i samme kald) }
function isExpired(e, now = Date.now()) {
  if (!e || typeof e !== "object") return true;
  return now - (e.t || 0) > (e.v === SKIP ? TTL_SKIP : TTL_OK);
}

async function readCache(key) {
  const r = await chrome.storage.local.get(key);
  const e = r[key];
  if (!e) return null;
  if (isExpired(e)) { chrome.storage.local.remove(key).catch(warnErr("cache-oprydning")); return null; }
  return e;
}

async function writeCache(key, value, excerptHash, summary = "") {
  const entry = { v: value, t: Date.now(), x: excerptHash, ...(summary ? { s: summary } : {}) };
  try {
    await chrome.storage.local.set({ [key]: entry });
  } catch (e) {
    // Lageret er fuldt: ryd op og prøv igen – en fejl her må aldrig stoppe omskrivningen
    ulog("warn", "Kunne ikke gemme i cachen – rydder op:", e);
    await cleanCache(true);
    try { await chrome.storage.local.set({ [key]: entry }); } catch {}
  }
}

// Cachens nøgler (»c6_…«). getKeys læser kun nøglerne, ikke værdierne
const isCacheKey = (k) => k.startsWith("c6_");
async function cacheKeys() {
  return (await chrome.storage.local.getKeys()).filter(isCacheKey);
}
// Fjerner udløbne svar. aggressive = lageret er fuldt. Kun cachens poster læses (ikke nøgler, forbrug osv.)
async function cleanCache(aggressive = false) {
  const all = await chrome.storage.local.get(await cacheKeys());
  const now = Date.now();
  const remove = [], live = [];
  for (const [k, e] of Object.entries(all)) {
    if (isExpired(e, now)) remove.push(k); else live.push([k, e.t || 0]);
  }
  if (aggressive) {
    live.sort((a, b) => a[1] - b[1]);
    live.slice(0, Math.ceil(live.length / 2)).forEach(([k]) => remove.push(k));
  }
  if (remove.length) await chrome.storage.local.remove(remove);
  await cachedKey("lastCacheClean", () => 0).set(now);
  if (remove.length) ulog("info", "Cache ryddet:", remove.length, "fjernet");
}

// Tøm alle gemte omskrivninger (knap i indstillingerne). Nøgler og indstillinger bevares.
async function clearCache() {
  const keys = await cacheKeys();
  if (keys.length) await chrome.storage.local.remove(keys);
  return { removed: keys.length };
}

async function maybeCleanCache() {
  const lastCacheClean = await cachedKey("lastCacheClean", () => 0).get();
  if (Date.now() - lastCacheClean > DAY) await cleanCache();
}

// =====================================================================
// Gratis-grænser: unbAIt DK's egne, justerbare grænser pr. tæller. Grænserne og deres lagernøgler står i
// PROVIDERS[p].tier (shared.js). Alle tælleropdateringer køres én ad gangen, forventet forbrug reserveres, og
// minuttællingen gemmes, så den overlever genstart af baggrundsscriptet.
// =====================================================================
const FREE_TIERS = Object.fromEntries(Object.entries(PROVIDERS).filter(([, P]) => P.tier).map(([p, P]) => [p, P.tier]));
// De øvrige Groq-modeller har hver sin tæller og sine egne grænser (samme tal som 120B hos Groq)
for (const m of GROQ_MODELS.slice(1)) FREE_TIERS["groq:" + m.id] = { ...FREE_TIERS.groq, limitsKey: "groqLimits:" + m.id, usageKey: "groqUsage:" + m.id };
// Tælleren for en udbyder + model (null = ingen gratis-grænser). Betalte OpenRouter-modeller er ikke omfattet
function tierFor(provider, model) {
  if (isCustomModel(provider, model)) return customTier(provider, model);
  if (provider === "groq") return groqModel(model).id === GROQ_MODELS[0].id ? "groq" : "groq:" + groqModel(model).id;
  if (provider === "openrouter" && openrouterModel(model).paid) return null;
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

// =====================================================================
// Eget forbrug pr. udbyder: kald og tokens fra hvert svar, uden udbyderens forsinkelse.
// Tokens ud tæller også modellens tænkning med, da den afregnes som output.
// =====================================================================
function usageFrom(provider, data) {
  const n = (x) => Number(x) || 0;
  // cached = den del af input, der kom fra udbyderens cache (afregnes billigere)
  if (provider === "anthropic") {
    const u = data.usage || {};
    return { input: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens),
      cached: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens), output: n(u.output_tokens) };
  }
  if (isGemini(provider)) {
    const u = data.usageMetadata || {};
    return { input: n(u.promptTokenCount), cached: n(u.cachedContentTokenCount), output: n(u.candidatesTokenCount) + n(u.thoughtsTokenCount) };
  }
  const u = data.usage || {};
  const cached = provider === "deepseek" ? n(u.prompt_cache_hit_tokens) : n(u.prompt_tokens_details?.cached_tokens);
  return { input: n(u.prompt_tokens), cached, output: n(u.completion_tokens) };
}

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

// =====================================================================
// Automatisk tilpasning til modeller, der ikke understøtter alle parametre
// =====================================================================
const paramFixes = new StoredMap("paramFixes"); // "udbyder|model" -> liste af rettelser (gemt i storage.session)

function findFix(body, raw) {
  let msg = raw, param = "";
  try { const e = JSON.parse(raw).error || {}; msg = (e.message || raw); param = e.param || ""; } catch {}
  const has = (p) => param === p || new RegExp("['\"`]?" + p + "['\"`]?", "i").test(msg);
  const unsupported = /unsupported|not supported|unknown|unrecognized|not allowed|extra inputs|does not support|invalid/i.test(msg);
  // OpenRouter: en model, der skal tænke, afviser effort "none" ("Reasoning is mandatory … cannot be
  // disabled") – så tænker den lidt, men tænkningen sendes ikke med tilbage, og der er plads til den i max_tokens
  if (body.reasoning?.effort === "none" && has("reasoning") && /mandatory|required|cannot be disabled/i.test(msg)) return "reasoning:exclude";
  // En model uden tænkning, der afviser parameteren, får den fjernet
  if (body.reasoning && has("reasoning") && unsupported) return "drop:reasoning";
  if (!unsupported) return null;
  if ("max_tokens" in body && has("max_tokens") && /max_completion_tokens/.test(msg)) return "max_tokens->max_completion_tokens";
  if ("max_completion_tokens" in body && has("max_completion_tokens")) return "max_completion_tokens->max_tokens";
  if ("temperature" in body && has("temperature")) return "drop:temperature";
  // "none" afvist: fald tilbage til "low" i stedet for at fjerne parameteren (så ville modellen tænke mere)
  if ("reasoning_effort" in body && has("reasoning_effort")) return body.reasoning_effort === "none" ? "reasoning_effort:low" : "drop:reasoning_effort";
  if ("thinking" in body && has("thinking")) return "drop:thinking";
  if ("include_reasoning" in body && has("include_reasoning")) return "drop:include_reasoning";
  return null;
}

function applyFix(body, fix) {
  if (fix === "max_tokens->max_completion_tokens" && "max_tokens" in body) {
    body.max_completion_tokens = Math.max(body.max_tokens, 2000); delete body.max_tokens;
  } else if (fix === "max_completion_tokens->max_tokens" && "max_completion_tokens" in body) {
    body.max_tokens = Math.min(body.max_completion_tokens, 300); delete body.max_completion_tokens;
  } else if (fix === "reasoning:exclude") {
    body.reasoning = { effort: "low", exclude: true };
    if ("max_tokens" in body) body.max_tokens = Math.max(body.max_tokens, 2000);
  } else if (fix === "reasoning_effort:low") {
    body.reasoning_effort = "low";
  } else if (fix.startsWith("drop:")) {
    delete body[fix.slice(5)];
  }
}

// ---- Gemini: sikkerhedsfilter ----
const GEMINI_SAFETY = ["HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH", "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT"]
  .map(category => ({ category, threshold: "BLOCK_NONE" }));
// Har Gemini blokeret overskriften? Så sendes der intet svar – kun promptFeedback.blockReason, eller et
// svar uden tekst med finishReason SAFETY o.l. Returnerer grunden eller "".
const GEMINI_BLOCK_FINISH = /^(SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY)$/;
function geminiBlock(data) {
  if (data?.promptFeedback?.blockReason) return data.promptFeedback.blockReason;
  const fr = data?.candidates?.[0]?.finishReason;
  return fr && GEMINI_BLOCK_FINISH.test(fr) ? fr : "";
}

// OpenAI-kompatible udbydere: adressen og felterne ud over model og beskeder, fra PROVIDERS (url + body)
const OPENAI_COMPATIBLE = Object.fromEntries(Object.entries(PROVIDERS).filter(([, P]) => P.url).map(([p, P]) => [p, { url: P.url, body: P.body }]));
const isGemini = (p) => p === "gemini" || p === "gemini_free";

// feedback: kun i andet forsøg – fortæller AI'en, hvorfor det forrige svar blev afvist
// label: mærkatet på forsidekortet (fx "chok-sag"), sendes med under overskriften
// genre: linjen om meningsindlæg og ledere fra indholdsscriptet (fx "Meningsindlæg af … Overskriften er skribentens …")
// urlText: teksten fra artiklens adresse – bruges, når der intet uddrag er, og
// også, når uddraget er kort (under SHORT_EXCERPT tegn)
// Beskeden til AI'en (for sig, så puljen kan skønne tokens, før modellen er valgt)
// summary: AI'en skal også skrive et resume (»AI-resume sammen med overskriften«); svaret deles af splitSummary
function buildUserMsg(text, context, feedback, label, urlText, genre = "", summary = false) {
  // Meget korte overskrifter ("Stopper!") er også overskrifter – og har mest brug for uddraget
  const short = wordCount(text) <= 3;
  const note = short && context ? "\n\n(Overskriften er meget kort og fortæller ikke, hvad historien handler om. Brug uddraget til at skrive en overskrift, der gør det.)" : "";
  const urlLine = urlText ? "Teksten i artiklens adresse (uden æ, ø og å): " + urlText : "";
  return "Overskrift: " + text + (label ? "\nMærkat på forsiden: " + label : "") + (genre ? "\n" + genre : "") + note + (context
      ? "\n\nUddrag af artiklen:\n" + context + (urlLine ? "\n\n" + urlLine : "")
      : "\n\n(Intet uddrag tilgængeligt)" + (urlLine ? "\n" + urlLine : "")) +
    (feedback ? "\n\n" + feedback : "") + (summary ? "\n\n" + SUMMARY_INLINE : "");
}

// ---- Resume af artiklen ----
// Instruktionen står i linjen til AI'en og ikke i prompten, så den kun koster tokens, når resumeet er slået til,
// og også virker med en egen prompt
const SUMMARY_INLINE = "Skriv også et resume af artiklen. Svar med overskriften alene på første linje. " +
  "Skriv derefter på en ny linje »Resume:« efterfulgt af et neutralt resume på 3-5 sætninger (60-80 ord), kun ud fra uddraget.";
// Systemprompten til et resume i eget kald (»AI-resume, når du beder om det«)
const SUMMARY_PROMPT = "Du skriver korte, neutrale resumeer af danske nyhedsartikler. Skriv på dansk et resume på 3-5 sætninger " +
  "(60-80 ord) af artiklens tekst. Brug kun oplysninger fra teksten, og gengiv holdninger som den, der har dem. " +
  "Ingen overskrift, ingen punktopstilling og ingen indledning som »Artiklen handler om«. " +
  "Er teksten kun en kort beskrivelse, skrives et tilsvarende kortere resume. Svar kun med resumeet.";
const SUMMARY_TOKENS = 700;        // plads til overskrift og resume i svaret
const SUMMARY_MAX_CHARS = 1200;
const SUMMARY_MARK = /^[ \t]*[*_#]*[ \t]*resum[eé][ \t]*[*_]*[ \t]*:[ \t]*[*_]*[ \t]*/im;
function cleanSummary(t) {
  return stripMarkdown(String(t || "").replace(/^\s*resum[eé]\s*:\s*/i, "").replace(/\s+/g, " ").trim()).slice(0, SUMMARY_MAX_CHARS);
}
// Svaret deles i overskriften (før »Resume:«) og resumeet (efter). Uden »Resume:« er hele svaret overskriften
function splitSummary(t) {
  const s = String(t || ""), m = SUMMARY_MARK.exec(s);
  return m ? { head: s.slice(0, m.index).trim(), summary: cleanSummary(s.slice(m.index + m[0].length)) } : { head: s, summary: "" };
}

// Kilo Auto og OpenRouters Free Models Router vælger selv modellen. Loggen viser, hvilken model der svarede –
// første gang og hver gang den skifter.
const lastAnswerModel = new StoredMap("lastAnswerModel");   // Gemt i storage.session
function logAnswerModel(key, who, chosen, answered) {
  const m = answered || "(ukendt model)", prev = lastAnswerModel.get(key);
  if (prev === m) return;
  lastAnswerModel.set(key, m);
  ulog("info", who, chosen, "→ svar fra", m + (prev ? " (skiftet model)" : ""));
}

// =====================================================================
// Ét AI-kald (eller et "raw"-kald til »Få forslag til prompten«): bygger kaldet, venter på plads i gratis-grænsen,
// tilpasser ved HTTP 400 og prøver én gang mere ved et tomt svar. pre = plads, puljen allerede har reserveret;
// feedback = hvorfor forrige svar blev afvist. Giver { text, truncated }.
// =====================================================================
// AI_TIMEOUT_MS (30 s for selve kaldet) står i shared.js sammen med fanens tidsgrænser
const FIX_ATTEMPTS = 4;        // højst så mange tilpasninger af kaldet efter HTTP 400
async function callAI({ text = "", settings, context = "", signal, feedback = "", label = "", urlText = "", genre = "", pre = null, raw = null, summary = false }) {
  // Chromes indbyggede AI svarer kun med første linje: intet resume i samme kald
  summary = summary && !raw && settings.provider !== "chrome_local";
  await storedReady();
  const prompt = raw ? raw.system : settings.prompt;
  const userMsg = raw ? raw.user : buildUserMsg(text, context, feedback, label, urlText, genre, summary);
  if (!isProvider(settings.provider)) throw new Error("Ukendt udbyder: " + settings.provider);
  const ollama = settings.provider === "ollama";
  const model = ollama ? String(settings.model || "").trim() : pickModel(settings.provider, settings.model)?.id || FIXED_MODELS[settings.provider];
  if (ollama && !model) throw ollamaError("noModel");
  if (settings.provider === "chrome_local") {
    if (raw) throw new Error("Chromes indbyggede AI kan ikke bruges til forslag til prompten");
    return callLocalAI(prompt, userMsg, signal, !!feedback);
  }
  if (!settings.apiKey && NEEDS_KEY(settings.provider)) throw new Error("Ingen API-nøgle");

  const kilo = isKiloTier(settings.provider);
  const ctx = { ...buildRequest(settings, model, prompt, userMsg, raw || (summary ? { maxTokens: SUMMARY_TOKENS } : null)), settings, model, signal, pre,
    tier: tierFor(settings.provider, model),   // betalte OpenRouter-modeller har ingen; hver Groq-model sin egen
    chars: prompt.length + userMsg.length,
    adaptKey: settings.provider + "|" + model,   // Rettelser huskes pr. udbyder + model (Gemini har intet model-felt i kaldet)
    // Free Models Router vælger en ny model ved hvert kald: en rettelse gælder kun det ene kald og huskes ikke
    router: settings.provider === "openrouter" && model === "openrouter/free" };
  const baseBody = JSON.stringify(ctx.body);
  (paramFixes.get(ctx.adaptKey) || []).forEach(fix => applyFix(ctx.body, fix));

  let data, rewritten, rawText;
  for (let emptyTry = 0; ; emptyTry++) {
    let ms;
    ({ raw: rawText, ms } = await sendWithFixes(ctx));
    // Et 200-svar, der ikke er JSON (fx HTML fra en proxy), giver en læsbar fejl i stedet for »Unexpected token <«
    try { data = JSON.parse(rawText); } catch { throw new Error("Svaret fra udbyderen er ikke JSON: " + rawText.slice(0, 200)); }
    recordHealth(settings.provider, model, true);
    // Free Models Router og Kilo Auto vælger selv modellen: svaret fortæller hvilken
    if (settings.provider === "openrouter") logAnswerModel(settings.provider + "|" + model, "OpenRouter:", pickModel(settings.provider, model).name, data.model);
    if (kilo) logAnswerModel(settings.provider, "Kilo Code:", MODEL_NAMES[settings.provider], data.model);
    recordUsage(statsKey(settings.provider, model), { ...usageFrom(settings.provider, data), ms, retry: !!feedback,   // feedback = andet forsøg
      kind: raw?.kind || (summary ? "inline" : "") });
    rewritten = answerText(settings.provider, data, kilo || ollama);   // Også Ollama kan skrive <think>…</think>
    // Tomt svar, fordi tænkningen brugte hele pladsen (Free Models Router), eller fordi tænkningen står i "reasoning"
    // og intet i "content" (Kilo Code, uanset finish_reason): prøves én gang mere, forfra med tænkning slået fra
    const fr = data.choices?.[0]?.finish_reason || "?";
    const thoughtOut = (ctx.router && !rewritten && fr === "length") || (kilo && !rewritten);
    if (!thoughtOut) break;
    if (emptyTry >= 1) throw thoughtOutError(kilo, data, fr);
    if (kilo) ulog("info", "Kilo Code:", data.model || "(ukendt model)", "gav tomt svar (finish_reason: " + fr + ") – prøver igen");
    else ulog("info", "OpenRouter:", data.model || "(ukendt model)", "brugte hele pladsen på at tænke – prøver igen");
    ctx.body = JSON.parse(baseBody);
  }
  if (!rewritten && isGemini(settings.provider)) {
    const why = geminiBlock(data);
    if (why) { const e = new Error("Gemini blokerede overskriften (" + why + ")"); e.blocked = why; throw e; }
  }
  if (!rewritten) throw new Error("Tomt svar fra AI. Rå svar: " + rawText.slice(0, 500));
  let truncated = data.stop_reason === "max_tokens" ||
    data.choices?.[0]?.finish_reason === "length" ||
    data.candidates?.[0]?.finishReason === "MAX_TOKENS";
  if (raw) return { text: String(rewritten).trim(), truncated };
  if (!summary) return { text: cleanHeadline(rewritten), truncated };
  // Afskåret efter »Resume:«: overskriften er hel, men det afskårne resume bruges ikke
  const sp = splitSummary(rewritten);
  if (truncated && sp.summary) { truncated = false; sp.summary = ""; }
  if (sp.summary) recordInlineSummary(statsKey(settings.provider, model));
  return { text: cleanHeadline(sp.head), truncated, summary: sp.summary };
}

// Chromes indbyggede AI: lokalt, kun antal kald og svartid tælles
async function callLocalAI(prompt, userMsg, signal, retry) {
  const out = String(await localPrompt(prompt, userMsg, signal) || "").trim();
  if (!out) throw new Error("Tomt svar fra Chromes indbyggede AI");
  recordHealth("chrome_local", FIXED_MODELS.chrome_local, true);
  recordUsage("chrome_local", { input: 0, output: 0, ms: lastLocalMs, retry });
  return { text: cleanHeadline(out.split("\n")[0]), truncated: false };
}

// Adressen, headerne og kroppen for et kald: OpenAI-kompatible udbydere ud fra PROVIDERS (url + body), Anthropic og Gemini
// hver sin form. raw: mere plads til et længere svar
function buildRequest(settings, model, prompt, userMsg, raw) {
  const key = settings.apiKey;
  let url, body, headers = { "Content-Type": "application/json" };
  const chat = OPENAI_COMPATIBLE[settings.provider];
  if (chat) {
    url = chat.url;
    if (NEEDS_KEY(settings.provider)) headers["Authorization"] = "Bearer " + key;   // Kilo uden nøgle sender ingen
    body = { model, messages: [{ role: "system", content: prompt }, { role: "user", content: userMsg }], ...chat.body(model) };
  } else if (settings.provider === "anthropic") {
    url = "https://api.anthropic.com/v1/messages";
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    // Systemprompten markeres til caching. Er den under Anthropics minimum (512 tokens for
    // Haiku 5.5), ignoreres markeringen bare – uden fejl og uden ekstra pris.
    body = { model, max_tokens: 300, system: [{ type: "text", text: prompt, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: userMsg }], thinking: { type: "disabled" } };
  } else {   // Gemini (begge)
    url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    headers["x-goog-api-key"] = key; // nøglen i en header i stedet for i adressen
    // Laveste filter for de fire kategorier, man selv må justere. Nyheder om krimi, sex osv.
    // blev ellers blokeret. PROHIBITED_CONTENT og OTHER kan ikke slås fra – dem håndterer geminiBlock().
    body = { contents: [{ parts: [{ text: prompt + "\n\n" + userMsg }] }], safetySettings: GEMINI_SAFETY };
  }
  if (raw) {
    if (isGemini(settings.provider)) body.generationConfig = { maxOutputTokens: raw.maxTokens };
    else for (const k of ["max_tokens", "max_completion_tokens"]) if (k in body) body[k] = Math.max(body[k], raw.maxTokens);
  }
  return { url, headers, body };
}

// Sender kaldet, til det lykkes eller fejler endeligt: plads i gratis-grænsen reserveres (eller puljens reservation bruges),
// reservationen rettes til det faktiske forbrug, og en afvist parameter (HTTP 400) tilpasses og huskes. Giver { raw, ms }.
async function sendWithFixes(ctx) {
  for (let attempt = 0; ; attempt++) {
    const { reserved, stamp } = await reserveSlot(ctx);
    if (ctx.signal?.aborted) throw offError("aborted: slukket");
    const send = () => fetchWithTimeout(ctx.url, { method: "POST", headers: ctx.headers, body: JSON.stringify(ctx.body) }, AI_TIMEOUT_MS, ctx.signal);
    const ollama = ctx.settings.provider === "ollama";
    let t0 = Date.now();
    // Ollama får ét kald ad gangen (en lokal model tager dem alligevel i kø); tidsgrænsen (30 s) gælder fra kaldet sendes
    const { res, raw } = ollama ? await ollamaQueue(() => { t0 = Date.now(); return ollamaSend(send, ctx); }) : await send();
    const ms = Date.now() - t0;   // svartid for selve kaldet (ikke ventetid i kø eller minutgrænse)
    if (ctx.tier) await settleReservation(ctx, raw, reserved, stamp, res.ok);
    const status = responseStatus(ctx.settings.provider, res, raw);
    if (res.ok && status === res.status) return { raw, ms };
    // Kilos 429 sætter varianten på pause (se KILO_PAUSE_MS). Fejlen kastes, så puljen straks tager reserven;
    // uden reserve stopper næste forsøg ved pausen i gateOnce uden at sende noget
    if (status === 429 && isKiloTier(ctx.tier)) await setKiloPause(ctx.tier);
    if (ollama && status === 403) throw ollamaError("origins");
    const fix = status === 400 && attempt < FIX_ATTEMPTS ? findFix(ctx.body, raw) : null;
    if (!fix) {
      const kind = rejectKind(ctx.settings.provider, status, raw);
      if (kind) recordHealth(ctx.settings.provider, ctx.model, false, kind);
      if (ollama && kind === "model") throw ollamaError("unknown", ctx.model);
      throw httpError(status, raw);
    }
    applyFix(ctx.body, fix);
    if (!ctx.router) paramFixes.set(ctx.adaptKey, [...(paramFixes.get(ctx.adaptKey) || []), fix]);
    ulog("info", "Model", ctx.body.model, "– tilpasser kald:", fix, ctx.router ? "(kun dette kald)" : "");
  }
}
// En afvist forespørgsel: teksten har status og starten af svaret (loggen og beskeden); quota = kvoten hos
// udbyderen er brugt (HTTP 429, eller udbyderens egen kode for en brugt kvote)
function httpError(status, raw) {
  const body = String(raw || "").slice(0, 2000);
  return new UnbaitError(`HTTP ${status}: ${body.slice(0, 300)}`,
    { code: "http", status, body, quota: status === 429 || /RESOURCE_EXHAUSTED|insufficient_quota/.test(body) });
}
// Midlertidigt problem hos udbyderen (kvote, overbelastet, serverfejl): køen prøver igen, og puljen lader modellen hvile
const BUSY_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const isBusyError = (e) => e?.code === "http" && BUSY_STATUS.has(e.status);
// Fejl, køen prøver igen: et travlt svar, intet net eller tidsgrænsen for kaldet
const isRetryable = (e) => isBusyError(e) || e?.code === "network" || e?.code === "timeout";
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
// ---- Ollama ----
const ollamaQueue = serialQueue();
// Beskederne til statusboksen og »Test forbindelse« (som i svAIr). Fejlene har koden "ollama" (ollamaError), som køen
// ikke prøver igen, så en Ollama, der ikke kører eller er for langsom, ikke prøves igen fire gange
const OLLAMA_MSG = {
  noModel: "Vælg en Ollama-model i indstillingerne",
  origins: "Ollama afviste kaldet fra unbAIt DK. Ollama skal have lov til at tage imod kald fra udvidelsen (OLLAMA_ORIGINS). Se indstillingerne",
  offline: "Ingen forbindelse til Ollama på denne computer. Start Ollama, og prøv igen",
  slow: "Ollama svarede ikke inden for 30 sekunder. Modellen er for langsom på denne computer",
  noPermission: "Chrome gav ikke lov til Ollama. Vælg Ollama i indstillingerne igen",
  unknown: (m) => `Ollama kender ikke modellen »${m}«. Vælg en anden model i indstillingerne`
};
// Ollamas fejl har koden "ollama", så køen ikke prøver dem igen; kind = nøglen i OLLAMA_MSG
const ollamaError = (kind, ...args) => {
  const m = OLLAMA_MSG[kind];
  return new UnbaitError(typeof m === "function" ? m(...args) : m, { code: "ollama", kind });
};
async function ollamaSend(send, ctx) {
  if (!(await chrome.permissions.contains({ origins: OLLAMA_ORIGINS }).catch(() => false))) throw ollamaError("noPermission");
  if (ctx.signal?.aborted) throw offError("aborted: slukket");
  try { return await send(); }
  catch (e) {
    if (ctx.signal?.aborted || isOff(e)) throw e;
    throw ollamaError(e?.code === "timeout" ? "slow" : "offline");
  }
}
// Indstillingssidens »Hent modeller fra Ollama«: { models: [navne] } eller { error: "permission" | "origins" | "offline" | "http" }
async function ollamaModels() {
  if (!(await chrome.permissions.contains({ origins: OLLAMA_ORIGINS }).catch(() => false))) return { error: "permission" };
  try {
    const { res, raw } = await fetchWithTimeout(OLLAMA_URL + "/api/tags", { method: "GET" }, 8000);
    if (res.status === 403) return { error: "origins" };
    if (!res.ok) return { error: "http", status: res.status };
    let list = [];
    try { list = (JSON.parse(raw).models || []).map(m => String(m.name || m.model || "")).filter(Boolean); } catch {}
    return { models: [...new Set(list)].sort((a, b) => a.localeCompare(b)) };
  } catch {
    return { error: "offline" };
  }
}

// Plads til ét kald: puljens reservation (pre, kun første gang), ellers ventes der på plads i minutvinduet
async function reserveSlot(ctx) {
  if (!ctx.tier) return { reserved: 0, stamp: 0 };
  const pre = ctx.pre; ctx.pre = null;
  if (pre && pre.tier === ctx.tier) return { reserved: pre.reserved, stamp: pre.stamp };
  const reserved = estimateTokens(ctx.tier, ctx.chars);
  return { reserved, stamp: await freeTierGate(reserved, ctx.signal, ctx.tier) };
}
// Reservationen rettes til det faktiske forbrug (udbyderen oplyser det i svaret). Groq tæller ikke tokens fra cache med i sin minutgrænse.
async function settleReservation(ctx, raw, reserved, stamp, ok) {
  let used = reserved;
  try {
    const d = JSON.parse(raw);
    if (ctx.tier === "gemini_free") used = d.usageMetadata?.totalTokenCount ?? reserved;
    else if (d.usage) used = Math.max(0, (Number(d.usage.total_tokens) || 0) - (Number(d.usage.prompt_tokens_details?.cached_tokens) || 0)) || reserved;
  } catch {}
  if (used !== reserved) await adjustFreeTokens(used - reserved, stamp, ctx.tier);
  if (ok) learnTokens(ctx.tier, ctx.chars, used);
}
// OpenRouter kan sende en fejl inde i et svar med status 200 ({"error": {"code": 400, …}}, intet "choices"):
// den behandles som en fejl med fejlens egen kode, så kaldet kan tilpasses og prøves igen
function responseStatus(provider, res, raw) {
  if (res.ok && provider === "openrouter") {
    try { const d = JSON.parse(raw); if (d.error && !d.choices?.length) return Number(d.error.code) || 500; } catch {}
  }
  return res.status;
}
// Svarets tekst pr. udbyderform. Tænkning, der står i selve svaret (<think>…</think>), fjernes ved Kilo Code og Ollama
function answerText(provider, data, kilo) {
  if (provider === "anthropic") {
    const textBlock = data.content?.find(c => c.type === "text" || c.text);
    return textBlock?.text || data.content?.[0]?.text;
  }
  if (isGemini(provider)) return (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("").trim();
  let t = data.choices?.[0]?.message?.content;
  if (kilo && t) t = String(t).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return t;
}
// To tomme svar i træk: ikke en fejl for brugeren (rewriteError lader originalen stå)
function thoughtOutError(kilo, data, fr) {
  const e = new Error(kilo ? "Kilo Code: " + (data.model || "modellen") + " gav tomt svar (finish_reason: " + fr + ")"
    : "OpenRouter: " + (data.model || "modellen") + " brugte hele pladsen på at tænke");
  e.thoughtOut = data.model || "?"; e.thoughtWho = kilo ? "Kilo Code" : "OpenRouter"; e.finishReason = kilo ? fr : "";
  return e;
}

// Er AI'ens svar det samme som originalen? Store og små bogstaver, mellemrum, anførselstegn og
// afsluttende tegn (. ! ? …) tæller ikke. Så er det ikke en omskrivning.
// headlineKey står i shared.js
const sameHeadline = (a, b) => !!headlineKey(a) && headlineKey(a) === headlineKey(b);

// Svarets anførselstegn fjernes, og ét afsluttende punktum (ikke »…« eller »...«).
// Markdown-fremhævning fjernes også: nogle modeller sætter **fed** eller *kursiv* om svaret eller enkelte ord
const QUOTES = /^["'“”»«]+|["'“”»«]+$/g;
function stripMarkdown(t) {
  return t.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, "$1$2")
    .replace(/^\*+\s*|\s*\*+$/g, "");
}
function cleanHeadline(t) {
  return stripMarkdown(String(t).replace(QUOTES, "").trim()).replace(QUOTES, "").trim().replace(/(?<![.…])\.$/, "").trim();
}

// Afvis svar der ikke lever op til prompten: intet spørgsmål eller udråb,
// ingen kommentarer, ikke afskåret. Ordgrænse: 17 ord i første forsøg og 20 ord i
// andet forsøg, så en lidt for lang, men korrekt overskrift slår clickbait-originalen.
// MAX_WORDS_FIRST og MAX_WORDS_RETRY står i shared.js
// Uddrag under så mange tegn regnes som korte: så sendes adressens tekst også med
const SHORT_EXCERPT = 400;
// Tegngrænsen følger ordgrænsen (CHARS_PER_WORD tegn pr. ord) – dog mindst MAX_LEN_FACTOR × originalens længde –
// så en lang, men tilladt overskrift ikke afvises på antal tegn
const CHARS_PER_WORD = 9, MAX_LEN_FACTOR = 1.8;
// Kommentarkontrollen afgøres KUN af konkrete formuleringer, hvor AI'en taler om opgaven.
// Et emneord (»overskriften«, »uddraget«, »teksten«, »du« …) er ikke i sig selv en kommentar – det kan være en
// almindelig nyhed, fx »Avis retter overskriften efter kritik fra minister«. Formuleringerne gælder altid,
// uanset hvad originalen indeholder. Testet mod de 2.376 overskrifter og tekster i tests/pages (ingen rammes).
const COMMENT_PHRASES = [
  // En mærkat foran svaret: »Overskrift:«, »Ny overskrift:«, »Her er en neutral overskrift:«, »Omskrevet:«
  // – kun når der intet andet står før kolonnet (»Avis' overskrift om minister: …« er en nyhed)
  /^\s*(her er\s+(en|den|min)\s+)?((ny|nye|neutral|neutrale|omskrevet|omskrevne|alternativ|alternative|foreslået|forslag til|mere|informativ|informative|bedre)\s+)*(overskrift(en)?|omskrivning(en)?|omskrevet)\s*(er|lyder)?\s*:/i,
  /^\s*bemærk\s*:/i,                                                                 // »Bemærk: …«
  /\bher er (en|den|min)\b[^.:]{0,40}\b(overskrift|omskrivning)/i,                   // »Her er en ny og mere neutral overskrift …«
  /\b(den|min) (nye|neutrale|omskrevne|alternative|foreslåede|bedre|mere neutrale|mere informative) (overskrift|omskrivning)(en)?\b/i,   // »Den nye overskrift er …«
  // AI'en om selve opgaven – ikke citater som »Minister: Jeg kan ikke fortsætte«
  /\bjeg (kan|kunne) ikke (omskrive|skrive|finde|se|give|hjælpe|lave|besvare|afgøre|vurdere|læse)\b/i,
  /\bjeg (har|skal|vil) (omskrevet|omskrive|skrive|skrevet|lave|give|foreslå)\b/i,
  /\bsend mig (artiklen|teksten|uddraget|mere)\b|\b(du sender|du har sendt|angivne tekst|intet uddrag)\b/i,
  /\bingen oplysninger (i|om) (uddraget|teksten|artiklen|overskriften)\b/i,
  /\bifølge (artiklen|uddraget|overskriften|teksten)\b/i,                           // Haikus »ifølge artiklen …«
  // Ord i sammenhæng – AI'en taler om sine egne input. Fx »… men uddraget
  // oplyser ikke, hvad historien ellers handler om«. Ordet alene afviser ikke (»Avis retter overskriften …« er en nyhed)
  /\b(uddraget|artiklen|teksten|overskriften)\s+(ikke\s+)?(oplyser|nævner|siger|fortæller|beskriver|indeholder|viser|angiver|forklarer|uddyber|præciserer|giver|har ingen|nævnes|oplyses)\b/i,
  /\b(fremgår|står|nævnes|oplyses|omtales|beskrives)\s+(ikke\s+)?(i|af)\s+(uddraget|artiklen|teksten|overskriften)\b/i,
  /\b(uden|manglende|mangler)\s+(et\s+)?uddrag\b/i,
  /\bden originale overskrift\b/i,
  /\bhvad (historien|artiklen) (ellers |egentlig |konkret )?handler om\b/i
];
// »du« og »dig« er en kommentar, når originalen ikke selv har dem
const READER_WORDS = /\b(du|dig)\b/i;
function isAIComment(out, original = "") {
  return COMMENT_PHRASES.some(re => re.test(out)) || (READER_WORDS.test(out) && !READER_WORDS.test(original));
}

// Hvorfor et svar afvises: "" = godkendt, ellers en grund (bruges i beskeden til andet forsøg)
function rejectReason(original, out, truncated, maxWords = MAX_WORDS_FIRST) {
  if (truncated) return "afskaaret";
  if (!out) return "tomt";
  if (/[\r\n]/.test(out)) return "linjer";
  if (/[?!]/.test(out)) return "tegn";
  if (wordCount(out) > maxWords) return "lang";
  if (out.length > Math.max(maxWords * CHARS_PER_WORD, original.length * MAX_LEN_FACTOR)) return "lang";
  if (isAIComment(out, original)) return "kommentar";
  return "";
}
// En gemt omskrivning, der er længere end de nuværende ordgrænser (fx efter brugeren har sænket
// dem), bruges ikke – overskriften omskrives igen. Grænsen for andet forsøg gælder, for det er den højeste.
// »Live:« foran tæller ikke med (som ved selve omskrivningen)
function cachedTooLong(original, cachedText, settings) {
  if (!cachedText || cachedText === SKIP) return false;
  const orig = stripLive(original), out = stripLive(cachedText);
  return rejectReason(orig, out, false, settings.maxWordsRetry || MAX_WORDS_RETRY) === "lang";
}

// Gemt post, der stadig kan bruges (fælles for lookupCached og rewriteHeadline), ellers null:
// - en gemt »omskrivning«, der er identisk med originalen, bruges ikke (slettes) – overskriften prøves igen
// - en omskrivning, der er længere end de nuværende ordgrænser, bruges ikke
async function readUsableCache(key, text, settings) {
  const e = await readCache(key);
  if (!e) return null;
  // Omskrivninger, der blev gemt med Markdown-stjerner, renses, når de læses
  if (typeof e.v === "string" && e.v !== SKIP) e.v = cleanHeadline(e.v);
  if (e.v !== SKIP && sameHeadline(text, e.v)) { await chrome.storage.local.remove(key); return null; }
  if (cachedTooLong(text, e.v, settings)) return null;
  return e;
}

// Beskeden, der sendes med i andet forsøg (under overskrift og uddrag – prompten røres ikke)
// Svar fra en sikkerhedsmodel bag OpenRouters Free Models Router
const ROUTER_SAFETY = /^\s*User Safety\s*:/i;
function retryFeedback(reason, out) {
  const words = wordCount(out);
  const why = {
    linjer: "det fyldte flere linjer. Svar kun med én linje: selve overskriften",
    tegn: "det indeholdt spørgsmålstegn eller udråbstegn. Skriv et udsagn uden dem",
    lang: `det var for langt (${words} ord). Skriv en kortere overskrift`,
    kommentar: "det indeholdt en kommentar eller en henvisning til overskriften, artiklen eller uddraget. Svar kun med selve overskriften",
    afskaaret: "det blev afskåret. Skriv en kortere overskrift",
    tomt: "det var tomt. Svar kun med selve overskriften"
  }[reason] || "det ikke opfyldte kravene. Svar kun med selve overskriften";
  const prev = String(out || "").replace(/\s+/g, " ").trim().slice(0, 200);
  return `(Dit forrige svar blev afvist, fordi ${why}.` + (prev ? ` Dit forrige svar: »${prev}«)` : ")");
}

// =====================================================================
// Pulje: den valgte model først; er dens minut- eller dagsgrænse fyldt, bruges den første ledige model i
// brugerens liste (prioriteret rækkefølge) i stedet for at vente. Kun hvis den valgte model har gratis-grænser og
// listen har modeller med nøgle. Cache og forbrug følger den model, der svarede.
// =====================================================================
const poolCool = new StoredMap("poolCool");   // modellens id -> tidspunkt, den må bruges igen (efter 429/5xx fra udbyderen); gemt i storage.session
const POOL_COOL_MS = 60000;
// Kortene i storage.session er først læst ind kort efter, at baggrundsscriptet er startet (StoredMap.ready). Kaldene
// venter på dem, så fx en kendt rettelse af kaldet også bruges i første kald, efter at Chrome har genstartet scriptet
const storedReady = () => Promise.all([tokPerChar, paramFixes, lastAnswerModel, poolCool].map(m => m.ready));
function poolCandidates(settings) {
  const tier = tierFor(settings.provider, settings.model);
  const first = { id: poolId(settings.provider, settings.model), tier, settings };
  if (!tier) return [first];
  const out = [first];
  const known = new Map(poolEntries().map(e => [e.id, e]));
  for (const id of settings.pool || []) {
    const e = known.get(id), key = e && (NEEDS_KEY(e.provider) ? settings.keys?.[e.provider] : "");
    if (!e || (NEEDS_KEY(e.provider) && !key) || out.some(c => c.id === id)) continue;
    const model = e.model || FIXED_MODELS[e.provider];
    out.push({ id, tier: tierFor(e.provider, model), settings: { ...settings, provider: e.provider, model, apiKey: key } });
  }
  return out;
}
async function chooseTarget(settings, chars, signal) {
  await storedReady();
  const cands = poolCandidates(settings);
  if (cands.length < 2) return { settings };   // ingen pulje: callAI venter selv på plads
  for (;;) {
    let wait = Infinity, firstFull = null;
    for (const c of cands) {
      const cool = (poolCool.get(c.id) || 0) - Date.now();
      if (cool > 0) { wait = Math.min(wait, cool); continue; }
      const reserved = estimateTokens(c.tier, chars);
      const r = await gateOnce(reserved, c.tier);
      if (r.stamp) return { settings: c.settings, id: c.id, pre: { tier: c.tier, reserved, stamp: r.stamp } };
      if (r.wait) wait = Math.min(wait, r.wait); else if (!firstFull) firstFull = r.full;
    }
    if (!isFinite(wait)) throw firstFull || limitError("Ingen model til rådighed");   // alle har nået dagsgrænsen
    await sleep(wait, signal);
  }
}

// =====================================================================
// Kø og annullering
// Højst 3 AI-kald samtidig. Slukkes UnbaitDK, afbrydes igangværende kald, og
// ventende kald startes aldrig.
// =====================================================================
let aiActive = 0;
const aiWaiting = [];
let epoch = 0;                       // tælles op ved sluk – gamle opgaver er så ugyldige
const activeControllers = new Set();

async function enqueue(fn) {
  const myEpoch = epoch;
  while (aiActive >= 3) await new Promise(r => aiWaiting.push(r));
  aiActive++;
  const ctrl = new AbortController();
  activeControllers.add(ctrl);
  try {
    for (let attempt = 0; ; attempt++) {
      // Tjek lige før hvert kald, at UnbaitDK stadig er tændt
      if (myEpoch !== epoch || !(await isEnabled()) || ctrl.signal.aborted) throw offError();
      try { return await fn(ctrl.signal); }
      catch (e) {
        if (isOff(e) || ctrl.signal.aborted) throw offError();
        if (attempt < 3 && isRetryable(e)) {
          await sleep(2000 * (attempt + 1), ctrl.signal).catch(() => {});   // slukket under ventetiden: fanges i næste forsøg
          continue;
        }
        throw e;
      }
    }
  } finally {
    activeControllers.delete(ctrl);
    aiActive--;
    aiWaiting.shift()?.();
  }
}

function cancelAll() {
  epoch++;
  for (const c of activeControllers) c.abort();
}

// Samme artikel + overskrift + indstillinger + uddrag deles mellem samtidige forespørgsler.
// Hver forespørgsel fra en fane har et jobId; afbryder alle fanerne, stoppes kaldet.
const inFlight = new Map(); // nøgle -> { promise, ctrl, waiters:Set }
const jobToFlight = new Map();
// Annulleringer, der kommer, før opgaven er registreret (mens indstillinger og cache læses) – job-id -> tidspunkt
const earlyCancels = new Map();
const EARLY_CANCEL_TTL = 60000;
function takeEarlyCancel(jobId) {
  const now = Date.now();
  for (const [id, t] of earlyCancels) if (now - t > EARLY_CANCEL_TTL) earlyCancels.delete(id);
  return jobId != null && earlyCancels.delete(jobId);
}

// =====================================================================
// Omskrivning af én overskrift. rewriteHeadline tjekker indstillinger, »Behold originalen« og cachen og
// deler samtidige forespørgsler; runRewrite laver selve omskrivningen (rewriteAttempts: op til to kald gennem puljen,
// callPooled) og gemmer resultatet; rewriteError oversætter en fejl til svaret til fanen.
// force (»Prøv igen« / »Omskriv alligevel«): den gemte omskrivning springes over, og der laves altid et nyt
// AI-kald – også selv om samme overskrift er i gang andre steder. Svaret erstatter cacheposten.
// =====================================================================
// Liveblogs – »Live:« foran originalen fjernes, før AI'en får overskriften, og sættes foran svaret igen
const LIVE_PREFIX = /^\s*live\s*:\s*/i;
const stripLive = (t) => String(t).replace(/^\s*live\b\s*:?\s*/i, "");

async function rewriteHeadline({ text, article, context, label = "", genre = "", urlText = "", jobId, force = false }) {
  maybeCleanCache().catch(warnErr("cache-oprydning"));
  const settings = await getSettings(); // fast øjebliksbillede for hele opgaven
  if (!settings.enabled) return offReply();
  if (!settings.apiKey && NEEDS_KEY(settings.provider)) return { error: "Ingen API-nøgle sat", code: "nokey" };
  if (!force && await isKept(article, text)) return { kept: true };   // »Behold originalen«

  const key = await cacheKeyFor(article, text, await settingsSignature(settings));
  const excerptHash = await sha((context || "") + (label ? "\n#" + label : "") + (genre ? "\n=" + genre : ""));
  // Cache: samme artikel, overskrift og indstillinger – og samme uddrag
  // Et nyt svar (under 2 timer) bruges, selv om uddraget afviger lidt: EB's artikelsider ændrer
  // sig fra hentning til hentning (fx tidspunkter), og det må ikke koste et nyt kald.
  // Først når posten er ældre end 2 timer, afgør uddraget, om artiklen er ændret.
  const cached = force ? null : await readUsableCache(key, text, settings);
  const fresh = cached && Date.now() - cached.t <= REVALIDATE_AFTER;
  if (cached && (fresh || cached.x === excerptHash)) {
    // Artiklen er uændret: markér posten som tjekket, så den ikke tjekkes igen foreløbig
    if (!fresh && cached.v !== SKIP) await writeCache(key, cached.v, excerptHash, cached.s);
    if (cached.v === SKIP) return { skip: true, cached: true };
    return { rewritten: cached.v, cached: true, ...(cached.s ? { summary: cached.s } : {}) };
  }
  // Blev opgaven annulleret, mens indstillinger og cache blev læst, startes intet kald
  if (takeEarlyCancel(jobId)) return { cancelled: true };

  // Samtidige forespørgsler på samme artikel + overskrift deler ét kald, også med lidt forskelligt uddrag.
  // Et afbrudt kald genbruges ikke – det ville give den nye opgave »UnbaitDK er slukket«.
  const flightKey = force ? key + "|force|" + jobId : key;   // »Prøv igen« deler ikke kald
  let flight = inFlight.get(flightKey);
  if (flight?.ctrl.signal.aborted) flight = null;
  if (!flight) {
    const ctrl = new AbortController();
    flight = { ctrl, waiters: new Set() };
    flight.promise = runRewrite({ text, article, context, label, genre, urlText, settings, key, excerptHash, force, ctrl })
      .finally(() => { if (inFlight.get(flightKey) === flight) inFlight.delete(flightKey); });   // kun sin egen post
    inFlight.set(flightKey, flight);
  }
  if (jobId) { flight.waiters.add(jobId); jobToFlight.set(jobId, flight); }
  try { return await flight.promise; }
  finally { if (jobId) { flight.waiters.delete(jobId); jobToFlight.delete(jobId); } }
}

// Loglinje med udbyder/model og artiklens adresse på næste linje
const logArticle = (level, used, article, ...msg) => ulogM(level, logModel(used), ...msg, "\n   Adresse:", article || "(intet link)");

// Selve omskrivningen: kaldene, kvalitetstjekket, cachen og loggen. Giver svaret til fanen.
async function runRewrite(job) {
  const { text, article, context, settings, key, excerptHash, force } = job;
  const liveMatch = LIVE_PREFIX.exec(text);
  const aiText = liveMatch ? text.slice(liveMatch[0].length) : text;
  const st = { used: settings };   // Den model (valgt eller fra puljen), der svarede sidst
  // Loglinje om overskriften med udbyder/model og artiklens adresse på næste linje
  const logHeadline = (level, ...msg) => logArticle(level, st.used, article, ...msg);
  // Afvisningen huskes i 1 dag – men ikke ved »Prøv igen« (force), som beholder den gamle omskrivning
  const skipRemembered = async () => { if (!force) await writeCache(key, SKIP, excerptHash); return { skip: true }; };
  try {
    const rewritten = await rewriteAttempts({ ...job, aiText, liveMatch, st, logHeadline });
    // Uden uddrag kan afvisningen skyldes, at artiklen ikke blev hentet i tide.
    // Så huskes afvisningen ikke, og overskriften prøves igen ved næste indlæsning.
    if (!rewritten) return context ? skipRemembered() : { skip: true };
    // Et svar, der er identisk med originalen, vises ikke (intet AI-ikon) og huskes i 1 dag
    if (sameHeadline(aiText, rewritten)) {
      logHeadline("warn", `Uændret svar ${context ? `[uddrag: ${context.length} tegn]` : "[intet uddrag]"} for`, text);
      return skipRemembered();
    }
    const out = liveMatch ? "Live: " + stripLive(rewritten) : rewritten;
    await writeCache(key, out, excerptHash, st.summary); // gemmes under opgavens egen nøgle
    recordApproved(statsKey(st.used.provider, st.used.model), !!st.inline);
    return { rewritten: out, ...(st.summary ? { summary: st.summary } : {}) };
  } catch (err) {
    return rewriteError(err, st.used, text, logHeadline, skipRemembered);
  }
}

// Op til to AI-kald: et afvist svar prøves én gang mere med det samme – AI'en svarer ikke ens hver gang – og andet
// forsøg får at vide, hvorfor det første blev afvist. Giver den godkendte overskrift (uden »Live:«) eller "".
async function rewriteAttempts({ text, aiText, context, label, genre, urlText, settings, ctrl, liveMatch, st, logHeadline }) {
  // Adressens tekst sendes med, når der intet uddrag er, eller uddraget er kort
  const useUrl = urlText && (!context || context.length < SHORT_EXCERPT) ? urlText : "";
  // Resume i samme kald: kun i første forsøg og kun med et rigtigt uddrag (st.summary = resumeet)
  const wantSummary = settings.summaryMode === "inline" && !!context && !context.startsWith("Artiklens titel:");
  let feedback = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const summary = wantSummary && attempt === 1;
    let { text: rewritten, truncated, summary: sum } = await enqueue((signal) => callPooled({ aiText, context, label, genre, useUrl, feedback, settings, signal, ctrl, st, summary }));
    if (sum) st.summary = sum;
    st.inline = summary && st.used.provider !== "chrome_local";   // kaldet havde resume-instruktionen
    if (liveMatch) rewritten = stripLive(rewritten);   // ordet tæller ikke med i ordgrænsen
    let reason = rejectReason(aiText, rewritten, truncated, attempt === 1 ? settings.maxWordsFirst : settings.maxWordsRetry);
    // Free Models Router kan vælge en sikkerhedsmodel, der svarer "User Safety: safe" – det er ikke en overskrift
    if (!reason && st.used.provider === "openrouter" && st.used.model === "openrouter/free" && ROUTER_SAFETY.test(rewritten)) reason = "sikkerhed";
    if (!reason) return rewritten;
    // Viser også, om der var et uddrag, og artiklens adresse
    const info = context ? `[uddrag: ${context.length} tegn${useUrl ? " + adressens tekst" : ""}]`
      : useUrl ? "[intet uddrag – adressens tekst brugt]" : "[intet uddrag]";
    logHeadline("warn", `Afviste AI-svar (forsøg ${attempt}) ${info} for`, text, "→", rewritten);
    // Sikkerhedssvaret kom fra en anden model end den næste, så der sendes ingen besked om det med
    feedback = reason === "sikkerhed" ? "" : retryFeedback(reason, rewritten);
  }
  return "";
}

// Ét kald gennem puljen: den valgte model, eller den første ledige i brugerens liste. st.used = den model, der blev brugt
async function callPooled({ aiText, context, label, genre, useUrl, feedback, settings, signal, ctrl, st, summary = false }) {
  const both = AbortSignal.any ? AbortSignal.any([signal, ctrl.signal]) : signal;
  const chars = settings.prompt.length + buildUserMsg(aiText, context, feedback, label, useUrl, genre, summary).length;
  const tg = await chooseTarget(settings, chars, both);
  st.used = tg.settings;
  try { return await callAI({ text: aiText, settings: tg.settings, context, signal: both, feedback, label, genre, urlText: useUrl, pre: tg.pre, summary }); }
  catch (e) {
    // Udbyderen er overbelastet eller har sagt stop: modellen hviler et minut, og næste forsøg tager den næste i puljen
    // Ikke Kilo – den har sin egen pause på 15 minutter (gateOnce), og minuttet her ville kun forsinke beskeden
    if (tg.id && isBusyError(e) && !isKiloTier(tierFor(tg.settings.provider, tg.settings.model))) {
      poolCool.set(tg.id, Date.now() + POOL_COOL_MS);
      ulog("info", "Puljen: " + (poolEntries().find(x => x.id === tg.id)?.name || tg.id) + " hviler et minut efter fejl");
    }
    throw e;
  }
}

// Svaret til fanen, når unbAIt DK er slukket eller opgaven afbrudt (fanen tæller det ikke som en fejl)
const offReply = () => ({ error: "UnbaitDK er slukket", code: "off" });
// Udbyderens afvisning som besked til fanen: overbelastet hos OpenRouters udbyder eller brugt kvote. Ellers null
function busyReply(err, provider) {
  // OpenRouters udbyder (fx Google bag Gemma) afviser, fordi den er overbelastet – ikke en kvote hos brugeren
  if (provider === "openrouter" && err?.status === 429 && /upstream|Provider returned error/i.test(err.body || ""))
    return { error: "Modellen er overbelastet hos udbyderen – prøv en anden model eller senere", code: "busy" };
  if (err?.quota) return { error: "Kvote overskredet – vent et minut og prøv igen", code: "quota" };
  return null;
}
// En fejl under omskrivningen -> svaret til fanen (originalen bliver stående)
function rewriteError(err, used, text, logHeadline, skipRemembered) {
  const msg = err.message || String(err);
  if (isOff(err)) return offReply();
  // Gemini blokerede overskriften: ikke en fejl – originalen bliver stående som ved et afvist svar,
  // og blokeringen huskes i 1 dag, så overskriften ikke sendes igen ved hver indlæsning
  if (err.blocked) {
    logHeadline("warn", `Gemini blokerede (${err.blocked}):`, text);
    return skipRemembered();
  }
  // Free Models Router: to tomme svar, fordi tænkningen brugte pladsen – ikke en fejl; originalen
  // bliver stående og huskes ikke, så overskriften prøves igen ved næste indlæsning (routeren vælger frit)
  if (err.thoughtOut) {
    logHeadline("warn", `${err.thoughtWho || "OpenRouter"} gav tomt svar to gange (sidst ${err.thoughtOut}${err.finishReason ? ", finish_reason: " + err.finishReason : ""}):`, text);
    return { skip: true };
  }
  ulogM("error", logModel(used), "AI error:", err);
  return busyReply(err, used.provider) || { error: msg, code: err.code || "error" };
}

function cancelJob(jobId) {
  const flight = jobToFlight.get(jobId);
  if (!flight) { if (jobId != null) earlyCancels.set(jobId, Date.now()); return; }   // Endnu ikke registreret
  flight.waiters.delete(jobId);
  jobToFlight.delete(jobId);
  if (flight.waiters.size === 0) flight.ctrl.abort(); // ingen venter længere på svaret
}

// »Behold originalen« (højreklik på AI-ikonet): artikler, der ikke skal omskrives. Egen liste i storage.local
// (keptArticles: { id: tidspunkt }), så den ikke forsvinder med »Slet gemte omskrivninger« eller et skift af model.
const keptId = (article, text) => normalizeUrl(article) || "t:" + String(text || "").toLowerCase();
async function isKept(article, text) { return !!(await cachedKey("keptArticles").get())[keptId(article, text)]; }
const keptQueue = serialQueue();
function setKept({ article, text, keep }) {
  return keptQueue(async () => {
    const keptArticles = await cachedKey("keptArticles").get();
    const id = keptId(article, text);
    if (keep) keptArticles[id] = Date.now(); else delete keptArticles[id];
    await cachedKey("keptArticles").set(keptArticles);
    return { kept: !!keep };
  });
}

// Hurtigt cacheopslag uden uddrag. Er posten ældre end 2 timer, markeres den
// "stale", så fanen henter artiklen og tjekker, om den er ændret.
async function lookupCached({ text, article }) {
  if (!(await isEnabled())) return { off: true };
  if (await isKept(article, text)) return { kept: true };
  const settings = await getSettings();
  const key = await cacheKeyFor(article, text, await settingsSignature(settings));
  const e = await readUsableCache(key, text, settings);
  if (!e) return { miss: true };
  const stale = Date.now() - (e.t || 0) > REVALIDATE_AFTER;
  return e.v === SKIP ? { skip: true, stale } : { rewritten: e.v, stale, ...(e.s ? { summary: e.s } : {}) };
}

// Resume i eget kald (»AI-resume, når du beder om det«, og når et resume fra samme kald mangler). context = artiklens
// tekst (højst SUMMARY_SOURCE_MAX tegn). Huskes i 30 dage som omskrivningerne (»c6_s…«, ryddes med dem); efter 2 timer
// laves et nyt, hvis teksten er ændret. Samtidige forespørgsler på samme artikel deler ét kald
const summaryFlights = new Map();
async function summarizeArticle({ article, text = "", context = "", genre = "" }) {
  const settings = await getSettings();
  if (!settings.enabled) return offReply();
  if (!settings.apiKey && NEEDS_KEY(settings.provider)) return { error: "Ingen API-nøgle sat", code: "nokey" };
  const src = String(context || "").slice(0, SUMMARY_SOURCE_MAX);
  if (!src) return { none: true };
  const key = "c6_s" + await sha((normalizeUrl(article) || "t:" + text) + "\n" + settings.provider + "|" + settings.model);
  const hash = await sha(src);
  const cached = await readCache(key);
  if (cached && typeof cached.v === "string" && (Date.now() - cached.t <= REVALIDATE_AFTER || cached.x === hash)) return { summary: cached.v, cached: true };
  if (summaryFlights.has(key)) return summaryFlights.get(key);
  const user = "Overskrift: " + text + (genre ? "\n" + genre : "") + "\n\nArtiklens tekst:\n" + src;
  const p = enqueue(async (signal) => {
    if (settings.provider === "chrome_local") {
      const out = String(await localPrompt(SUMMARY_PROMPT, user, signal) || "").trim();
      recordUsage("chrome_local", { input: 0, output: 0, ms: lastLocalMs, kind: "summary" });
      return { text: out, truncated: false };
    }
    const tg = await chooseTarget(settings, SUMMARY_PROMPT.length + user.length, signal);
    return callAI({ settings: tg.settings, signal, pre: tg.pre, raw: { system: SUMMARY_PROMPT, user, maxTokens: SUMMARY_TOKENS, kind: "summary" } });
  }).then(async ({ text: out, truncated }) => {
    let s = cleanSummary(out);
    if (truncated) s = s.replace(/[^.!?…]*$/, "").trim();   // afskåret: kun hele sætninger
    if (!s) return { error: "Tomt resume fra AI" };
    await writeCache(key, s, hash);
    return { summary: s };
  }).catch((e) => {
    if (isOff(e)) return offReply();
    logArticle("error", settings, article, "Resume fejlede:", e);
    return busyReply(e, settings.provider) || { error: e.message || String(e), code: e.code || "error" };
  }).finally(() => summaryFlights.delete(key));
  summaryFlights.set(key, p);
  return p;
}

// Hent artiklens HTML: kun fra de indbyggede sider (EB, B.T., TV 2 – builtin i sites.js), de medier, B.T. linker til,
// og JFM-medierne, der linker til hinanden (fx fyens.dk -> avisendanmark.dk). Alle har adgang i manifestet.
const ARTICLE_EXTRA_HOSTS = /(^|\.)(euroinvestor\.dk|woman\.dk|berlingske\.dk|weekendavisen\.dk)$/;
async function fetchArticle(url) {
  try {
    const u = new URL(url), site = siteForHost(u.hostname);
    // Kun https: en side hentet over http kan være ændret undervejs, og teksten ender i beskeden til AI'en
    if (u.protocol !== "https:") return { html: "" };
    if (!site?.builtin && site?.id !== "jfm" && !ARTICLE_EXTRA_HOSTS.test(u.hostname)) return { html: "" };
    const { res, raw } = await fetchWithTimeout(u.href, { credentials: "include" }, ARTICLE_TIMEOUT_MS);
    // Adressen efter en evt. omdirigering, så indholdsscriptet kan godkende den rigtige artikel
    return { html: res.ok ? trimHtml(raw).slice(0, ARTICLE_MAX_CHARS) : "", finalUrl: res.redirected ? res.url : "" };
  } catch {
    return { html: "" };
  }
}

// Kommer beskeden fra en fane på en side, brugeren har valgt under Sider? Indholdsscriptet kører kun dér, så andet
// er en side, der ikke skal kunne bruge brugerens API-nøgle eller hente artikler med brugerens cookies
async function fromChosenSite(sender) {
  if (!sender.tab || !sender.url) return false;
  let host;
  try { host = new URL(sender.url).hostname; } catch { return false; }
  const site = siteForHost(host);
  return !!site && (await getSites()).includes(site.id);
}
const DENIED = { error: "Ikke tilladt fra denne side", code: "denied" };

// Alle beskeder fra faner og udvidelsens egne sider (navngivet, så testene kan kalde den med en bestemt afsender)
function handleMessage(msg, sender, sendResponse) {
  if (!msg || typeof msg.action !== "string") return false;   // En besked uden handling ignoreres
  // En fejl sendes med sin kode (og status, kvote og Ollamas kind), så modtageren ikke skal læse teksten
  const errReply = (e) => ({ error: e?.message || String(e), ...Object.fromEntries(["code", "status", "quota", "kind"].filter(k => e?.[k]).map(k => [k, e[k]])) });
  const reply = (p) => { p.then(sendResponse, e => sendResponse(errReply(e))); return true; };
  // Indholdsscripts må kun bruge disse handlinger; resten kun fra extensionens egne sider
  const fromExtensionPage = sender.url && sender.url.startsWith(chrome.runtime.getURL(""));
  // Handlinger, der kalder AI'en, henter artikler eller gemmer noget: kun fra en valgt side (eller udvidelsens egne sider)
  const chosen = (fn) => reply((fromExtensionPage ? Promise.resolve(true) : fromChosenSite(sender)).then(ok => ok ? fn() : DENIED));
  switch (msg.action) {
    case "cached": return chosen(() => lookupCached(msg));
    case "fetchArticle": return chosen(() => fetchArticle(msg.url));
    case "rewrite": return chosen(() => rewriteHeadline(msg));
    case "summarize": return chosen(() => summarizeArticle(msg));
    case "cancelJob": cancelJob(msg.jobId); return false;
    case "keepOriginal": return chosen(() => setKept(msg));
    case "tabIcon": setTabPaused(sender.tab?.id, !!msg.paused); return false;   // Pauset medie
    case "getEnabled": return reply(Promise.all([getSettings(), getSites(), getPaused()]).then(([s, sites, paused]) =>
      ({ enabled: s.enabled !== false, model: (s.provider === "ollama" ? "Ollama · " : "") + modelNameFor(s) + (poolCandidates(s).length > 1 ? " + flere" : ""), sites, paused })));   // »+ flere«, når puljen kan bruges
  }
  if (!fromExtensionPage) return false;
  switch (msg.action) {
    case "localAvailability": return reply(localAvailability());
    case "modelInfo":
      // Alle tællere (også én pr. Groq-model) med deres lagernøgle (tierKeys)
      return reply(Promise.all(Object.keys(FREE_TIERS).map(t => getFreeLimits(t))).then((all) =>
        ({ tierLimits: Object.fromEntries(Object.keys(FREE_TIERS).map((t, i) => [t, all[i]])), modelGroups: modelGroups(), poolEntries: poolEntries(),
           tierKeys: Object.fromEntries(Object.entries(FREE_TIERS).map(([k, t]) => [k, t.limitsKey])),
           tierDefaults: Object.fromEntries(Object.entries(FREE_TIERS).map(([k, t]) => [k, t.defaults])) })));
    case "ollamaModels": return reply(ollamaModels());
    case "freeUsage": return reply(getFreeUsage(tierDef(msg.tier) ? msg.tier : "gemini_free"));
    case "clearCache": return reply(clearCache());
    case "tokenStats": return reply(getTokenStats(msg.provider));
    case "resetTokenStats": return reply(resetTokenStats(msg.provider));
    case "suggestPrompt": return reply(suggestPrompt(msg));
    case "updateInfo": return reply(checkUpdate(!!msg.force).then(i => ({ ...i, current: chrome.runtime.getManifest().version_name })));
    case "testAI":
      return reply(callAI({ text: "Chok: Mand finder guld i haven", settings: msg.settings || {},
        context: "En 54-årig mand fra Vejle fandt i weekenden en guldmønt fra 1600-tallet, da han gravede i sin have. Mønten er afleveret til Nationalmuseet." })
        .then(r => ({ rewritten: r.text })));
  }
  return false;
}
chrome.runtime.onMessage.addListener(handleMessage);

// =====================================================================
// Ikon og tænd/sluk – tilstanden ligger i storage.sync, som alle faner lytter på
// =====================================================================
function iconPaths(on) {
  const n = on ? "on" : "off";
  return { 16: `icons/${n}-16.png`, 32: `icons/${n}-32.png`, 48: `icons/${n}-48.png`, 128: `icons/${n}-128.png` };
}
async function updateIcon(on) {
  if (on === undefined) on = await isEnabled();
  await chrome.action.setIcon({ path: iconPaths(on) });
  await chrome.action.setTitle({ title: on ? "unbAIt DK er TÆNDT – klik for at slukke" : "unbAIt DK er SLUKKET – klik for at tænde" });
}

chrome.action.onClicked.addListener(async () => {
  await chrome.storage.sync.set({ enabled: !(await isEnabled()) });
  // Ikon, annullering og alle faner opdateres via storage.onChanged
});


// =====================================================================
// Sider: hvilke sider unbAIt DK er aktiv på. Valget ligger i storage.sync som "sites".
// Ekstra Bladet, B.T. og TV 2 har indholdsscriptet fra manifestet; det tjekker selv valget.
// De andre sider får først indholdsscriptet, når brugeren har sat flueben, OG Chrome har givet
// lov (optional_host_permissions). Fjernes fluebenet eller tilladelsen, afregistreres scriptet.
// =====================================================================
async function getSites() {
  return [...(await getSettings()).sites];
}
// Indholdsscriptets filer i rækkefølge – de samme som under content_scripts i manifest.json
const CONTENT_JS = ["shared.js", "sites.js", "content.js"];
const siteQueue = serialQueue();
function syncSiteScripts() {
  return siteQueue(async () => {
    const sites = await getSites();
    const have = new Map((await chrome.scripting.getRegisteredContentScripts()).map(r => [r.id, r]));
    for (const s of UNBAIT_SITES.filter(s => !s.builtin)) {
      const id = "unbait-" + s.id;
      const want = sites.includes(s.id) && await chrome.permissions.contains({ origins: s.matches });
      if (want && !have.has(id)) {
        await chrome.scripting.registerContentScripts([{ id, matches: s.matches, js: CONTENT_JS, runAt: "document_idle" }]);
      } else if (want && (have.get(id).js || []).join() !== CONTENT_JS.join()) {
        // En registrering fra en ældre version (uden shared.js) rettes, så indholdsscriptet får alle filer
        await chrome.scripting.updateContentScripts([{ id, js: CONTENT_JS }]);
      } else if (!want && have.has(id)) {
        await chrome.scripting.unregisterContentScripts({ ids: [id] });
      }
    }
    await syncReelAdScripts(sites, have);
  });
}
// »Spring reklamer over i reels« (skipReelAds, kun Berlingske og B.T.): reel-ads.js køres i sidens egen verden
// fra document_start på hele domænet (siderne skifter til /video/reels/ uden genindlæsning). Kun når indstillingen og
// unbAIt DK er slået til, og siden er valgt under Sider. Ændringen gælder fra næste indlæsning af siden
const REEL_AD_SITES = ["bt", "berlingske"];
async function syncReelAdScripts(sites, have) {
  const { skipReelAds, enabled } = await chrome.storage.sync.get(["skipReelAds", "enabled"]);
  for (const site of UNBAIT_SITES.filter(s => REEL_AD_SITES.includes(s.id))) {
    const id = "unbait-reelads-" + site.id;
    const want = skipReelAds === true && enabled !== false && sites.includes(site.id) && await chrome.permissions.contains({ origins: site.matches });
    if (want && !have.has(id)) {
      await chrome.scripting.registerContentScripts([{ id, matches: site.matches, js: ["reel-ads.js"], runAt: "document_start", world: "MAIN", allFrames: false }]);
    } else if (!want && have.has(id)) {
      await chrome.scripting.unregisterContentScripts({ ids: [id] });
    }
  }
}
chrome.permissions.onAdded.addListener(() => syncSiteScripts());
chrome.permissions.onRemoved.addListener(() => syncSiteScripts());

// =====================================================================
// Pause pr. medie i Chromes højrekliksmenu. Ét punkt pr. medie, kun på
// det medies adresser; hver JFM-avis for sig (»Pause på fyens.dk«). Pausen gælder alle faner med mediet,
// indtil browseren lukkes (storage.session: pausedSites). Punkterne vises kun på medier, der er slået til,
// og ikke når unbAIt DK er slukket. Fanen viser det slukkede ikon, mens mediet holder pause.
// =====================================================================
const PAUSE_PREFIX = "unbait-pause|";
// Kun på selve siden – ikke »all«, som også omfatter ikonet i værktøjslinjen (»action«), hvor documentUrlPatterns
// ikke gælder, så alle medier ville stå i ikonets menu
const PAUSE_CONTEXTS = ["page", "frame", "selection", "link", "editable", "image", "video", "audio"];
function pauseTargets(sites) {
  const out = [];
  for (const s of UNBAIT_SITES) {
    if (!sites.includes(s.id)) continue;
    if (s.id === "jfm") for (const d of siteDomains(s)) out.push({ key: "jfm:" + d, name: d, patterns: ["*://*." + d + "/*"] });
    else out.push({ key: s.id, name: s.name, patterns: s.matches });
  }
  return out;
}
async function getPaused() {
  try { const { pausedSites = [] } = await chrome.storage.session.get("pausedSites"); return pausedSites; } catch { return []; }
}
const menuQueue = serialQueue();
function syncPauseMenus() {
  if (!chrome.contextMenus) return Promise.resolve();
  return menuQueue(async () => {
    await chrome.contextMenus.removeAll();
    if (!(await isEnabled())) return;
    const [sites, paused] = await Promise.all([getSites(), getPaused()]);
    for (const t of pauseTargets(sites)) {
      await new Promise(res => chrome.contextMenus.create({ id: PAUSE_PREFIX + t.key, contexts: PAUSE_CONTEXTS, documentUrlPatterns: t.patterns,
        title: `unbAIt DK – ${paused.includes(t.key) ? "Genoptag" : "Pause"} på ${t.name}` }, () => { void chrome.runtime.lastError; res(); }));
    }
  });
}
async function togglePause(key) {
  const paused = await getPaused();
  const next = paused.includes(key) ? paused.filter(k => k !== key) : [...paused, key];
  await chrome.storage.session.set({ pausedSites: next });
  await syncPauseMenus();
  // Alle faner får besked; indholdsscriptet på mediet sætter originalerne tilbage eller går i gang igen
  await tellAllTabs({ action: "pauseChanged", paused: next });
  return next;
}
// Fanens ikon: slukket, mens mediet holder pause; ellers som den fælles tilstand (indholdsscriptet melder selv)
async function setTabPaused(tabId, paused) {
  if (tabId == null) return;
  const on = paused ? false : await isEnabled();
  chrome.action.setIcon({ tabId, path: iconPaths(on) }).catch(() => {});   // fanen kan være lukket
}
if (chrome.contextMenus) chrome.contextMenus.onClicked.addListener((info) => {
  const id = String(info.menuItemId || "");
  if (id.startsWith(PAUSE_PREFIX)) togglePause(id.slice(PAUSE_PREFIX.length));
});
// En besked til indholdsscriptet i alle faner (faner uden indholdsscript svarer ikke – det er ingen fejl)
async function tellAllTabs(msg) {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  tabs.forEach(t => chrome.tabs.sendMessage(t.id, msg).catch(() => {}));   // faner uden indholdsscript svarer ikke
}

// Alle ændringer i lageret, baggrunden reagerer på, samlet ét sted
chrome.storage.onChanged.addListener((changes, area) => {
  // Først: indstillingerne og felterne i hukommelsen læses forfra, når de er ændret (også før lytterne herunder læser dem)
  if (area === "sync" || (area === "local" && changes.apiKeys)) settingsP = null;
  if (area === "local") for (const [k, c] of Object.entries(changes)) cachedKeys.get(k)?.changed(c.newValue);
  if (area === "sync") {
    // Tænd/sluk: ikon og annullering (fanerne lytter selv på storage.sync)
    if (changes.enabled) { const on = changes.enabled.newValue !== false; updateIcon(on); if (!on) cancelAll(); }
    if (changes.sites || changes.skipReelAds || changes.enabled) syncSiteScripts();
    if (changes.enabled || changes.sites) syncPauseMenus();
  }
  // Nøglerne ligger i storage.local, som indholdsscriptet ikke kan se. Ændres de, får fanerne besked,
  // så »+ flere« i statusboksen følger med (en model i puljen uden nøgle tæller ikke)
  if (area === "local" && changes.apiKeys) tellAllTabs({ action: "modelChanged" });
});

// =====================================================================
// »Få forslag til prompten« (indstillingssiden). Den valgte model får prompten, ordgrænserne og en kort
// beskrivelse af opgaven og af det, koden selv håndhæver, så den ikke foreslår noget, koden afviser, eller bruger
// plads på regler, der allerede håndhæves. Den skal bevare brugerens krav og kun ændre noget med en konkret fordel.
// =====================================================================
const SUGGEST_SYSTEM = `Du er ekspert i at skrive prompter til sprogmodeller. Du vurderer en prompt, som Chrome-udvidelsen unbAIt DK bruger, og foreslår forbedringer. Skriv på dansk. Svar KUN med gyldig JSON uden anden tekst, præcis i denne form:
{"vurdering": "hvad fungerer, og hvor er instruktionerne uklare eller modstridende", "forslag": [{"aendring": "konkret ændring", "begrundelse": "kort begrundelse"}], "prompt": "den samlede foreslåede prompt"}`;
function suggestUserMsg(prompt, first, retry) {
  return `OPGAVEN: Udvidelsen omskriver clickbait-overskrifter på danske nyhedssider til neutrale, informative overskrifter med AI. Prompten herunder sendes som systembesked ved hvert kald.

HVER BESKED TIL MODELLEN ser sådan ud: »Overskrift: <original>«, evt. »Mærkat på forsiden: …«, derefter »Uddrag af artiklen: …« eller »(Intet uddrag tilgængeligt)« og evt. »Teksten i artiklens adresse (uden æ, ø og å): …«. Ved meget korte overskrifter står der en note om at bruge uddraget. Ved andet forsøg står der »(Dit forrige svar blev afvist, fordi …)«.

DET HÅNDHÆVER UDVIDELSEN SELV (bør ikke fylde i prompten, medmindre det klart hjælper modellen):
- Kun første linje af svaret bruges.
- Svar med ? eller ! afvises.
- Højst ${first} ord i første forsøg og ${retry} ord i andet forsøg (og ca. 9 tegn pr. ord); længere svar afvises.
- Svar, der er en kommentar om opgaven (fx »Her er en neutral overskrift:«, »Den nye overskrift er …«, »Jeg kan ikke omskrive …«, »ifølge artiklen«), afvises.
- Anførselstegn og et afsluttende punktum fjernes. »Live:« foran originalen fjernes før kaldet og sættes på igen bagefter.
- Et svar, der er identisk med originalen, vises ikke. Et afvist svar prøves én gang mere.

KRAV TIL DIT SVAR:
- Bevar brugerens krav og hensigt. Foreslå kun en ændring, hvis den har en konkret fordel, og begrund den kort.
- Gør ikke prompten længere uden grund – kortere er bedre, når den virker lige så godt.
- Foreslå intet, der strider mod det, udvidelsen håndhæver (fx flere ord end grænsen).
- Er prompten allerede god, så sig det, giv få eller ingen forslag, og returnér den uændret som "prompt".

DEN AKTUELLE PROMPT:
"""
${prompt}
"""`;
}
function parseSuggestion(text) {
  const t = String(text || "").replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  try {
    const j = JSON.parse(t.slice(a, b + 1));
    const forslag = (Array.isArray(j.forslag) ? j.forslag : []).map(f => ({ aendring: String(f?.aendring || f?.ændring || "").trim(), begrundelse: String(f?.begrundelse || "").trim() })).filter(f => f.aendring);
    if (typeof j.prompt !== "string" || !j.prompt.trim()) throw new Error("ingen prompt");
    return { vurdering: String(j.vurdering || "").trim(), forslag, prompt: j.prompt.trim() };
  } catch {
    return { vurdering: String(text || "").trim(), forslag: [], prompt: "", unparsed: true };
  }
}
async function suggestPrompt({ prompt, maxWordsFirst, maxWordsRetry }) {
  const settings = await getSettings();
  if (settings.provider === "chrome_local") return { error: "Chromes indbyggede AI kan ikke bruges til forslag til prompten" };
  if (!settings.apiKey && NEEDS_KEY(settings.provider)) return { error: "Ingen API-nøgle" };
  const first = Number(maxWordsFirst) || settings.maxWordsFirst, retry = Number(maxWordsRetry) || settings.maxWordsRetry;
  const r = await callAI({ settings, raw: { system: SUGGEST_SYSTEM, user: suggestUserMsg(String(prompt || settings.prompt), first, retry), maxTokens: 4000 } });
  return { ...parseSuggestion(r.text), model: modelNameFor(settings), first, retry };
}

// =====================================================================
// Besked om ny version. Versionsfilen ligger i det offentlige
// repo lytken-de/unbait-releases (koden bliver i det private repo). Den hentes højst én gang i døgnet – ved start af
// browseren, ved installation og når indstillingssiden åbnes. Der sendes intet om brugeren; GitHub svarer med
// »access-control-allow-origin: *«, så der skal ingen ekstra rettighed til.
// latest.json: { "version": "2.02", "zip": "https://github.com/lytken-de/unbait-releases/raw/main/releases/…", "notes": "…" }
// =====================================================================
const UPDATE_URL = "https://raw.githubusercontent.com/lytken-de/unbait-releases/main/latest.json";
const UPDATE_EVERY = 24 * 60 * 60 * 1000;
// UPDATE_ZIP (kun links til release-repoet åbnes) står i shared.js – indstillingssiden bruger den også
const UPDATE_TIMEOUT_MS = 10000;
async function checkUpdate(force = false) {
  const { updateInfo } = await chrome.storage.local.get("updateInfo");
  if (!force && updateInfo && Date.now() - (updateInfo.checkedAt || 0) < UPDATE_EVERY) return updateInfo;
  let info;
  try {
    const { res, raw } = await fetchWithTimeout(UPDATE_URL + "?t=" + Date.now(), { cache: "no-store" }, UPDATE_TIMEOUT_MS);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const j = JSON.parse(raw);
    if (!/^\d+(\.\d+)+$/.test(String(j.version || ""))) throw new Error("ugyldig version");
    info = { latest: String(j.version), zip: UPDATE_ZIP.test(String(j.zip || "")) ? String(j.zip) : "",
      notes: String(j.notes || "").slice(0, 400), checkedAt: Date.now() };
  } catch (e) {
    info = { ...(updateInfo || {}), checkedAt: Date.now(), error: String(e.message || e) };   // tavst: prøv igen i morgen
  }
  await chrome.storage.local.set({ updateInfo: info });
  return info;
}

chrome.runtime.onInstalled.addListener(async () => {
  await cleanCache();
  updateIcon();
  syncSiteScripts();
  syncPauseMenus();
  checkUpdate(true).catch(warnErr("tjek for ny version"));
});
chrome.runtime.onStartup.addListener(() => { updateIcon(); maybeCleanCache().catch(warnErr("cache-oprydning")); syncSiteScripts(); syncPauseMenus(); checkUpdate().catch(warnErr("tjek for ny version")); });
// Ikon, registrering af indholdsscripts og menuer sættes ved installation, ved browserens start og når
// indstillingerne ændres – ikke ved hver opvågning af service workeren (de holder selv mellem opvågninger)
