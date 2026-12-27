"use strict";
// Baggrunden: omskrivning af én overskrift – kvalitetstjek, puljen, køen, cachen pr. opgave og resume i eget kald.

// Er AI'ens svar det samme som originalen? Store og små bogstaver, mellemrum, anførselstegn og
// afsluttende tegn (. ! ? …) tæller ikke. Så er det ikke en omskrivning.
// headlineKey står i shared.js
const sameHeadline = (a, b) => !!headlineKey(a) && headlineKey(a) === headlineKey(b);

// Markdown-fremhævning fjernes også: nogle modeller sætter **fed** eller *kursiv* om svaret eller enkelte ord
function stripMarkdown(t) {
  return t.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, "$1$2")
    .replace(/^\*+\s*|\s*\*+$/g, "");
}
// Anførselstegn om hele svaret fjernes kun som par: »A« og »B« er to citater og bliver stående.
// Et enkelt løst tegn yderst fjernes også – men ikke en apostrof (»hos Mads'«)
const QUOTE_PAIRS = { "»": "«", "«": "»", '"': '"', "“": "”", "”": "”", "„": "“”", "'": "'", "‘": "’" };
const QUOTE_MARKS = /["“”„»«]/g;
function stripQuotes(t) {
  for (;;) {
    t = t.trim();
    const first = t[0], last = t.at(-1), inner = t.slice(1, -1);
    if (t.length > 1 && QUOTE_PAIRS[first]?.includes(last) && !inner.includes(first) && !inner.includes(last)) { t = inner; continue; }
    if (t.match(QUOTE_MARKS)?.length !== 1) return t;
    const bare = t.replace(/^["“”„»«]|["“”„»«]$/, "");
    if (bare === t) return t;
    t = bare;
  }
}
// Ét afsluttende punktum fjernes (ikke »…« eller »...«)
const stripDot = (t) => t.trim().replace(/(?<![.…])\.$/, "");
// Punktummet kan stå både uden for og inden for anførselstegnene, så det fjernes før og efter dem
function cleanHeadline(t) {
  return stripDot(stripQuotes(stripDot(stripMarkdown(stripQuotes(stripDot(String(t))))))).trim();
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

// Grundene til at afvise et svar (værdierne står også i loggen og testene)
const REJECT = { CUT: "afskaaret", EMPTY: "tomt", LINES: "linjer", MARKS: "tegn", LONG: "lang", COMMENT: "kommentar", SAFETY: "sikkerhed" };
// Hvorfor et svar afvises: "" = godkendt, ellers en grund fra REJECT (bruges i beskeden til andet forsøg)
function rejectReason(original, out, truncated, maxWords = MAX_WORDS_FIRST) {
  if (truncated) return REJECT.CUT;
  if (!out) return REJECT.EMPTY;
  if (/[\r\n]/.test(out)) return REJECT.LINES;
  if (/[?!]/.test(out)) return REJECT.MARKS;
  if (wordCount(out) > maxWords) return REJECT.LONG;
  if (out.length > Math.max(maxWords * CHARS_PER_WORD, original.length * MAX_LEN_FACTOR)) return REJECT.LONG;
  if (isAIComment(out, original)) return REJECT.COMMENT;
  return "";
}
// En gemt omskrivning, der er længere end de nuværende ordgrænser (fx efter brugeren har sænket
// dem), bruges ikke – overskriften omskrives igen. Grænsen for andet forsøg gælder, for det er den højeste.
// »Live:« foran tæller ikke med (som ved selve omskrivningen)
function cachedTooLong(original, cachedText, settings) {
  if (!cachedText || cachedText === SKIP) return false;
  const orig = stripLive(original), out = stripLive(cachedText);
  return rejectReason(orig, out, false, settings.maxWordsRetry || MAX_WORDS_RETRY) === REJECT.LONG;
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
    [REJECT.LINES]: "det fyldte flere linjer. Svar kun med én linje: selve overskriften",
    [REJECT.MARKS]: "det indeholdt spørgsmålstegn eller udråbstegn. Skriv et udsagn uden dem",
    [REJECT.LONG]: `det var for langt (${words} ord). Skriv en kortere overskrift`,
    [REJECT.COMMENT]: "det indeholdt en kommentar eller en henvisning til overskriften, artiklen eller uddraget. Svar kun med selve overskriften",
    [REJECT.CUT]: "det blev afskåret. Skriv en kortere overskrift",
    [REJECT.EMPTY]: "det var tomt. Svar kun med selve overskriften"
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
    if (signal?.aborted) throw offError("aborted: slukket");   // en annulleret opgave må ikke bruge af grænsen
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
// LIVE_PREFIX kræver kolon: afgør, om originalen er en liveblog (»Live musik i parken« er ikke). stripLive tager også
// »Live« uden kolon: fjerner ordet fra AI'ens svar og fra teksterne i ordgrænsen (bevidst valg: to forskellige regler)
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
  // Opgavens resultat ud over overskriften: used = den model (valgt eller fra puljen), der svarede sidst; summary = resumeet;
  // inline = kaldet havde resume-instruktionen
  const outcome = { used: settings };
  // Loglinje om overskriften med udbyder/model og artiklens adresse på næste linje
  const logHeadline = (level, ...msg) => logArticle(level, outcome.used, article, ...msg);
  // Afvisningen huskes i 1 dag – men ikke ved »Prøv igen« (force), som beholder den gamle omskrivning
  const skipRemembered = async () => { if (!force) await writeCache(key, SKIP, excerptHash); return { skip: true }; };
  try {
    const rewritten = await rewriteAttempts({ ...job, aiText, liveMatch, outcome, logHeadline });
    // Uden uddrag kan afvisningen skyldes, at artiklen ikke blev hentet i tide.
    // Så huskes afvisningen ikke, og overskriften prøves igen ved næste indlæsning.
    if (!rewritten) return context ? skipRemembered() : { skip: true };
    // Et svar, der er identisk med originalen, vises ikke (intet AI-ikon) og huskes i 1 dag
    if (sameHeadline(aiText, rewritten)) {
      logHeadline("warn", `Uændret svar ${context ? `[uddrag: ${context.length} tegn]` : "[intet uddrag]"} for`, text);
      return skipRemembered();
    }
    const out = liveMatch ? "Live: " + stripLive(rewritten) : rewritten;
    await writeCache(key, out, excerptHash, outcome.summary); // gemmes under opgavens egen nøgle
    recordApproved(statsKey(outcome.used.provider, outcome.used.model), !!outcome.inline);
    return { rewritten: out, ...(outcome.summary ? { summary: outcome.summary } : {}) };
  } catch (err) {
    return rewriteError(err, outcome.used, text, logHeadline, skipRemembered);
  }
}

// Op til to AI-kald: et afvist svar prøves én gang mere med det samme – AI'en svarer ikke ens hver gang – og andet
// forsøg får at vide, hvorfor det første blev afvist. Giver den godkendte overskrift (uden »Live:«) eller "".
async function rewriteAttempts({ text, aiText, context, label, genre, urlText, settings, ctrl, liveMatch, outcome, logHeadline }) {
  // Adressens tekst sendes med, når der intet uddrag er, eller uddraget er kort
  const useUrl = urlText && (!context || context.length < SHORT_EXCERPT) ? urlText : "";
  // Resume i samme kald: kun i første forsøg og kun med et rigtigt uddrag (outcome.summary)
  const wantSummary = settings.summaryMode === "inline" && !!context && !context.startsWith("Artiklens titel:");
  let feedback = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const summary = wantSummary && attempt === 1;
    let { text: rewritten, truncated, summary: sum } = await enqueue((signal) => callPooled({ aiText, context, label, genre, useUrl, feedback, settings, signal, ctrl, outcome, summary }));
    if (sum) outcome.summary = sum;
    outcome.inline = summary && outcome.used.provider !== "chrome_local";   // kaldet havde resume-instruktionen
    if (liveMatch) rewritten = stripLive(rewritten);   // ordet tæller ikke med i ordgrænsen
    let reason = rejectReason(aiText, rewritten, truncated, attempt === 1 ? settings.maxWordsFirst : settings.maxWordsRetry);
    // Free Models Router kan vælge en sikkerhedsmodel, der svarer "User Safety: safe" – det er ikke en overskrift
    if (!reason && outcome.used.provider === "openrouter" && outcome.used.model === "openrouter/free" && ROUTER_SAFETY.test(rewritten)) reason = REJECT.SAFETY;
    if (!reason) return rewritten;
    // Viser også, om der var et uddrag, og artiklens adresse
    const info = context ? `[uddrag: ${context.length} tegn${useUrl ? " + adressens tekst" : ""}]`
      : useUrl ? "[intet uddrag – adressens tekst brugt]" : "[intet uddrag]";
    logHeadline("warn", `Afviste AI-svar (forsøg ${attempt}) ${info} for`, text, "→", rewritten);
    // Sikkerhedssvaret kom fra en anden model end den næste, så der sendes ingen besked om det med
    feedback = reason === REJECT.SAFETY ? "" : retryFeedback(reason, rewritten);
  }
  return "";
}

// Ét kald gennem puljen: den valgte model, eller den første ledige i brugerens liste. outcome.used = den model, der blev brugt
async function callPooled({ aiText, context, label, genre, useUrl, feedback, settings, signal, ctrl, outcome, summary = false }) {
  const both = AbortSignal.any ? AbortSignal.any([signal, ctrl.signal]) : signal;
  const chars = settings.prompt.length + buildUserMsg({ text: aiText, context, feedback, label, urlText: useUrl, genre, summary }).length;
  const target = await chooseTarget(settings, chars, both);
  outcome.used = target.settings;
  try { return await callAI({ text: aiText, settings: target.settings, context, signal: both, feedback, label, genre, urlText: useUrl, pre: target.pre, summary }); }
  catch (e) {
    // Udbyderen er overbelastet eller har sagt stop: modellen hviler et minut, og næste forsøg tager den næste i puljen
    // Ikke Kilo – den har sin egen pause på 15 minutter (gateOnce), og minuttet her ville kun forsinke beskeden
    if (target.id && isBusyError(e) && !isKiloTier(tierFor(target.settings.provider, target.settings.model))) {
      poolCool.set(target.id, Date.now() + POOL_COOL_MS);
      ulog("info", "Puljen: " + (poolEntries().find(x => x.id === target.id)?.name || target.id) + " hviler et minut efter fejl");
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
      const { text, ms } = await localPrompt(SUMMARY_PROMPT, user, signal);
      const out = String(text || "").trim();
      recordUsage("chrome_local", { input: 0, output: 0, ms, kind: "summary" });
      return { text: out, truncated: false };
    }
    const target = await chooseTarget(settings, SUMMARY_PROMPT.length + user.length, signal);
    return callAI({ settings: target.settings, signal, pre: target.pre, raw: { system: SUMMARY_PROMPT, user, maxTokens: SUMMARY_TOKENS, kind: "summary" } });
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
