"use strict";
// Baggrunden: modellerne afledt af udbyderregistret (PROVIDERS i shared.js) – faste modeller, modellister, forbrugs-
// tællere og puljens id'er.

// Udbyderne står i registret PROVIDERS; her afledes de tabeller, baggrunden bruger.
// Én fast model pr. udbyder (ved en modelliste standardvalget) og modellens navn
const FIXED_MODELS = Object.fromEntries(Object.entries(PROVIDERS).map(([p, P]) => [p, P.model]));
const MODEL_NAMES = Object.fromEntries(Object.entries(PROVIDERS).map(([p, P]) => [p, P.modelName]));

// Modellisterne står i PROVIDERS; listens første er standardvalget,
// og et ukendt eller fjernet id giver standardvalget
const OPENROUTER_MODELS = PROVIDERS.openrouter.models, OPENAI_MODELS = PROVIDERS.openai.models, GROQ_MODELS = PROVIDERS.groq.models;
// Modellen i udbyderens modelliste (OpenAI, Groq, OpenRouter); et ukendt eller fjernet id giver listens første.
// Udbydere uden liste giver null
const listModel = (provider, id) => {
  const models = PROVIDERS[provider]?.models;
  return models ? models.find(m => m.id === id) || models[0] : null;
};
// Den valgte model: et eget model-id som det er; ellers modellen i listen. Udbydere med én fast model giver null
// (kaldet bruger FIXED_MODELS)
const pickModel = (provider, id) => isCustomModel(provider, id) ? { id, name: id, custom: true } : listModel(provider, id);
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
    nova_free: one("nova_free"), anthropic: one("anthropic"), ...(isProvider("chrome_local") ? { chrome_local: one("chrome_local") } : {}), deepseek: one("deepseek"),
    kilo: ["kilo", "kilo_key"].map(p => item(p, "", MODEL_NAMES[p])),   // Uden og med nøgle
    groq: GROQ_MODELS.map(m => item("groq", m.id, m.name)),
    gemini: ["gemini", "gemini_free"].map(p => item(p, "", MODEL_NAMES[p])),
    openai: OPENAI_MODELS.map(m => item("openai", m.id, m.name)),
    openrouter: OPENROUTER_MODELS.map(m => item("openrouter", m.id, m.name, { paid: !!m.paid })),
    ollama: []   // Modellerne hentes fra Ollama på indstillingssiden (»Hent modeller fra Ollama«)
  };
}
// Forbrugstælleren: pr. model hos OpenAI og Groq, hvor listens første (GPT-6 Luna, GPT-OSS 120B) beholder udbyderens
// tæller ("openai", "groq"); hos OpenRouter har kun de betalte modeller deres egen ("openrouter:<id>"), de gratis deler
// "openrouter". Et eget model-id tælles for sig ("<udbyder>:<id>") og har ingen kendt pris
function statsKey(provider, model) {
  if (isCustomModel(provider, model)) return provider + ":" + model;
  const m = listModel(provider, model);
  if (!m) return provider;
  const own = provider === "openrouter" ? m.paid : m.id !== PROVIDERS[provider].models[0].id;
  return own ? provider + ":" + m.id : provider;
}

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
