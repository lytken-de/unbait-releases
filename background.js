"use strict";
// Baggrundsscriptet (service worker i Chrome, baggrundsside i Gecko-udgaven). Fælles værdier og listen over siderne (shared.js, sites.js), derefter baggrundens
// dele i den rækkefølge, de bygger på hinanden, når de indlæses. Her: hentning af artikler, beskeder fra fanerne og
// indstillingssiden, ikon og tænd/sluk, sider, pause-menuer, lytteren på lageret, forslag til prompten og ny version.
// I Gecko-udgaven indlæser manifestet (background.scripts) de samme filer i samme rækkefølge, og importScripts bruges ikke
if (typeof importScripts === "function") importScripts("shared.js", "sites.js", "bg-store.js", "bg-models.js", "bg-limits.js", "bg-stats.js", "bg-ai.js", "bg-rewrite.js");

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

// Til fanen (statusboksen): tænd/sluk, modellens navn (»+ flere«, når puljen kan bruges), valgte sider og pauser
async function enabledInfo() {
  const [s, sites, paused] = await Promise.all([getSettings(), getSites(), getPaused()]);
  const model = (s.provider === "ollama" ? "Ollama · " : "") + modelNameFor(s) + (poolCandidates(s).length > 1 ? " + flere" : "");
  return { enabled: s.enabled !== false, model, sites, paused };
}
// Til indstillingssiden: alle tællere (også én pr. Groq-model) med grænser, lagernøgle og standardværdier, modellisten
// og puljens modeller
async function modelInfo() {
  const tiers = Object.entries(FREE_TIERS);
  const limits = await Promise.all(tiers.map(([t]) => getFreeLimits(t)));
  return {
    tierLimits: Object.fromEntries(tiers.map(([t], i) => [t, limits[i]])),
    modelGroups: modelGroups(), poolEntries: poolEntries(),
    tierKeys: Object.fromEntries(tiers.map(([t, T]) => [t, T.limitsKey])),
    tierDefaults: Object.fromEntries(tiers.map(([t, T]) => [t, T.defaults]))
  };
}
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
    case "getEnabled": return reply(enabledInfo());
  }
  if (!fromExtensionPage) return false;
  switch (msg.action) {
    case "localAvailability": return reply(localAvailability());
    case "modelInfo": return reply(modelInfo());
    case "ollamaModels": return reply(ollamaModels());
    case "freeUsage": return reply(getFreeUsage(tierDef(msg.tier) ? msg.tier : "gemini_free"));
    case "clearCache": return reply(clearCache());
    case "tokenStats": return reply(getTokenStats(msg.provider));
    case "resetTokenStats": return reply(resetTokenStats(msg.provider));
    case "suggestPrompt": return reply(suggestPrompt(msg));
    case "updateInfo": return reply(checkUpdate(!!msg.force).then(i => ({ ...i, current: VERSION_NAME })));
    case "testAI":
      return reply(callAI({ text: "Chok: Mand finder guld i haven", settings: msg.settings || {},
        context: "En 54-årig mand fra Vejle fandt i weekenden en guldmønt fra 1600-tallet, da han gravede i sin have. Mønten er afleveret til Nationalmuseet." })
        .then(r => ({ rewritten: r.text })));
  }
  return false;
}
chrome.runtime.onMessage.addListener(handleMessage);

// =====================================================================
// Ikon og tænd/sluk – tilstanden ligger i indstillingerne (SETTINGS_STORE), som alle faner lytter på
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
  await SETTINGS_STORE.set({ enabled: !(await isEnabled()) });
  // Ikon, annullering og alle faner opdateres via storage.onChanged
});


