"use strict";
// Baggrunden: ét AI-kald – Chromes indbyggede AI, udbydernes API-former, tilpasning af kaldet, Ollama og reservation
// af plads i gratis-grænsen.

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

// Giver { text, ms }: svaret og svartiden for selve kaldet (uden ventetid i køen)
function localPrompt(system, user, signal) {
  return localQueue(async () => {
    if (signal?.aborted) throw offError("aborted: slukket");
    const t0 = Date.now();
    const text = typeof LanguageModel === "undefined"
      ? await viaOffscreen({ action: "localPrompt", system, user }).then(r => { if (r.error) throw new Error(r.error); return r.text; })
      : await localPromptDirect(system, user, signal);
    return { text, ms: Date.now() - t0 };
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

// =====================================================================
// Udbydernes API-former. Hver udbyder har sin form i PROVIDERS (format; med url "chat", den OpenAI-kompatible), og formen
// bygger kaldet og læser svaret, så resten af koden ikke skelner mellem udbyderne. P = udbyderens post i PROVIDERS.
//   request(s, model, prompt, userMsg) -> { url, headers, body }      s = indstillingerne (provider, apiKey)
//   outputSpace(body, n)   mindst n tokens til svaret (resume, »Få forslag til prompten«)
//   status(res, raw, P)    svarets egentlige status (en fejl kan stå i et svar med status 200)
//   text(data, P)          svarets tekst
//   usage(data, P)         { input, cached, cacheWrite?, output } – cached = input fra udbyderens cache (billigere)
//   used(data)             tokens til gratis-grænsen (uden tokens fra cache) eller undefined
//   truncated(data)        blev svaret afskåret?
//   blocked(data)          grunden, hvis udbyderens filter blokerede (ellers "")
// =====================================================================
const num = (x) => Number(x) || 0;
const JSON_HEADERS = () => ({ "Content-Type": "application/json" });
const API_FORMATS = {
  chat: {
    request(s, model, prompt, userMsg) {
      const P = PROVIDERS[s.provider], headers = JSON_HEADERS();
      if (NEEDS_KEY(s.provider)) headers["Authorization"] = "Bearer " + s.apiKey;   // Kilo uden nøgle sender ingen
      return { url: P.url, headers, body: { model, messages: [{ role: "system", content: prompt }, { role: "user", content: userMsg }], ...P.body(model) } };
    },
    outputSpace(body, n) { for (const k of ["max_tokens", "max_completion_tokens"]) if (k in body) body[k] = Math.max(body[k], n); },
    // errorIn200 (OpenRouter): en fejl i et svar med status 200 ({"error": {"code": 400, …}}, intet "choices") behandles
    // som en fejl med fejlens egen kode, så kaldet kan tilpasses og prøves igen
    status(res, raw, P) {
      if (res.ok && P.errorIn200) {
        try { const d = JSON.parse(raw); if (d.error && !d.choices?.length) return Number(d.error.code) || 500; } catch {}
      }
      return res.status;
    },
    text(data, P) {
      const t = data.choices?.[0]?.message?.content;
      return P.thinkTags && t ? String(t).replace(/<think>[\s\S]*?<\/think>/gi, "").trim() : t;
    },
    usage(data, P) {
      const u = data.usage || {};
      return { input: num(u.prompt_tokens), cached: num(P.cacheHitField ? u[P.cacheHitField] : u.prompt_tokens_details?.cached_tokens), output: num(u.completion_tokens) };
    },
    // Groq tæller ikke tokens fra cache med i sin minutgrænse
    used: (d) => d.usage ? Math.max(0, num(d.usage.total_tokens) - num(d.usage.prompt_tokens_details?.cached_tokens)) || undefined : undefined,
    truncated: (d) => d.choices?.[0]?.finish_reason === "length",
    blocked: () => ""
  },
  anthropic: {
    request(s, model, prompt, userMsg) {
      const headers = { ...JSON_HEADERS(), "x-api-key": s.apiKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" };
      // Systemprompten markeres til caching. Er den under Anthropics minimum (512 tokens for
      // Haiku 5.5), ignoreres markeringen bare – uden fejl og uden ekstra pris.
      return { url: "https://api.anthropic.com/v1/messages", headers,
        body: { model, max_tokens: 300, system: [{ type: "text", text: prompt, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: userMsg }], thinking: { type: "disabled" } } };
    },
    outputSpace(body, n) { body.max_tokens = Math.max(body.max_tokens, n); },
    status: (res) => res.status,
    text(data) {
      const textBlock = data.content?.find(c => c.type === "text" || c.text);
      return textBlock?.text || data.content?.[0]?.text;
    },
    usage(data) {
      const u = data.usage || {};
      return { input: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens),
        cached: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens), output: num(u.output_tokens) };
    },
    used: () => undefined,
    truncated: (d) => d.stop_reason === "max_tokens",
    blocked: () => ""
  },
  gemini: {
    request(s, model, prompt, userMsg) {
      // Nøglen i en header i stedet for i adressen. Laveste filter for de fire kategorier, man selv må justere (nyheder om
      // krimi, sex osv. blev ellers blokeret); PROHIBITED_CONTENT og OTHER kan ikke slås fra – dem håndterer geminiBlock()
      return { url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, headers: { ...JSON_HEADERS(), "x-goog-api-key": s.apiKey },
        body: { contents: [{ parts: [{ text: prompt + "\n\n" + userMsg }] }], safetySettings: GEMINI_SAFETY } };
    },
    outputSpace(body, n) { body.generationConfig = { maxOutputTokens: n }; },
    status: (res) => res.status,
    text: (data) => (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("").trim(),
    usage(data) {
      const u = data.usageMetadata || {};
      return { input: num(u.promptTokenCount), cached: num(u.cachedContentTokenCount), output: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount) };
    },
    used: (d) => d.usageMetadata?.totalTokenCount,
    truncated: (d) => d.candidates?.[0]?.finishReason === "MAX_TOKENS",
    blocked: (d) => geminiBlock(d)
  }
};
// Udbyderens API-form (undefined for Chromes indbyggede AI, der kaldes lokalt)
const apiFormat = (provider) => API_FORMATS[PROVIDERS[provider]?.format || (PROVIDERS[provider]?.url ? "chat" : "")];

// feedback: kun i andet forsøg – fortæller AI'en, hvorfor det forrige svar blev afvist
// label: mærkatet på forsidekortet (fx "chok-sag"), sendes med under overskriften
// genre: linjen om meningsindlæg og ledere fra indholdsscriptet (fx "Meningsindlæg af … Overskriften er skribentens …")
// urlText: teksten fra artiklens adresse – bruges, når der intet uddrag er, og
// også, når uddraget er kort (under SHORT_EXCERPT tegn)
// Beskeden til AI'en (for sig, så puljen kan skønne tokens, før modellen er valgt)
// summary: AI'en skal også skrive et resume (»AI-resume sammen med overskriften«); svaret deles af splitSummary
function buildUserMsg({ text, context = "", feedback = "", label = "", urlText = "", genre = "", summary = false }) {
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
  const userMsg = raw ? raw.user : buildUserMsg({ text, context, feedback, label, urlText, genre, summary });
  if (!isProvider(settings.provider)) throw new Error("Ukendt udbyder: " + settings.provider);
  const ollama = settings.provider === "ollama";
  const model = ollama ? String(settings.model || "").trim() : pickModel(settings.provider, settings.model)?.id || FIXED_MODELS[settings.provider];
  if (ollama && !model) throw ollamaError("noModel");
  if (settings.provider === "chrome_local") {
    if (raw) throw new Error("Chromes indbyggede AI kan ikke bruges til forslag til prompten");
    return callLocalAI(prompt, userMsg, signal, !!feedback);
  }
  if (!settings.apiKey && NEEDS_KEY(settings.provider)) throw new Error("Ingen API-nøgle");

  const kilo = isKiloTier(settings.provider), fmt = apiFormat(settings.provider), P = PROVIDERS[settings.provider];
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
    recordUsage(statsKey(settings.provider, model), { ...fmt.usage(data, P), ms, retry: !!feedback,   // feedback = andet forsøg
      kind: raw?.kind || (summary ? "inline" : "") });
    rewritten = fmt.text(data, P);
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
  // Gemini kan blokere overskriften: så er der intet svar, kun grunden
  const why = !rewritten && fmt.blocked(data);
  if (why) { const e = new Error("Gemini blokerede overskriften (" + why + ")"); e.blocked = why; throw e; }
  if (!rewritten) throw new Error("Tomt svar fra AI. Rå svar: " + rawText.slice(0, 500));
  let truncated = fmt.truncated(data);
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
  const { text, ms } = await localPrompt(prompt, userMsg, signal);
  const out = String(text || "").trim();
  if (!out) throw new Error("Tomt svar fra Chromes indbyggede AI");
  recordHealth("chrome_local", FIXED_MODELS.chrome_local, true);
  recordUsage("chrome_local", { input: 0, output: 0, ms, retry });
  return { text: cleanHeadline(out.split("\n")[0]), truncated: false };
}

// Adressen, headerne og kroppen for et kald (udbyderens API-form). raw: mere plads til et længere svar
function buildRequest(settings, model, prompt, userMsg, raw) {
  const fmt = apiFormat(settings.provider);
  const req = fmt.request(settings, model, prompt, userMsg);
  if (raw) fmt.outputSpace(req.body, raw.maxTokens);
  return req;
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
    const status = apiFormat(ctx.settings.provider).status(res, raw, PROVIDERS[ctx.settings.provider]);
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
// En opbrugt konto (OpenAIs insufficient_quota, HTTP 429) bliver ikke fyldt op af at vente
const isRetryable = (e) => (isBusyError(e) && !/insufficient_quota/.test(e.body)) || e?.code === "network" || e?.code === "timeout";

// ---- Ollama ----
const ollamaQueue = serialQueue();
// Beskederne til statusboksen og »Test forbindelse« (som i svAIr). Fejlene har koden "ollama" (ollamaError), som køen
// ikke prøver igen, så en Ollama, der ikke kører eller er for langsom, ikke prøves igen fire gange
const OLLAMA_MSG = {
  noModel: "Vælg en Ollama-model i indstillingerne",
  origins: "Ollama afviste kaldet fra unbAIt DK. Ollama skal have lov til at tage imod kald fra udvidelsen (OLLAMA_ORIGINS). Se indstillingerne",
  offline: `Ingen forbindelse til Ollama på ${THIS_DEVICE}. Start Ollama, og prøv igen`,
  slow: `Ollama svarede ikke inden for 30 sekunder. Modellen er for langsom på ${THIS_DEVICE}`,
  noPermission: `${BROWSER_NAME} gav ikke lov til Ollama. Vælg Ollama i indstillingerne igen`,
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
// Reservationen rettes til det faktiske forbrug (udbyderen oplyser det i svaret; API-formens used)
async function settleReservation(ctx, raw, reserved, stamp, ok) {
  let used = reserved;
  try {
    used = apiFormat(ctx.settings.provider).used(JSON.parse(raw)) ?? reserved;
  } catch {}
  if (used !== reserved) await adjustFreeTokens(used - reserved, stamp, ctx.tier);
  if (ok) learnTokens(ctx.tier, ctx.chars, used);
}
// To tomme svar i træk: ikke en fejl for brugeren (rewriteError lader originalen stå)
function thoughtOutError(kilo, data, fr) {
  const e = new Error(kilo ? "Kilo Code: " + (data.model || "modellen") + " gav tomt svar (finish_reason: " + fr + ")"
    : "OpenRouter: " + (data.model || "modellen") + " brugte hele pladsen på at tænke");
  e.thoughtOut = data.model || "?"; e.thoughtWho = kilo ? "Kilo Code" : "OpenRouter"; e.finishReason = kilo ? fr : "";
  return e;
}
