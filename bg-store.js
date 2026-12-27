"use strict";
// Baggrunden: køer, log, StoredMap og CachedKey (lager i hukommelsen), indstillinger og cachen med omskrivninger.
// Indlæses af background.js (importScripts) eller manifestet (Gecko-udgaven) som den første af bg-filerne.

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

// =====================================================================
// Indstillinger
// - Udbyder, prompt og tænd/sluk ligger i SETTINGS_STORE: storage.sync (følger Chrome-kontoen) i Chrome-udgaven,
//   storage.local i Gecko-udgaven.
// - API-nøgler ligger KUN i storage.local (synkroniseres ikke). storage.local kan fra Chromes side kun læses af
//   extensionens egne sider og baggrundsscriptet (setAccessLevel nedenfor), ikke af indholdsscriptet.
// =====================================================================
// Chromes standardniveau giver indholdsscripts adgang til storage.local. I Gecko-udgaven ligger indstillingerne dér,
// og indholdsscriptet skal kunne læse dem
if (!GECKO_BUILD) chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(warnErr("adgang til storage.local"));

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

// Indstillingerne holdes i hukommelsen og læses forfra, når indstillingerne eller nøglerne ændres (storage.onChanged).
// Hver opgave får sin egen kopi
let settingsP = null;
async function getSettings() {
  settingsP ??= readSettings().catch((e) => { settingsP = null; throw e; });
  return { ...(await settingsP) };
}
async function readSettings() {
  const s = await SETTINGS_STORE.get({ provider: "openai", prompt: DEFAULT_PROMPT, enabled: true, sites: null,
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