// =====================================================================
// Sider: hvilke sider unbAIt DK er aktiv på. Valget ligger i indstillingerne som "sites".
// Ekstra Bladet, B.T. og TV 2 har indholdsscriptet fra manifestet; det tjekker selv valget.
// De andre sider får først indholdsscriptet, når brugeren har sat flueben, OG browseren har givet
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
    const have = new Map(((await chrome.scripting.getRegisteredContentScripts()) ?? []).map(r => [r.id, r]));   // intet svar = ingen registreringer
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
  const { skipReelAds, enabled } = await SETTINGS_STORE.get(["skipReelAds", "enabled"]);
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
// Pause pr. medie i browserens højrekliksmenu (kun hvor browseren har contextMenus). Ét punkt pr. medie, kun på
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
  const settings = isSettingsChange(changes, area);
  if (settings || (area === "local" && changes.apiKeys)) settingsP = null;
  if (area === "local") for (const [k, c] of Object.entries(changes)) cachedKeys.get(k)?.changed(c.newValue);
  if (settings) {
    // Tænd/sluk: ikon og annullering (fanerne lytter selv på indstillingerne)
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
const SUGGEST_SYSTEM = `Du er ekspert i at skrive prompter til sprogmodeller. Du vurderer en prompt, som ${GECKO_BUILD ? "browserudvidelsen" : "Chrome-udvidelsen"} unbAIt DK bruger, og foreslår forbedringer. Skriv på dansk. Svar KUN med gyldig JSON uden anden tekst, præcis i denne form:
{"vurdering": "hvad fungerer, og hvor er instruktionerne uklare eller modstridende", "forslag": [{"aendring": "konkret ændring", "begrundelse": "kort begrundelse"}], "prompt": "den samlede foreslåede prompt"}`;
function suggestUserMsg(prompt, first, retry) {
  return `OPGAVEN: Udvidelsen omskriver clickbait-overskrifter på danske nyhedssider til neutrale, informative overskrifter med AI. Prompten herunder sendes som systembesked ved hvert kald.

HVER BESKED TIL MODELLEN ser sådan ud: »Overskrift: <original>«, evt. »Mærkat på forsiden: …«, derefter »Uddrag af artiklen: …« eller »(Intet uddrag tilgængeligt)« og evt. »Teksten i artiklens adresse (uden æ, ø og å): …«. Ved meget korte overskrifter står der en note om at bruge uddraget. Ved andet forsøg står der »(Dit forrige svar blev afvist, fordi …)«.

DET HÅNDHÆVER UDVIDELSEN SELV (bør ikke fylde i prompten, medmindre det klart hjælper modellen):
- Kun første linje af svaret bruges.
- Svar med ? eller ! afvises.
- Højst ${first} ord i første forsøg og ${retry} ord i andet forsøg (og ca. 9 tegn pr. ord); længere svar afvises.
- Svar, der er en kommentar om opgaven (fx »Her er en neutral overskrift:«, »Den nye overskrift er …«, »Jeg kan ikke omskrive …«, »ifølge artiklen«), afvises.
- Et par anførselstegn om hele svaret og et afsluttende punktum fjernes; citater i overskriften bliver stående. »Live:« foran originalen fjernes før kaldet og sættes på igen bagefter.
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
// repo lytken-de/unbait-releases (koden bliver i det private repo). Den hentes ved installation,
// når indstillingssiden åbnes, ved »Hent version« og ved start af browseren (her højst én gang i døgnet). Der sendes intet om brugeren; GitHub svarer med
// »access-control-allow-origin: *«, så der skal ingen ekstra rettighed til.
// latest.json: { "version": "2.02", "zip": "https://github.com/lytken-de/unbait-releases/raw/main/releases/…", "xpi": "…", "notes": "…" }
// zip er Chrome-udgavens fil, xpi Gecko-udgavens. Udgavens egen fil gemmes som zip i updateInfo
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
    const file = String((GECKO_BUILD ? j.xpi : j.zip) || "");
    info = { latest: String(j.version), zip: UPDATE_ZIP.test(file) ? file : "",
      notes: String(j.notes || "").slice(0, 400), checkedAt: Date.now() };
  } catch (e) {
    info = { ...(updateInfo || {}), checkedAt: Date.now(), error: String(e.message || e) };   // tavst: prøves igen næste gang
  }
  await chrome.storage.local.set({ updateInfo: info });
  return info;
}

chrome.runtime.onInstalled.addListener(async () => {
  await cleanCache().catch(warnErr("cache-oprydning"));   // en fejl her må ikke stoppe registreringen af siderne
  updateIcon();
  syncSiteScripts();
  syncPauseMenus();
  checkUpdate(true).catch(warnErr("tjek for ny version"));
});
chrome.runtime.onStartup.addListener(() => { updateIcon(); maybeCleanCache().catch(warnErr("cache-oprydning")); syncSiteScripts(); syncPauseMenus(); checkUpdate().catch(warnErr("tjek for ny version")); });
// Ikon, registrering af indholdsscripts og menuer sættes ved installation, ved browserens start og når
// indstillingerne ændres – ikke ved hver opvågning af service workeren (de holder selv mellem opvågninger)
