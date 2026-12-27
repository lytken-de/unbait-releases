(function () {
  "use strict";

  // Siden findes ud fra adressen og den fælles liste i sites.js
  const SITE = (typeof siteForHost === "function" && siteForHost(location.hostname)?.id) || null;
  if (!SITE) return;
  // Sider, der er bygget som Ekstra Bladet (.dre-item) eller som B.T. (TeaserLink)
  const DRE_SITE = SITE === "eb" || SITE === "seoghoer" || SITE === "billedbladet";
  const TEASER_SITE = SITE === "bt" || SITE === "berlingske";
  const NEW_SITE = !["eb", "bt", "tv2"].includes(SITE);   // alle andre end EB, B.T. og TV 2
  // JFM-medier (20 sider fra Jysk Fynske Medier, samme platform): overskrifterne er h3.teaser__title
  const JFM = SITE === "jfm";
  // Y.dk – emnerne under Skjul indhold gælder ikke (kun egne ord), som JFM-medier
  const YDK = SITE === "y";
  // Alt.dk: kortene er <article> med et link om billede og overskrift (h2.headline)
  const ALTDK = SITE === "altdk";
  // DR's TV- og lydsider (dr.dk/tv/ og dr.dk/lyd/): her er unbAIt DK ikke aktiv – ingen omskrivning,
  // intet skjult og ingen statusboks. Tjekkes igen, når siden skifter adresse uden genindlæsning
  // DR TV ligger nu på /drtv/ (/tv/ sender videre dertil), så /tv er erstattet af /drtv
  const offPath = () => SITE === "dr" && /^\/(drtv|lyd)(\/|$)/i.test(location.pathname);

  // ---------------------------------------------------------------------
  // Tilstand
  // enabled følger indstillingerne (SETTINGS_STORE), så alle åbne faner følger samme tænd/sluk.
  // runId tælles op ved sluk; arbejde fra en tidligere runde må aldrig ændre siden.
  // ---------------------------------------------------------------------
  let enabled = false;
  let runId = 0;
  const inserted = new WeakMap(); // el -> den AI-tekst, vi senest har indsat (må aldrig blive "original")
  const cards = new WeakMap();   // el -> { url, origText, label, jobToken, jobId, nodes, span, anchor, rewritten, showing, kept }
  const tracked = new Set();     // elementer med tilstand (til oprydning ved sluk)
  const timers = new Set();      // genprøvnings-timere, der skal ryddes ved sluk
  let statusEl = null, processedCount = 0, failCount = 0, lastError = "";

  // Tekster der er sektions-/kategorinavne og ikke overskrifter
  const NOT_HEADLINE = /^(seneste nyheder|mest læste|læs også|se også|nyheder|sport|samfund|udland|politik|underholdning|tv 2 play|live|video|annonce|simon siger)$/i;
  // Overskrifter i navigation, sidehoved, sidefod, dialoger og formularer er ikke nyheder
  // <header> afvises kun, når det er sidens globale sidehoved – ikke en header inde i en artikel/et nyhedskort (R04)
  const NOT_CONTENT = "nav, footer, form, dialog, [role='navigation'], [role='banner'], [role='contentinfo'], [role='dialog'], [role='menu'], [aria-modal='true']";
  const CONTENT_SCOPE = "article, main, [role='main'], [class*='teaser'], [class*='Teaser'], [class*='card'], [class*='dre-item']";
  function inExcludedRegion(el) {
    if (el.closest(NOT_CONTENT.replace("form, ", ""))) return true;
    // Avisen.dk (ASP.NET) har hele siden inde i én formular (#aspnetForm); den tæller ikke som formular
    const f = el.closest("form");
    if (f && !(SITE === "avisen" && f.id === "aspnetForm")) return true;
    // TV 2's artikel- og live-sider: artiklens egen top (mærkat, h1, underrubrik) er ikke et kort. Den står i
    // <article>/<main>, og mærkatens link til sektionen ville ellers blive taget for kortets link.
    // TV 2's »Breaking«-bjælke røres heller ikke (hverken omskrives eller skjules): bevidst valg, da TV 2 selv
    // skifter linjerne ud og lader dem rulle, og en skjult linje efterlader en tom bjælke
    if (SITE === "tv2" && el.closest(".tc_page__header, .tc_breakingbar")) return true;
    const h = el.closest("header");
    return !!(h && !h.closest(CONTENT_SCOPE));
  }

  // Udvidelsens egne ændringer: kør dem og smid de mutationer væk, de skabte.
  // Så kan observeren også se sidens ændringer INDE i den indsatte tekst (R02).
  let mo = null;
  function selfWrite(fn) {
    flushPending();                 // sidens ændringer, der allerede venter, behandles først (R02a)
    const r = fn();
    if (mo) mo.takeRecords();       // det, der nu ligger i køen, er kun vores egne ændringer
    return r;
  }
  function flushPending() {
    if (mo) { const recs = mo.takeRecords(); if (recs.length) { scanText?.clear(); handleMutations(recs); } }
  }

  function isOwn(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return !!el?.closest?.("#unbait-status, .unbait-text, .unbait-toggle, .unbait-ph");
  }

  // Detail = fejlteksten på sin egen linje under tælleren (højst 120 tegn), så fx hele Kilo-beskeden kan ses
  // Samme form som på indstillingssiden – showStatus(besked, { error, detail })
  function showStatus(msg, { error = false, detail = "" } = {}) { selfWrite(() => showStatusInner(msg, error, detail)); }
  let aiName = "";   // vises diskret i statusboksen
  let lastStatus = null, lastDetail = "", lastMsg = "", lastIsError = false;   // det, statusboksen viser nu
  const STATUS_DETAIL_MAX = 120;
  function showStatusInner(msg, isError, detail = "") {
    const text = "unbAIt DK: " + msg;
    detail = String(detail || "").replace(/\s+/g, " ").trim();
    if (detail.length > STATUS_DETAIL_MAX) detail = detail.slice(0, STATUS_DETAIL_MAX - 1).trimEnd() + "…";
    lastDetail = detail; lastMsg = msg; lastIsError = !!isError;
    const key = text + "|" + detail + "|" + aiName + "|" + isError;
    if (statusEl?.isConnected && lastStatus === key) return; // ingen unødige ændringer
    lastStatus = key;
    if (!statusEl) {
      statusEl = document.createElement("div");
      statusEl.id = "unbait-status";
      statusEl.setAttribute("role", "status");
    }
    // Smal skærm (som indstillingssidens 560 px): mindre boks, der skjules helt efter 8 sekunder (ellers halvgennemsigtig).
    // Tjekkes ved hver besked, så en drejet skærm følger med. Hele stilen sættes som cssText (baggrund og synlighed bagefter).
    // Bredden måles med innerWidth som resten af filen
    const small = innerWidth <= 560;
    statusEl.style.cssText = `
      position: fixed; z-index: 2147483647; color: #fff; box-shadow: 0 4px 16px rgba(0,0,0,.4); pointer-events: none;
      ${small ? "bottom: 8px; right: 8px; padding: 5px 9px; border-radius: 7px; font: 11px/1.25 system-ui,sans-serif; max-width: 240px;"
        : "bottom: 12px; right: 12px; padding: 8px 12px; border-radius: 8px; font: 13px/1.3 system-ui,sans-serif; max-width: 320px;"}
    `;
    // Nogle sider (fx DR) fjerner fremmede elementer, når deres eget script overtager siden
    if (!statusEl.isConnected) (document.body || document.documentElement).appendChild(statusEl);
    statusEl.style.background = isError ? "#b91c1c" : "#111";
    const main = document.createElement("div");
    main.textContent = text;
    statusEl.replaceChildren(main);
    if (detail) {
      const d = document.createElement("div");
      d.className = "unbait-status-detail";
      d.textContent = detail;
      d.style.cssText = "margin-top:2px;";
      statusEl.appendChild(d);
    }
    if (aiName) {
      const sub = document.createElement("div");
      sub.textContent = aiName;
      sub.style.cssText = `font-size:${small ? 10 : 11}px; opacity:.6; margin-top:2px;`;
      statusEl.appendChild(sub);
    }
    statusEl.style.opacity = "1";
    clearTimeout(statusEl._t);
    statusEl._t = setTimeout(() => { if (statusEl) statusEl.style.opacity = small ? "0" : "0.4"; }, 8000);
  }

  // Overskriftens tekst læses robust. EB og Se og Hør har overskriften i tre størrelser (alt-title--lg/md/sm) med ét <p>
  // pr. linje; er kortet ikke tegnet, giver innerText alle tre størrelser uden mellemrum (»Alleelsker«). Derfor: kun den
  // synlige størrelse (ellers den første), og er den ikke tegnet, linjeskift mellem afsnit og linjer.
  const BLOCK_TAGS = /^(P|DIV|BR|LI|UL|OL|H[1-6]|SECTION|ARTICLE|HEADER|FOOTER|FIGCAPTION|BLOCKQUOTE|TR|TD|TH|DT|DD)$/;
  function textWithBreaks(root) {
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1 || /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(n.tagName)) return;
      const block = BLOCK_TAGS.test(n.tagName);
      if (block) out += "\n";
      for (const c of n.childNodes) walk(c);
      if (block) out += "\n";
    };
    walk(root);
    return out;
  }
  function readText(el) {
    let root = el;
    const variants = [...el.querySelectorAll('[class*="alt-title--"]')].filter(v => !v.parentElement?.closest('[class*="alt-title--"]') || !el.contains(v.parentElement.closest('[class*="alt-title--"]')));
    if (variants.length > 1) {
      // Kun hvis overskriften ikke har anden tekst uden for størrelserne
      const inside = variants.reduce((n, v) => n + v.textContent.replace(/\s+/g, "").length, 0);
      if (el.textContent.replace(/\s+/g, "").length <= inside) root = variants.find(v => v.getClientRects().length > 0) || variants[0];
    }
    return root.getClientRects().length > 0 ? (root.innerText || "") : textWithBreaks(root);
  }

  // Under én scanning læses hver overskrifts tekst højst én gang (ellers læste skjul-reglerne og udvælgelsen den hver for sig).
  // Tømmes, når sidens ventende ændringer behandles (flushPending), så en ændring aldrig gemmer sig bag en gammel tekst
  let scanText = null;
  function cleanText(el) {
    if (scanText?.has(el)) return scanText.get(el);
    const t = cleanTextNow(el);
    scanText?.set(el, t);
    return t;
  }
  function cleanTextNow(el) {
    // Et ord delt med bindestreg over to linjer ("Konge-" / "mærke" på B.T.) samles til "Konge-mærke".
    // Kun ved linjeskift, og ikke foran "og"/"eller" ("sommer-" / "og vinterferie").
    return (readText(el) || el.textContent || "")
      .replace(JFM ? /\u00AD/g : /(?!)/g, "")   // JFM's bløde bindestreger (»Stel\u00ADla«) er ikke en del af teksten
      .replace(/(\p{L})-[ \t]*\n\s*(?!(?:og|eller)(?![\p{L}]))(?=\p{L})/gu, "$1-")
      // En adresse er aldrig en del af overskriften (EB's videoliste har fx videofilens adresse i titlen:
      // »FREDAG Hund går verden rundt! https://cdn.jwplayer.com/videos/…mp4«)
      .replace(/\bhttps?:\/\/\S+/gi, " ")
      .replace(/\s+/g, " ").trim();
  }

  function looksLikeHeadline(text) {
    // Ekstra Bladets overskrifter kan være ét enkelt ord ("Stopper!"). Teksten sidder i deres
    // overskriftsfelt (.dre-item__title), så den behøver ikke flere ord for at være en overskrift.
    // Det samme gælder B.T.: linket (TeaserLink) rummer kun overskriften – mærkater som
    // "Log ind og læs" ligger uden for linket. Fx "Han er landet" og "Konge-mærke".
    // Det gælder alle sider undtagen TV 2: overskriftsfelterne er fundet præcist pr. side.
    const short = SITE !== "tv2";
    const minLen = short ? 3 : 15, minWords = short ? 1 : 4;
    if (text.length < minLen || text.length > 180) return false;
    if (text.split(" ").length < minWords) return false;
    return !NOT_HEADLINE.test(text);
  }

  function isCandidate(el) {
    if (inExcludedRegion(el)) return false;
    if (el.querySelector("img, picture, video, figure")) return false;
    const owner = el.parentElement?.closest("[data-unbait]");
    if (owner) return false;                       // ligger i en overskrift, vi allerede har
    if (el.querySelector("[data-unbait]")) return false;
    return true;
  }

  function findArticleUrl(el) {
    // Y.dk – linket ligger enten om overskriften eller som et lag over hele kortet (<article> > a).
    // Artikelsidens egen overskrift står i en <article> med links i brødteksten; den har intet lag og sendes ikke.
    // Det samme på Jyllands-Posten efter det nye design
    const a = (YDK || SITE === "jp") ? el.closest("a[href]") || el.closest("article")?.querySelector(":scope > a[href]")
      : el.closest("a[href]") || el.querySelector("a[href]") ||
        el.closest("article, [class*='teaser'], [class*='Teaser'], [class*='dre-item']")?.querySelector("a[href]");
    if (!a) return "";
    // Kun http- og https-links (ikke fx javascript: eller mailto:)
    try { const u = new URL(a.getAttribute("href"), location.href); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; }
  }

  // ---------------------------------------------------------------------
  // Skjul historier: emner (ud fra artiklens adresse), Ekstra Bladet+ og egne ord.
  // Reglerne er lavet ud fra de rigtige forsider. Skjulte historier sendes aldrig til AI'en.
  // ---------------------------------------------------------------------
  const H_EB = /(^|\.)ekstrabladet\.dk$/, H_BT = /(^|\.)bt\.dk$/, H_TV2 = /^(www\.)?tv2\.dk$/, H_TV2N = /^nyheder\.tv2\.dk$/;
  const BT_SPORT = "sport|fodbold|superliga|tennis|cykling|haandbold|formel-1|motorsport|golf|ishockey|badminton|boksning|mma|esport|atletik|amerikansk-fodbold|basketball";
  const HIDE_RULES = {
    // bold.dk (fodbold) og feltet.dk (cykling) linkes fra EB's forside og er altid sport
    sport: [[H_EB, /^\/sport\//], [H_BT, new RegExp(`^/(${BT_SPORT})/`)], [/^sport\.tv2\.dk$/, /^/], [H_TV2, /^\/sport\//],
      [/(^|\.)bold\.dk$/, /^/], [/(^|\.)feltet\.dk$/, /^/]],
    underholdning: [[H_EB, /^\/(underholdning|musik|side9)\//], [H_BT, /^\/(underholdning|danske-kendte|int-kendte|royale|film-tv-og-streaming|musik)\//],
      [/^underholdning\.tv2\.dk$/, /^/], [H_TV2, /^\/underholdning\//]],
    krimi: [[H_EB, /^\/krimi\//], [H_BT, /^\/krimi\//], [H_TV2N, /^\/(live\/)?krimi(\/|$)/]],
    sex: [[H_EB, /^\/sex_og_samliv\//], [/^livsstil\.tv2\.dk$/, /^\/samliv/]],
    penge: [[H_EB, /^\/(forbrug|penge)\//], [H_BT, /^\/(forbrug|penge)\//], [H_TV2N, /^\/(live\/)?penge(\/|$)/], [/^livsstil\.tv2\.dk$/, /^\/forbrug/]],
    video: [[H_EB, /^\/(play|podcast)\//], [H_BT, /^\/(video|podcast)\//], [H_TV2, /^\/(reel|reels)(\/|$)/], [/^play\.tv2\.dk$/, /^/]]
  };
  // De øvrige sider. Avisen.dk har ikke emnet i
  // adressen; der bruges kortets klasse (Category-krimi osv., se AVISEN_CATS).
  const hostRe = (d) => new RegExp(`(^|\\.)${d.replace(/\./g, "\\.")}$`);
  const H_DR = hostRe("dr.dk"), H_POL = hostRe("politiken.dk"), H_BER = hostRe("berlingske.dk"), H_JP = hostRe("jyllands-posten.dk"),
    H_N24 = hostRe("nyheder24.dk"), H_SH = hostRe("seoghoer.dk"), H_BB = hostRe("billedbladet.dk"), H_ALT = hostRe("alt.dk");
  const ANY_REEL = /\/reels?\//;
  HIDE_RULES.sport.push([H_DR, /^\/sporten\//], [H_POL, /^\/sport\//], [H_BER, /^\/sport\//], [H_JP, /^\/sport\//], [H_SH, /^\/sport\//], [H_N24, /^\/sport\//]);
  HIDE_RULES.underholdning.push([H_SH, /^\/(kendte|reality|hollywood|kongelige)\//], [H_BB, /^\/(kendte|kongelige)\//], [H_N24, /^\/(kendte|kongehuset)\//],
    [H_ALT, /^\/(kendte|reality|underholdning|kongelige)\//]);
  HIDE_RULES.krimi.push([H_SH, /^\/krimi\//], [H_N24, /^\/112\//]);
  HIDE_RULES.penge.push([H_DR, /^\/nyheder\/penge\//], [H_POL, /^\/danmark\/(oekonomi|forbrug)\//], [H_BER, /^\/dine-penge\//],
    [H_N24, /^\/(penge|forbrug)\//], [H_SH, /^\/nyheder\/dine-penge\//]);
  HIDE_RULES.video.push([H_DR, ANY_REEL], [H_DR, /^\/(drtv|lyd)\//], [H_POL, /^\/(podcast|shorts)\//], [H_BER, /^\/video\//],
    [H_JP, /^\/(podcast|lyt)\//], [H_BB, ANY_REEL], [H_SH, ANY_REEL]);
  const AVISEN_CATS = { sport: ["sport"], krimi: ["krimi"], underholdning: ["underholdning", "kongelige", "filmogtv"] };
  const HIDE_LABELS = { sport: "Sport", underholdning: "Kendte og underholdning", krimi: "Krimi", sex: "Sex og samliv",
    penge: "Forbrug og penge", video: "Video og podcasts" };
  // Hele nyhedskortet, der skal skjules
  // EB's karruseller ("Nyeste fra Bold", "Populært i Ekstra Bladet+" …) har kort af typen a.list-item.
  // De skjules som andre kort, men omskrives ikke.
  const CAROUSEL_ITEM = ".horizontal-container a.list-item";
  // EB's sektionsliste på fx /nyheder/ (Svelte, bygges i browseren; »Hent flere« henter flere): kategori i
  // p.article-section og overskrift i h2.article-title. Videolisten i højre kolonne på artikelsiderne: a.video-card
  // med titlen i .video-clip-title (linker til almindelige artikler)
  const EB_LIST_ITEM = ".section-list-grid a.list-item", EB_VIDEO_LIST = "#videoListRightcolumn", EB_VIDEO_CARD = EB_VIDEO_LIST + " a.video-card";
  // DR's blok "Mere fra dr.dk" på artikelsiderne
  const DR_MORE = "#hydra-more-news", DR_MORE_CELL = "#hydra-more-news .dre-grid-layout-cell", DR_MORE_CARD = "#hydra-more-news .dre-article-teaser";
  // Se og Hørs og Billed-Bladets video-karruseller (»Fik du set?«, »Korte videoer«, »KORTE KLIP« …) bygges af
  // Allers video-script (cdn.video.aller.com) efter indlæsningen: .aller-video-container[data-variant=carousel] med
  // .swiper-slide > a[href=/reels/<titel>/<id>] > picture > div > span (titlen). Klassenavnene (sc-…) skifter, så kun
  // de faste dele bruges. Hvert kort skjules for sig; hele karrusellen, når alle dens kort er skjult (updateGroups)
  const ALLER_CAROUSEL = '.aller-video-container[data-variant="carousel"]', ALLER_SLIDE = ALLER_CAROUSEL + " .swiper-slide";
  const ALLER_SLIDE_TITLE = ALLER_SLIDE + ' a[href*="/reels/"] picture span';
  const CARD_SEL = { eb: [EB_LIST_ITEM, EB_VIDEO_CARD, ".dre-item", CAROUSEL_ITEM], bt: ["[class*='TeaserClickArea_container']", "[class*='Teaser_container']"], tv2: [".tc_teaser"],
    // Se og Hør: de små kort på undersiderne (fx /kendte, /nyheder/dine-penge) skjules med hele <article>
    seoghoer: [ALLER_SLIDE, ".dre-item", "article"], billedbladet: [ALLER_SLIDE, ".dre-item"], berlingske: ["[class*='TeaserClickArea_container']", "[class*='Teaser_container']"],
    // DR: kort i en karrusel ("Seneste nyt") skjules med hele karrusel-punktet, ellers bliver punktets
    // udregnede bredde stående som et hul. Tjekkes først, så en hel sektion aldrig skjules
    // Kortene i "… lige nu"/"Seneste om …" (#hydra-more-news) skjules med hele gitter-cellen (billede og tekst)
    dr: [DR_MORE_CELL, DR_MORE_CARD, "li.dre-slide-band-track-item", ".hydra-front-page-item", ".hydra-latest-news-item", ".hydra-card"],
    // Avisen.dk: kortene i boksen "Forbrugerguides" skjules med hele boksen inkl. overskriften
    avisen: [".ThemeBox.Category-forbrugerguides", "a.FrontpageBox"],
    nyheder24: ["article.post-card", "a.recent-news-slider__item"], politiken: ["article", "li"], jp: ["article", "li"],
    // JFM-medier – punktet i »Mest læste« eller hele kortet
    jfm: ["li.list__item", "article.teaser", "article.related-article"],   // Kortet i »Læs også«
    // Y.dk – hele kortet
    y: ["article"],
    altdk: ["article"] };
  // BT's podcast-række ("PODCAST"): kortene skjules som andre kort, men omskrives ikke. Kortet er listepunktet
  // i slideren, og hele rækken med overskrift (Slider_container) skjules, når alle kort er skjult.
  const BT_PODCAST = "a[class*='PodcastEpisodeTeaser_link']";
  const BT_PODCAST_ITEM = "li[class*='Slider_listItem']", BT_PODCAST_ROW = "div[class*='Slider_container']";
  // BT's korte videoer (bt.dk/video/reels/<kode>) har hverken uddrag eller ord i adressen og sendes ikke til AI'en –
  // undtagen når <kode> er et JW Player-id (jwReelId): så er uddraget videoens titel hos JW Player
  // Passer adressens domæne og sti? (ugyldig adresse = nej)
  const urlIs = (url, hostRe, pathRe) => { try { const u = new URL(url); return hostRe.test(u.hostname) && pathRe.test(u.pathname); } catch { return false; } };
  const isBtReel = (url) => urlIs(url, H_BT, /^\/video\/reels\//) && !jwReelId(url);
  // BT's spil (bt.dk/spil/, fx "Gæt dagens ord" og "Det lille krydsord") sendes heller ikke til AI'en
  const isBtGame = (url) => urlIs(url, H_BT, /^\/spil(\/|$)/);
  // De øvrige sider: korte videoer (…/reels/…), links til andre sider og sider, der ikke er
  // artikler (nyhedsbrev, spil, abonnement …), sendes ikke til AI'en
  function isNewSiteSkip(url) {
    if (!NEW_SITE || !url) return false;
    try {
      const u = new URL(url);
      if (siteForHost(u.hostname)?.id !== SITE || /^e-?avis\./.test(u.hostname)) return true;   // andre sider og e-avisen
      if ((ANY_REEL.test(u.pathname) && !jwReelId(url)) || /^\/(nyhedsbrev|nyhedsbreve|spil|abonnement|shop|horoskoper|skribent)(\/|$)/.test(u.pathname)) return true;
      if (SITE === "dr" && /^\/(etik-og-rettelser|om-dr)\//.test(u.pathname)) return true;          // DR's rettelser og "Om DR"
      if (SITE === "billedbladet" && /^\/billed-bladet\//.test(u.pathname)) return true;            // reklamer for bladet
      // Alt.dk: opskrifter (mad og håndarbejde) og horoskoper er ikke overskrifter at omskrive (bevidst valg)
      if (ALTDK && /^\/(mad|haandarbejde|handarbejde|horoskop)(\/|$)/.test(u.pathname)) return true;
      return false;
    } catch { return false; }
  }
  // Se og Hørs og Billed-Bladets korte videoer (kortene linker til /video/reel/<id>, siden omdirigerer til
  // /reels/<titel>/<id>) og B.T.'s (/video/reels/<id>) sendes til AI'en med videoens titel og beskrivelse fra JW Player
  // som uddrag (reelContext). <id> er videoens id hos JW Player (8 tegn). Andre reels (fx Berlingske, DR) sendes ikke
  const REEL_SITES = ["seoghoer", "billedbladet", "bt"];
  // B.T.'s videoer har ingen beskrivelse hos JW Player, men titlen er mere oplysende end forsidens
  // overskrift (fx »Iskold melding« / »Mette F. lægger ikke fingre imellem: Befolkningsudskiftning?«): titlen er nok
  const REEL_TITLE_ONLY = SITE === "bt";
  function jwReelId(url) {
    if (!REEL_SITES.includes(SITE)) return "";
    try {
      const u = new URL(url, location.href);
      if (siteForHost(u.hostname)?.id !== SITE) return "";
      const m = SITE === "bt" ? u.pathname.match(/^\/video\/reels\/([A-Za-z0-9]{8})\/?$/)
        : u.pathname.match(/^\/(?:video\/reels?|reels?(?:\/[^/]+)?)\/([A-Za-z0-9]{8})\/?$/);
      return m ? m[1] : "";
    } catch { return ""; }
  }
  // TV 2's korte videoer (fx tv2.dk/penge/reel/…) har hverken uddrag eller brugbar tekst og sendes ikke til AI'en
  const isTv2Reel = (url) => urlIs(url, /(^|\.)tv2\.dk$/, /(^|\/)reels?\//);
  // TV 2 Play (play.tv2.dk) er programtitler, ikke nyheder; siden hentes ikke, så AI'en har intet at gå efter
  const isTv2Play = (url) => urlIs(url, /^play\.tv2\.dk$/, /^/);
  const noAI = (url) => isBtReel(url) || isBtGame(url) || isTv2Reel(url) || isTv2Play(url) || isNewSiteSkip(url);
  // Avisen.dk's annoncer (kort med klassen Category-advertorial, "Annonce …") sendes heller ikke til AI'en
  // Heller ikke boksen "Forbrugerguides" (Category-forbrugerguides), der også er annoncer
  const AVISEN_ADS = ".Category-advertorial, .Category-forbrugerguides";
  // En overskrift uden link til en artikel (fx TV 2's »Mest sete på tv2.dk« og SEO-boksens »Få overblik over …«)
  // er ikke en nyhed og sendes ikke til AI'en
  // Annoncer på Se og Hør og Billed-Bladet: kortet har mærket »Annonce« (.dre-item__pretitle), eller linket går til
  // /annoncer/ (linket kan også ligge under fx /nyheder/, så mærket er det sikre). De sendes aldrig til AI'en
  const ALLER_AD_CARD = ".dre-item, article";
  function isAllerAd(el, url = findArticleUrl(el)) {
    if (SITE !== "seoghoer" && SITE !== "billedbladet") return false;
    if (url && urlIs(url, SITE === "seoghoer" ? H_SH : H_BB, /^\/annoncer(\/|$)/)) return true;
    const card = el.closest?.(ALLER_AD_CARD);
    return !!card && [...card.querySelectorAll(".dre-item__pretitle")].some(p => p.closest(ALLER_AD_CARD) === card && /^annonce$/i.test(p.textContent.trim()));
  }
  // Alt.dk: »Sponsoreret indhold« (eller blot »Sponsoreret«) står i .kicker over overskriften; linket ligner en
  // almindelig artikel. De sendes aldrig til AI'en
  function isAltSponsored(el) {
    if (!ALTDK) return false;
    const card = el.closest?.("article");
    return !!card && [...card.querySelectorAll(".kicker")].some(k => /^sponsoreret( indhold)?$/i.test(k.textContent.trim()));
  }
  const noAIEl = (el) => { const u = findArticleUrl(el); return !u || noAI(u) || (SITE === "avisen" && !!el.closest(AVISEN_ADS)) || isAllerAd(el, u) || isAltSponsored(el); };
  // Avisen.dk's boks "Partnerlinks" har ingen overskrifter; den skjules for sig
  const AVISEN_PARTNER = ".page_SponsoredLinksFP";
  // JFM: DirekteSport-boksene (»Kommer på DirekteSport« med kampe og »DirekteSport« med sportsartikler) har samme
  // ramme. Kampkortene (h3.video-teaser__title) rammes ikke af JFM-selektoren og sendes aldrig til AI'en
  const JFM_DIREKTESPORT = ".splitblock-theme--jfmplay";
  const jfmSportBoxes = () => [...document.querySelectorAll(JFM_DIREKTESPORT)].map(b => b.parentElement?.closest(".block") || b);

  let hideCfg = { cats: [], plus: false, ads: false, adsAvisen: false, adsAller: false, games: false, direkteSport: false, words: [], mode: "remove" };
  const hiddenRoots = new Map();   // kort -> pladsholder (eller null)
  const hiddenGroups = new Set();  // EB-grupper og BT's podcast-række, hvor alle kort er skjult
  const revealed = new WeakSet();  // kort, brugeren selv har klikket frem
  const excerptText = new WeakMap(); // overskrift -> artiklens uddrag med små bogstaver (egne ord tjekkes også her)
  // Egne ord tjekkes også i artiklens adresse. Begge sider skrives som adressen: små bogstaver, æ/ø/å som ae/oe/aa,
  // alt andet end bogstaver og tal som ét mellemrum
  const asAddress = (s) => String(s || "").toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .replace(/[^a-z0-9]+/g, " ").trim();
  function addressWords(url) {
    try { const u = new URL(url, location.href); let p = u.pathname; try { p = decodeURIComponent(p); } catch {} return " " + asAddress(p) + " "; }
    catch { return ""; }
  }
  // Stien som sektioner, fx "/sport/odense haandbold/" – til ord med skråstreg på begge sider
  const asSections = (p) => "/" + String(p || "").split("/").map(asAddress).filter(Boolean).join("/") + "/";
  function addressSections(url) {
    try { const u = new URL(url, location.href); let p = u.pathname; try { p = decodeURIComponent(p); } catch {} return asSections(p); }
    catch { return ""; }
  }
  // "/sport/" rammer kun hele sektioner i adressen (ikke "/sportsvogn/"), og aldrig overskrift eller uddrag
  const isSectionWord = (w) => w.length > 2 && w.startsWith("/") && w.endsWith("/") && asSections(w) !== "//";

  function parseWords(s) {
    return String(s || "").split(/[,\n]/).map(w => w.trim().toLowerCase()).filter(w => w.length >= 2);
  }
  async function loadHideCfg() {
    try {
      const s = await SETTINGS_STORE.get(HIDE_DEFAULTS);   // standardværdierne står i shared.js
      hideCfg = { cats: Array.isArray(s.hideCats) ? s.hideCats : [], plus: !!s.hidePlus, ads: !!s.hideAds, adsAvisen: !!s.hideAdsAvisen, adsAller: !!s.hideAdsAller, games: !!s.hideGames, direkteSport: !!s.hideDirekteSport,
        words: parseWords(s.hideWords), mode: s.hideMode === "dim" ? "dim" : "remove" };
    } catch {}
  }
  const hideActive = () => hideCfg.cats.length > 0 || hideCfg.plus || hideCfg.ads || hideCfg.adsAvisen || hideCfg.adsAller || hideCfg.games || hideCfg.direkteSport || hideCfg.words.length > 0;

  function cardRoot(el) {
    if (SITE === "bt" && el.matches(BT_PODCAST)) return el.closest(BT_PODCAST_ITEM) || el;
    for (const sel of CARD_SEL[SITE] || []) { const r = el.closest(sel); if (r) return r; }
    return el.closest("a") || el;
  }

  const EB_PLUS_BANNER = '.iframe-banner-container:has(iframe[data-desktop-url*="/bannerhtml/data/PLUS/"], iframe[src*="/bannerhtml/data/PLUS/"], a.iframe-clicktag-overlay[href*="/kampagner/"])';
  function ebPlusPromos() {
    const out = new Set();
    for (const b of document.querySelectorAll(EB_PLUS_BANNER)) out.add(b.closest(".fnSpaceManagement") || b);
    for (const b of document.querySelectorAll(".plus-footer")) out.add(b);
    return [...out];
  }

  function hideReasonFor(el, root) {
    // Emnerne gælder ikke JFM-medierne, men egne ord gør (se nedenfor)
    if (!hideActive() || revealed.has(root)) return "";
    if (el.querySelector("[data-unbait]")) return ""; // vurderes ud fra overskriften inden i
    if (hideCfg.plus && SITE === "eb" &&
        (root.matches(".dre-item--feature-plus") || root.querySelector(".dre-feature-snippet--plus, .icon-plus-anim, .premium-dogear"))) return "Ekstra Bladet+";
    const url = findArticleUrl(el);
    // Annoncer: EB's kommercielle sider (fx karrusellen "Populært på Ekstra Bladet Pristjek")
    // Spil: B.T.'s spil (bt.dk/spil/)
    if (hideCfg.games && SITE === "bt" && url && isBtGame(url)) return "Spil";
    if (hideCfg.ads && SITE === "eb" && url && urlIs(url, H_EB, /^\/kommerciel\//)) return "Annonce";
    // Annoncer på Avisen.dk: advertorials og hele boksen "Forbrugerguides"
    if (hideCfg.adsAvisen && SITE === "avisen" && root.closest?.(AVISEN_ADS)) return "Annonce";
    // Annoncer på Se og Hør og Billed-Bladet og »Sponsoreret indhold« på Alt.dk (samme flueben)
    if (hideCfg.adsAller && (isAllerAd(el, url) || isAltSponsored(el))) return "Annonce";
    if (SITE === "avisen" && hideCfg.cats.length) {
      const cls = [...(root.classList || [])].find(c => c.startsWith("Category-"))?.slice(9).toLowerCase();
      for (const c of hideCfg.cats) if (cls && (AVISEN_CATS[c] || []).includes(cls)) return HIDE_LABELS[c];
    }
    if (url && hideCfg.cats.length && !JFM && !YDK) {   // Heller ikke Y.dk
      try {
        const u = new URL(url);
        for (const c of hideCfg.cats) {
          if ((HIDE_RULES[c] || []).some(([h, p]) => h.test(u.hostname) && p.test(u.pathname))) return HIDE_LABELS[c];
        }
      } catch {}
    }
    if (hideCfg.words.length) {
      const c = cards.get(el);
      // Altid den originale overskrift. I karrusellerne kun selve titlen (ikke emne-mærkat og "Gem")
      const titleEl = el.matches(CAROUSEL_ITEM) ? (el.querySelector(".list-item-title") || el) : el;
      const text = (c ? c.origText : cleanText(titleEl)).toLowerCase();
      // Også artiklens uddrag, når det er hentet (før AI-kaldet). Gemte omskrivninger tjekkes kun på overskriften
      const ex = excerptText.get(el) || "";
      // Også artiklens adresse (fx …/troels-mylenbergs-doed…): bindestreger som mellemrum, æ/ø/å som ae/oe/aa
      const adr = url ? addressWords(url) : "";
      const secs = url ? addressSections(url) : "";
      const w = hideCfg.words.find(w => isSectionWord(w) ? !!secs && secs.includes(asSections(w))
        : text.includes(w) || ex.includes(w) || (adr && asAddress(w) && adr.includes(asAddress(w))));
      if (w) return `"${w}"`;
    }
    return "";
  }

  function makePlaceholder(root, reason) {
    const ph = document.createElement("span");
    ph.className = "unbait-ph";
    ph.setAttribute("role", "button");
    ph.tabIndex = 0;
    ph.textContent = `Skjult: ${reason} – klik for at vise`;
    const show = (e) => {
      e.preventDefault(); e.stopPropagation(); // pladsholderen kan ligge inde i et link
      revealed.add(root);
      unhideRoot(root);
      updateGroups();
      updateStatus();
      scan();
    };
    ph.addEventListener("click", show);
    ph.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") show(e); });
    return ph;
  }

  function hideRoot(root, reason) {
    if (hiddenRoots.has(root) && root.getAttribute("data-unbait-hide") === hideCfg.mode) return;
    injectStyleOnce();
    selfWrite(() => {
      hiddenRoots.get(root)?.remove();
      root.setAttribute("data-unbait-hide", hideCfg.mode);
      let ph = null;
      if (hideCfg.mode === "dim") { ph = makePlaceholder(root, reason); root.prepend(ph); }
      hiddenRoots.set(root, ph);
    });
  }

  function unhideRoot(root) {
    selfWrite(() => {
      hiddenRoots.get(root)?.remove();
      root.removeAttribute("data-unbait-hide");
      hiddenRoots.delete(root);
    });
    // Overskrifter, der nåede at stå i kø, mens kortet var skjult, behandles forfra
    for (const el of [...tracked]) {
      const c = cards.get(el);
      if (root.contains(el) && c && c.showing !== "ai" && el.dataset.unbait === "pending") resetCard(el, false);
    }
  }

  function unhideAll() {
    for (const r of [...hiddenRoots.keys()]) unhideRoot(r);
    selfWrite(() => hiddenGroups.forEach(g => g.removeAttribute("data-unbait-hide")));
    hiddenGroups.clear();
    selfWrite(() => hiddenChasers.forEach(c => c.removeAttribute("data-unbait-hide")));
    hiddenChasers.clear();    syncCarouselSlides();
  }

  // EB: plus-henvisninger under et kort ("+ Ejer stort palæ"). De fjernes altid helt (også ved
  // "tynd linje"), tæller ikke med i "skjult", og hovedkortet bliver stående. Er alle henvisninger
  // i boksen skjult, fjernes boksen også.
  const hiddenChasers = new Set();
  function updateChasers() {
    if (SITE !== "eb") return;
    const on = enabled && hideCfg.plus;
    const set = (el, hide) => {
      if (hide === (el.getAttribute("data-unbait-hide") === "remove")) return;
      injectStyleOnce();
      selfWrite(() => hide ? el.setAttribute("data-unbait-hide", "remove") : el.removeAttribute("data-unbait-hide"));
      if (hide) hiddenChasers.add(el); else hiddenChasers.delete(el);
    };
    document.querySelectorAll(".dre-item__chasers").forEach(box => {
      const links = [...box.querySelectorAll("a.dre-item__chaser")];
      let all = links.length > 0;
      links.forEach(a => { const h = on && a.matches(".dre-item__chaser--badge-premium"); set(a, h); if (!h) all = false; });
      set(box, on && all);
    });
  }

  // Grupper pr. side: [gruppen, dens kort]. Er alle kortene i en gruppe skjult, skjules gruppen også, så der ikke står
  // tomme rammer tilbage (updateGroups)
  const allerCarousels = (groups) => {
    // Hele video-karrusellen (med overskriften, fx »Fik du set?«), når alle dens kort er skjult
    document.querySelectorAll(ALLER_CAROUSEL).forEach(c => groups.push([c.closest(".dre-item") || c, c.querySelectorAll(".swiper-slide")]));
  };
  const SITE_GROUPS = {
    eb(groups) {
      document.querySelectorAll(".dre-group").forEach(g => groups.push([g, g.querySelectorAll(".dre-item")]));
      // Karrusellerne: hele blokken med overskrift – hele widgetten (den har en fast minimumshøjde), hvis den kun rummer
      // denne karrusel
      document.querySelectorAll(".horizontal-container").forEach(hc => {
        const w = hc.closest("[id^='svelte-list-']");
        const g = w && w.querySelectorAll(".horizontal-container").length === 1 ? w : hc;
        groups.push([g, hc.querySelectorAll("a.list-item")]);
      });
      // Hele videolisten i højre kolonne, når alle dens kort er skjult
      document.querySelectorAll(EB_VIDEO_LIST).forEach(v => groups.push([v, v.querySelectorAll("a.video-card")]));
    },
    bt(groups) {
      // BT's podcast-række: hele rækken med overskriften "PODCAST", når alle podcast-kort er skjult
      const rows = new Set([...document.querySelectorAll(BT_PODCAST)].map(a => a.closest(BT_PODCAST_ROW)).filter(Boolean));
      rows.forEach(r => groups.push([r, [...r.querySelectorAll(BT_PODCAST)].map(cardRoot)]));
    },
    seoghoer: allerCarousels,
    billedbladet: allerCarousels,
    dr(groups) {
      // DR: hele blokken "… lige nu"/"Seneste om …" med overskrift, når alle dens kort er skjult
      document.querySelectorAll(DR_MORE).forEach(b => groups.push([b, [...b.querySelectorAll("a.dre-teaser-title")].map(cardRoot)]));
    },
    jfm(groups) {
      // JFM-forsiderne: rækker (.splitblock) med kolonner, ét kort pr. blok. En tom kolonne skjules, og sidens
      // gitter (grid-auto-flow: column) lader de andre dele bredden. Er alle tomme, skjules rækken.
      // Kolonner med andet end kort (fx spil og widgets) bliver stående
      const cardsIn = (box) => [...box.querySelectorAll(JFM_CARD)];
      const onlyCards = (box) => [...box.querySelectorAll(".splitblock__column > .block")].every(b => b.querySelector(JFM_CARD));
      // Også den enkelte blok, så et kort i en kolonne med to ikke efterlader en tom halvdel
      document.querySelectorAll(".splitblock__column > .block").forEach(b => groups.push([b, cardsIn(b)]));
      document.querySelectorAll(".splitblock__grid > .splitblock__column").forEach(c =>
        groups.push([c, c.querySelectorAll(":scope > .block").length && onlyCards(c) ? cardsIn(c) : []]));
      document.querySelectorAll(".splitblock").forEach(r => groups.push([r, onlyCards(r) ? cardsIn(r) : []]));
      // Karrusellen (fx strimlen øverst på artikelsiderne): pladsen om et skjult kort skjules, så de andre rykker sammen,
      // og er alle kort skjult, hele karrusellen
      document.querySelectorAll(".carousel__item").forEach(i => groups.push([i, cardsIn(i)]));
      document.querySelectorAll(".carousel").forEach(c => groups.push([c, cardsIn(c)]));
    }
  };
  function updateGroups() {
    const groups = [];
    SITE_GROUPS[SITE]?.(groups);
    if (!groups.length && !hiddenGroups.size) return;
    groups.forEach(([g, items]) => {
      const all = items.length > 0 && [...items].every(i => i.getAttribute("data-unbait-hide") === "remove");
      if (all && !hiddenGroups.has(g)) { selfWrite(() => g.setAttribute("data-unbait-hide", "remove")); hiddenGroups.add(g); }
      else if (!all && hiddenGroups.has(g)) { selfWrite(() => g.removeAttribute("data-unbait-hide")); hiddenGroups.delete(g); }
    });
    syncCarouselSlides();
  }

  // JFM's karrusel-script tæller pladserne ([data-carousel-item]) til pilene og bladringen, også de skjulte, og regner
  // kun forfra, når vinduet skifter størrelse. Skjulte pladser mister derfor mærket, og der sendes en resize-besked
  // (bevidst valg; den når også sidens andre scripts). Karrusellen starter så forfra
  const unmarkedSlides = new Map();
  function syncCarouselSlides() {
    if (!JFM) return;
    const changed = new Set();
    document.querySelectorAll(".carousel__item[data-carousel-item]").forEach(i => {
      if (i.getAttribute("data-unbait-hide") !== "remove") return;
      unmarkedSlides.set(i, i.getAttribute("data-carousel-item"));
      selfWrite(() => i.removeAttribute("data-carousel-item"));
      changed.add(i.closest("[data-carousel]"));
    });
    for (const [i, v] of [...unmarkedSlides]) {
      if (!i.isConnected) { unmarkedSlides.delete(i); continue; }
      if (i.getAttribute("data-unbait-hide") === "remove") continue;
      selfWrite(() => i.setAttribute("data-carousel-item", v));
      unmarkedSlides.delete(i);
      changed.add(i.closest("[data-carousel]"));
    }
    changed.delete(null);
    if (!changed.size) return;
    // Uden transform starter scriptet forfra; ellers kunne en karrusel med færre kort stå for langt ude
    changed.forEach(c => { const t = c.querySelector("[data-carousel-container]"); if (t) selfWrite(() => { t.style.transform = ""; }); });
    window.dispatchEvent(new Event("resize"));
  }

  const JFM_CARD = "article.teaser, li.list__item";

  const isHiddenEl = (el) => !!el.closest("[data-unbait-hide]");

  // ---------------------------------------------------------------------
  // Original og omskrivning. De oprindelige noder gemmes og sættes tilbage,
  // så sidens egne eventlyttere bevares.
  // ---------------------------------------------------------------------
  function resetCard(el, restore) { selfWrite(() => resetCardInner(el, restore)); }
  function resetCardInner(el, restore) {
    const c = cards.get(el);
    if (c) {
      if (restore && c.nodes && c.showing === "ai") el.replaceChildren(...c.nodes);
      el.querySelector(".unbait-toggle")?.remove();
      unliftStale();
      if (c.jobId) chrome.runtime.sendMessage({ action: "cancelJob", jobId: c.jobId }).catch(() => {});   // opgaven kan være færdig
    }
    cards.delete(el);
    tracked.delete(el);
    excerptText.delete(el);   // Et uddrag fra den forrige artikel må ikke skjule den nye
    delete el.dataset.unbait;
  }

  const KEEP_SIZE_MAX = 28;   // px – til og med denne skrift skrumpes omskrivningen ikke
  function applyRewrite(el, text) { selfWrite(() => applyRewriteInner(el, text)); }
  function applyRewriteInner(el, text) {
    const c = cards.get(el);
    if (!c) return;
    if (!c.nodes) c.nodes = [...el.childNodes];
    inserted.set(el, text);

    // Find det element, der bærer teksten (største skrift) og kopier dets stil
    let src = el, maxFont = parseFloat(getComputedStyle(el).fontSize) || 16;
    el.querySelectorAll("*").forEach(n => {
      const ownText = [...n.childNodes].some(t => t.nodeType === 3 && t.textContent.trim());
      if (!ownText) return;
      const f = parseFloat(getComputedStyle(n).fontSize);
      if (f > maxFont || src === el) { maxFont = Math.max(f, maxFont); src = n; }
    });
    const cs = getComputedStyle(src);
    // Kortets størrelse bruges kun til at skrumpe store overskrifter; den måles kun dér (målingen kan tvinge browseren
    // til at beregne layoutet), og før teksten skiftes
    const rect = maxFont > KEEP_SIZE_MAX ? el.getBoundingClientRect() : null;
    const boxW = rect?.width || 0, boxH = rect?.height || 0;
    const copy = ["fontFamily", "fontWeight", "fontStyle", "fontStretch", "color", "textTransform",
      "letterSpacing", "textShadow", "webkitTextStrokeWidth", "webkitTextStrokeColor", "textAlign"];
    const saved = {};
    copy.forEach(p => saved[p] = cs[p]);
    const bgColor = cs.backgroundColor, bgImage = cs.backgroundImage;
    const hasBg = (bgColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(bgColor)) || (bgImage && bgImage !== "none");
    const pad = cs.padding;

    const span = document.createElement("span");
    span.className = "unbait-text";
    span.style.cssText = "display:block; line-height:1.1; white-space:normal; overflow-wrap:normal; word-break:normal; hyphens:manual;";
    copy.forEach(p => { if (saved[p]) span.style[p] = saved[p]; });
    // Sidste ord og AI-ikonet står i ét element uden linjeskift, så ikonet aldrig ender alene på en linje.
    // En pladsholder i ikonets bredde regnes med, når skriftstørrelsen tilpasses; ikonet erstatter den bagefter.
    const cut = text.lastIndexOf(" ");
    const tail = document.createElement("span");
    tail.className = "unbait-tail";
    tail.style.cssText = "white-space:nowrap";
    tail.textContent = cut >= 0 ? text.slice(cut + 1) : text;
    const slot = document.createElement("span");
    slot.className = "unbait-slot";
    slot.style.cssText = "display:inline-block;width:24px;height:1px";
    tail.appendChild(slot);
    const head = cut >= 0 ? text.slice(0, cut + 1) : "";
    if (hasBg && src !== el) {
      const inner = document.createElement("span");
      inner.append(head, tail); // altid som tekst, aldrig som HTML
      inner.style.backgroundColor = bgColor;
      if (bgImage && bgImage !== "none") inner.style.backgroundImage = bgImage;
      inner.style.padding = pad;
      inner.style.boxDecorationBreak = "clone";
      inner.style.webkitBoxDecorationBreak = "clone";
      span.appendChild(inner);
    } else {
      span.append(head, tail);
      // Er overskriften selv et inline-element med baggrund (fx titlen i Se og Hørs video-karruseller: gul
      // baggrund på et <span>), tegnes baggrunden kun om inline-indhold. En blok indeni gav tynde gule streger og tekst
      // uden baggrund – så her indsættes teksten inline
      if (hasBg && cs.display === "inline") span.style.display = "inline";
    }
    el.replaceChildren(span);
    c.span = span;
    c.anchor = tail;

    // Almindelige kort (skrift op til 28 px) beholder sidens skriftstørrelse og linjeafstand; bliver teksten længere,
    // bliver kortet højere. Kun store overskrifter, som siden selv tilpasser (fx EB's og B.T.'s topkort), skrumpes.
    if (maxFont <= KEEP_SIZE_MAX) { span.style.fontSize = maxFont + "px"; span.style.lineHeight = cs.lineHeight; return; }
    if (boxW < 20 || boxH < 10) return;
    span.style.width = boxW + "px";
    span.style.maxWidth = "100%";
    const fits = (px) => {
      span.style.fontSize = px + "px";
      return span.scrollWidth <= boxW + 1 && span.getBoundingClientRect().height <= boxH * 1.15;
    };
    let lo = 12, hi = Math.max(12, maxFont), best = lo;
    if (fits(hi)) best = hi;
    else for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) { best = mid; lo = mid; } else hi = mid;
    }
    span.style.fontSize = Math.floor(best) + "px";
  }

  // ---------------------------------------------------------------------
  // Skifteknap: unbAIt DK-ikonet (AI). Rødt = omskrevet, gråt = original. 18 px.
  // Kan bruges med tastatur (Tab, Enter, Mellemrum).
  // ---------------------------------------------------------------------
  const ICON_ON = chrome.runtime.getURL("icons/on-48.png");
  const ICON_OFF = chrome.runtime.getURL("icons/off-48.png");

  let styleEl = null;
  function injectStyleOnce() {
    if (styleEl?.isConnected) return;
    if (styleEl) { (document.head || document.documentElement).appendChild(styleEl); return; }   // fjernet af siden
    const st = styleEl = document.getElementById("unbait-style") || document.createElement("style");
    if (st.isConnected) return;
    st.id = "unbait-style";
    st.textContent = ".unbait-toggle:focus-visible{outline:2px solid #2563eb !important;outline-offset:2px !important;border-radius:4px !important}" +
      // Skjulte historier: fjernet helt, eller vist som en tynd linje, der kan klikkes frem
      "[data-unbait-hide='remove']{display:none !important}" +
      "[data-unbait-hide='dim']>:not(.unbait-ph){display:none !important}" +
      "[data-unbait-hide='dim']{min-height:0 !important;height:auto !important;aspect-ratio:auto !important;padding:0 !important;background:none !important;box-shadow:none !important;border:0 !important}" +
      ".unbait-ph{display:block !important;font:12px/1.4 system-ui,sans-serif !important;color:#6b7280 !important;background:#f3f4f6 !important;" +
      "border-radius:4px !important;padding:3px 8px !important;margin:2px 0 !important;cursor:pointer !important;text-align:left !important;" +
      "text-transform:none !important;letter-spacing:normal !important;font-style:normal !important;font-weight:400 !important}" +
      ".unbait-ph:focus-visible{outline:2px solid #2563eb !important}" +
      // Overskriftens lag løftet over kortets usynlige link (liftCovered): klik går igennem laget til linket, undtagen på ikonet
      "[data-unbait-lift]{z-index:2147483646 !important;pointer-events:none !important}[data-unbait-lift='static']{position:relative !important}" +
      "[data-unbait-lift] .unbait-toggle{pointer-events:auto !important}" +
      // Titlerne i EB's videoliste (højre kolonne) får 3 linjer i stedet for 2 (plads nok i
      // kortet): 14 px skrift og 18 px linjer, så 3 linjer og datoen kan være i kortets 81 px (billedets højde)
      (SITE === "eb" ? "#videoListRightcolumn a.video-card .video-clip-title{-webkit-line-clamp:3 !important;line-clamp:3 !important}" +
        // Er et kort fjernet fra en EB-række, centreres de andre, så hullet ikke står i den ene side. Kortene må ikke
        // blive bredere: EB beregner billede, skrift og løbende tekst til kortets faste bredde (bevidst valg).
        // Rækker med ét stort kort og små ved siden af (main-others) røres ikke (bevidst valg)
        ".dre-group:not(.dre-group--main-others)>.dre-group__content:has(>.dre-item[data-unbait-hide='remove']){justify-content:center !important}" : "");
    (document.head || document.documentElement).appendChild(st);
  }

  function setToggleState(btn, showing) {
    const img = btn.firstChild;
    // »Behold originalen« – ikonet står nedtonet, og højreklik (eller klik) giver »Omskriv alligevel«
    if (showing === "kept") {
      img.src = ICON_OFF; btn.style.setProperty("opacity", ".45", "important");
      btn.setAttribute("aria-pressed", "false"); btn.setAttribute("aria-haspopup", "menu");
      const label = "unbAIt DK: originalen beholdes";
      setToggleTitle(btn, label); btn.setAttribute("aria-label", label);
      return;
    }
    btn.style.removeProperty("opacity"); btn.setAttribute("aria-haspopup", "menu");
    img.src = showing === "ai" ? ICON_ON : ICON_OFF;
    btn.setAttribute("aria-pressed", showing === "ai" ? "true" : "false");
    const label = showing === "ai" ? "unbAIt DK: vis original overskrift" : "unbAIt DK: vis omskrevet overskrift";
    setToggleTitle(btn, label);
    btn.setAttribute("aria-label", label);
  }

  function createToggle(el) { selfWrite(() => createToggleInner(el)); }
  function createToggleInner(el) {
    injectStyleOnce();
    el.querySelector(".unbait-toggle")?.remove();
    const btn = document.createElement("span");
    btn.className = "unbait-toggle";
    btn.setAttribute("role", "button");
    btn.tabIndex = 0;
    btn.style.cssText = `
      display:inline-flex !important; align-items:center !important; justify-content:center !important;
      width:21px !important; height:21px !important; min-width:0 !important; max-width:none !important;   /* klikområde 21×21, ikonet stadig 18×18 */
      margin:0 0 0 3px !important; padding:0 !important; cursor:pointer; font-size:12px !important;
      line-height:1 !important; vertical-align:middle !important; background:none !important;
      position:relative !important; z-index:${ALTDK ? 1 : 2147483646} !important; float:none !important;   /* over sidens usynlige klik-lag (EB/B.T.) */
    `;
    // Alt.dk har intet klik-lag over kortene: ikonet må ikke ligge over sidehovedet og cookie-dialogen
    const img = document.createElement("img");
    img.alt = "";
    img.style.cssText = "width:18px !important;height:18px !important;max-width:none !important;min-width:0 !important;margin:0 !important;padding:0 !important;border:0 !important;display:block !important;position:static !important;object-fit:contain !important;pointer-events:none";
    btn.appendChild(img);
    setToggleState(btn, cards.get(el)?.kept ? "kept" : "ai");

    const toggle = (e) => {
      e.preventDefault();
      e.stopPropagation(); // knappen ligger ofte inde i et link
      flushPending();      // sidens ventende ændringer først – kortet kan være nulstillet af dem
      const c = cards.get(el);
      if (!c || !el.contains(btn)) return;
      if (c.kept || !c.rewritten) { openCardMenu(el, btn); return; }   // Intet at skifte til – menuen i stedet
      c.showing = c.showing === "ai" ? "original" : "ai";
      selfWrite(() => {
        if (c.showing === "ai") applyRewriteInner(el, c.rewritten);
        else el.replaceChildren(...c.nodes);
        placeToggle(c, el, btn);
        setToggleState(btn, c.showing);
      });
      btn.focus({ preventScroll: true });
    };
    btn.addEventListener("click", toggle);
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") toggle(e);
      // Menuen også fra tastaturet (menu-tasten eller Shift+F10)
      else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) { e.preventDefault(); e.stopPropagation(); openCardMenu(el, btn); }
    });
    // Højreklik på ikonet åbner unbAIt DK's lille menu (Prøv igen / Behold originalen / Omskriv alligevel)
    btn.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); openCardMenu(el, btn); });
    btn.addEventListener("mousedown", (e) => { hideTip(); if (e.button === 2) e.stopPropagation(); });
    // »Uddrag fra artiklen«: boksen ved musen eller tastaturets fokus. Ikke ved tryk med en finger: dér skifter et kort
    // tryk kun overskriften, og uddraget står i menuen (langt tryk -> »Vis resume«)
    btn.addEventListener("mouseenter", () => { if (lastPointer !== "touch") scheduleTip(el, btn); });
    btn.addEventListener("focus", () => { if (lastPointer !== "touch" || btn.matches(":focus-visible")) scheduleTip(el, btn); });
    btn.addEventListener("mouseleave", hideTip);
    btn.addEventListener("blur", hideTip);
    placeToggle(cards.get(el), el, btn);
    coverCheck.observe(btn);
  }

  // Ligger overskriften i et lag under kortets usynlige link (fx Y.dk og JP: tekst over billede), kan ikonet ikke
  // klikkes, uanset dets z-index. Når ikonet er synligt, tjekkes det; er det dækket af et link i samme kort, løftes
  // laget (barnet af det fælles forældreelement) over linket og gøres gennemsigtigt for klik, undtagen ikonet.
  const coverCheck = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      coverCheck.unobserve(en.target);
      requestAnimationFrame(() => liftCovered(en.target));
    }
  });
  const coverAt = (btn) => {
    const q = btn.getBoundingClientRect();
    if (!q.width || q.bottom < 0 || q.top > innerHeight || q.right < 0 || q.left > innerWidth) return null;
    const hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
    return hit && !btn.contains(hit) ? hit : null;
  };
  function liftCovered(btn) {
    const el = btn.isConnected ? btn.closest("[data-unbait]") : null;   // kortet kan være fjernet af siden
    const link = el ? coverAt(btn)?.closest("a[href]") : null;
    if (!link || link.contains(btn)) return;
    const card = cardRoot(el);
    let layer = btn;
    while (layer.parentElement && !layer.parentElement.contains(link)) layer = layer.parentElement;
    if (!card.contains(link) || !card.contains(layer) || layer === btn || layer.matches("[data-unbait-lift]")) return;
    selfWrite(() => { layer.dataset.unbaitLift = getComputedStyle(layer).position === "static" ? "static" : "1"; });
    if (coverAt(btn)) selfWrite(() => { delete layer.dataset.unbaitLift; });   // hjalp ikke: laget sættes tilbage
  }
  // Et løftet lag uden AI-ikon sættes tilbage (kortet er nulstillet, eller originalen beholdes uden omskrivning)
  function unliftStale() {
    document.querySelectorAll("[data-unbait-lift]:not(:has(.unbait-toggle))").forEach(n => { delete n.dataset.unbaitLift; });
  }
  // Ikonet sættes efter sidste ord (i stedet for pladsholderen) eller, ved originalen, sidst i overskriften
  function placeToggle(c, el, btn) {
    if (c.showing === "ai" && c.anchor && c.span?.contains(c.anchor)) {
      c.anchor.querySelector(".unbait-slot")?.remove();
      c.anchor.appendChild(btn);
      // Er det sidste ord og ikonet bredere end overskriften, må ikonet gå ned på næste linje (ellers stikker det ud
      // over kortet). Måles kun her, når ikonet sættes ind
      c.anchor.style.whiteSpace = "nowrap";
      if (c.anchor.getBoundingClientRect().right > c.span.getBoundingClientRect().right + 0.5) c.anchor.style.whiteSpace = "normal";
    } else (c.showing === "ai" && c.span ? c.span : el).appendChild(btn);
  }

  // ---------------------------------------------------------------------
  // Uddragets størrelse: højst EXCERPT_MAX tegn i alt; brødteksten fra strukturerede data højst BODY_MAX; er der allerede
  // ENOUGH tegn fra beskrivelserne, hentes ingen brødtekst
  const EXCERPT_MAX = 1500, BODY_MAX = 1200, ENOUGH = 600;
  const EXCERPT_LIM = { max: EXCERPT_MAX, body: BODY_MAX, enough: ENOUGH };
  // Til et AI-resume i eget kald: brødteksten hentes altid, op til SUMMARY_SOURCE_MAX tegn (shared.js)
  const SUMMARY_LIM = { max: SUMMARY_SOURCE_MAX, body: SUMMARY_SOURCE_MAX, enough: SUMMARY_SOURCE_MAX };
  // Artikel-uddrag: kun tekst, der med rimelig sikkerhed tilhører
  // den aktuelle artikel. Kan det ikke afgøres, bruges intet uddrag.
  // ---------------------------------------------------------------------
  function samePage(a, b) {
    const n = (u) => pagePath(u, location.href);   // samme regel som cache-nøglen i baggrunden
    // Samme domæne og samme artikelnummer er samme artikel, selv om teksten i adressen er ændret
    // (EB omdøber adresser: …/cigaretter-i-kufferterne/11326381 -> …/cigaretter-i-lufthavnen/11326381)
    const id = (u) => { try { const x = new URL(u, location.href); const m = x.pathname.match(/(?:\/|article)(\d{6,})(?:\.ece)?\/?$/);
      return m ? x.hostname.replace(/^www\./, "").toLowerCase() + "#" + m[1] : ""; } catch { return ""; } };
    return !!((n(a) && n(a) === n(b)) || (id(a) && id(a) === id(b)));
  }

  // Teksten i artiklens adresse, til brug når der intet uddrag er, eller uddraget er kort.
  // Fx …/krimi/taget-med-naesten-100.000-cigaretter-i-kufferterne/11326381 -> "taget med naesten 100.000 cigaretter i kufferterne"
  function urlText(url) {
    try {
      const segs = new URL(url).pathname.split("/").filter(Boolean).map(s => decodeURIComponent(s));
      for (let i = segs.length - 1; i >= 0; i--) {
        let s = segs[i].replace(/\.(ece|html?)$/i, "").replace(/^\d{4}-\d{2}-\d{2}-/, "");
        if (!/[a-zæøå]/i.test(s) || s.split("-").length < 3) continue;   // fx "11326381", "article11325528", "krimi"
        return s.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 150);
      }
    } catch {}
    return "";
  }

  const BODY_SELECTORS = {
    eb: ["[itemprop='articleBody']", ".article-bodytext", "[class*='article-body']", "[class*='bodytext']"],
    // De øvrige sider bruger GENERIC_BODY nedenfor
    bt: ["[itemprop='articleBody']", "[class*='ArticleBody']", "[class*='article-body']", "[class*='bodytext']"],
    tv2: ["[itemprop='articleBody']", ".tc_richcontent", "[class*='article__body']", "[class*='article-body']"],
    altdk: [".k5a-article .bodytext"]
  };
  const GENERIC_BODY = ["[itemprop='articleBody']", "[class*='article-body']", "[class*='ArticleBody']", "[class*='articleBody']",
    "[class*='article__body']", "[class*='bodytext']", "[class*='article-content']", "article"];
  // Se og Hør og Billed-Bladet deler brødteksten i flere .wysiwyg-blokke (mellem billeder og annoncer); alle bruges.
  // På en betalt artikel sender serveren kun den åbne indledning, medmindre brugeren selv har adgang.
  const BODY_ALL = { seoghoer: ".wysiwyg", billedbladet: ".wysiwyg" };
  const NOT_BODY = "aside, nav, footer, figure, figcaption, [class*='related'], [class*='relateret'], [class*='teaser'], [class*='Teaser'], [class*='recommend'], [class*='anbefal'], [class*='list'], [class*='paywall'], [class*='newsletter'], [class*='nyhedsbrev']";

  // Alt.dk: <body> (has-paywall) og på betalte artikler selve tekstblokken (teaserContent) rammes af NOT_BODY.
  // Her tæller kun elementer inde i tekstblokken; blokken er det, serveren sender uden adgang
  const notBody = (p, body) => { const nb = p.closest(NOT_BODY); return !!nb && (!ALTDK || (nb !== body && body.contains(nb))); };

  // En kort tekst, der kun henviser til en video (»Se hele videoen på … YouTube-kanal her«), siger intet om historien
  const VIDEO_REF = /^(se|klik|tryk|kig|find)\b[^.!?]{0,100}\b(video\w*|klip(pet)?|youtube\w*)\b/i;

  // finalUrl: adressen, serveren omdirigerede til (fx B.T.: …/fyrer-123 -> …/nu-er-det-besluttet-fyrer-123)
  // headline: kortets overskrift (artiklens titel sendes kun med, hvis den siger mere end den)
  // info: fyldes med artiklens type (meningsindlæg/leder og forfattere), se pageGenre
  // lim: uddragets størrelse (EXCERPT_LIM, eller SUMMARY_LIM til et resume)
  async function extractExcerpt(html, { articleUrl, finalUrl = "", headline = "", info = {}, lim = EXCERPT_LIM }) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    // Siden skal være den artikel, vi bad om (ikke fx en login- eller forside efter omdirigering)
    const canonLink = doc.querySelector("link[rel='canonical']")?.href;
    const ogUrl = doc.querySelector("meta[property='og:url']")?.content;
    let canonical = canonLink || ogUrl;
    // Omdirigeret af sidens egen server til en artikel på samme domæne, som siden selv oplyser som sin adresse:
    // så er det den rigtige artikel. En forside eller login-side godtages ikke (skal være markeret som artikel).
    if (finalUrl && canonical && !samePage(canonical, articleUrl) && samePage(canonical, finalUrl)) {
      try {
        const a = new URL(articleUrl, location.href), f = new URL(finalUrl, location.href);
        const isArticle = /^article$/i.test(doc.querySelector("meta[property='og:type']")?.content || "") ||
          [...doc.querySelectorAll('script[type="application/ld+json"]')].some(x => /"@type"\s*:\s*\[?\s*"(News|Report)?Article"/.test(x.textContent));
        if (f.hostname === a.hostname && f.pathname.replace(/\/+$/, "") !== "" && isArticle) articleUrl = f.href;
      } catch {}
    }
    if (canonical && !samePage(canonical, articleUrl)) {
      // TV 2's regionale artikler: canonical peger på et andet domæne (fx tvsyd.dk), men
      // og:url passer præcis med linket. Så er det den rigtige artikel.
      const host = (u) => { try { return new URL(u, location.href).hostname.replace(/^www\./, ""); } catch { return ""; } };
      if (canonLink && ogUrl && samePage(ogUrl, articleUrl) && host(canonLink) !== host(articleUrl)) canonical = ogUrl;
      else return "";
    }

    const parts = [];
    const add = (t) => {
      t = (t || "").replace(/\s+/g, " ").trim();
      if (t.length < 30) return;
      if (siteDescriptions().has(t)) return;   // mediets generelle beskrivelse er ikke et uddrag
      if (t.length <= 120 && VIDEO_REF.test(t)) return;
      if (/cookie|abonnement|log ind|annonce|del artiklen|læs også/i.test(t)) return;
      if (parts.some(p => p.includes(t) || t.includes(p))) return;
      parts.push(t);
    };

    // 1) Strukturerede data: kun Article/NewsArticle, der passer til adressen
    const articles = [];
    doc.querySelectorAll('script[type="application/ld+json"]').forEach(s => {
      try {
        const walk = (o) => {
          if (!o || typeof o !== "object") return;
          if (Array.isArray(o)) return o.forEach(walk);
          const types = [].concat(o["@type"] || []);
          if (types.some(t => /Article$/i.test(t))) articles.push(o);
          if (o["@graph"]) walk(o["@graph"]);
        };
        walk(JSON.parse(s.textContent));
      } catch {}
    });
    const idOf = (a) => {
      const u = a.url || a.mainEntityOfPage?.["@id"] || a.mainEntityOfPage || a["@id"];
      return typeof u === "string" && /^https?:|^\//.test(u) ? u : "";
    };
    // Objekter med en adresse bruges KUN, hvis adressen er den ønskede artikel (R01).
    // Et objekt uden adresse bruges kun, hvis det er det eneste, og siden selv (canonical) er bekræftet.
    const matching = articles.filter(a => idOf(a) && samePage(idOf(a), articleUrl));
    const anonymous = articles.filter(a => !idOf(a));
    const chosen = matching.length ? matching
      : (canonical && articles.length === 1 && anonymous.length === 1 ? anonymous : []);
    chosen.forEach(a => { add(a.description); if (a.articleBody) add(String(a.articleBody).slice(0, lim.body)); });
    info.genre = pageGenre(doc, chosen);

    // 2) Sidens beskrivelse – kun når siden bekræftet er artiklen
    if (canonical) add(doc.querySelector('meta[property="og:description"]')?.content);
    // EB's live-artikler har kun underrubrikken her (og:description er blot "Læs mere her")
    if (canonical) add(doc.querySelector('meta[name="description"]')?.content);

    // 3) Brødtekst fra artikelens egen tekstblok – ikke relaterede bokse
    if (parts.join(" ").length < lim.enough) {
      // JFM: teksten ligger ikke i sideskallen; den hentes separat (betalingsmuren respekteres i jfmAsyncBody)
      if (SITE === "jfm") {
        const jfm = await jfmAsyncBody(doc, articleUrl);
        for (const p of jfm.split("\n")) { if (parts.join(" ").length < lim.max) add(p); }
      }
      let bodies = BODY_ALL[SITE] ? [...doc.querySelectorAll(BODY_ALL[SITE])] : [];
      if (!bodies.length) {
        for (const sel of BODY_SELECTORS[SITE] || GENERIC_BODY) { const b = doc.querySelector(sel); if (b) { bodies = [b]; break; } }
      }
      for (const body of bodies) body.querySelectorAll("p").forEach(p => {
        if (notBody(p, body)) return;
        if (parts.join(" ").length < lim.max) add(p.textContent);
      });
    }
    // Intet uddrag (fx en videoartikel): artiklens egen titel, når den siger mere end kortets overskrift (fx et citat)
    if (!parts.length && canonical) {
      const title = (doc.querySelector("meta[property='og:title']")?.content || chosen.find(a => typeof a.headline === "string")?.headline || "")
        .replace(/\s+/g, " ").trim();
      const want = headlineKey(headline);
      if (title && want && !want.includes(headlineKey(title))) return "Artiklens titel: " + title.slice(0, EXCERPT_MAX);
    }
    return parts.join("\n").slice(0, lim.max);
  }

  // Forsidens egne beskrivelser = mediets generelle tekst ("Danmarks største nyhedssite …")
  let siteDesc = null;
  function siteDescriptions() {
    if (!siteDesc) siteDesc = new Set([...document.querySelectorAll('meta[property="og:description"], meta[name="description"]')]
      .map(m => (m.content || "").replace(/\s+/g, " ").trim()).filter(Boolean));
    return siteDesc;
  }

  // EB's podcast-links (/podcast/#/episode/<podcast>/<episode>): siden bygges først i browseren,
  // så den hentes ikke. Podcastens navn og episodens titel tages fra adressen.
  function podcastContext(url) {
    try {
      const u = new URL(url);
      if (!/^\/podcast\/?$/.test(u.pathname)) return null;
      const m = u.hash.match(/^#\/episode\/([^/]+)\/([^/?#]+)/);
      if (!m) return "";
      const words = (x) => decodeURIComponent(x).replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
      return `Podcast: ${words(m[1])}. Episode: ${words(m[2])}`;
    } catch { return null; }
  }

  // Mærkatet på kortet ("chok-sag", "nyt afsnit af 'redlight'") – på EB og
  // Se og Hør og Billed-Bladet, der er bygget på samme måde. "Lige nu" er ikke et mærkat.
  function cardLabel(el) {
    if (!DRE_SITE) return "";
    if (SITE === "eb" && el.closest(EB_LIST_ITEM + ", " + EB_VIDEO_CARD)) return "";   // Kategorien er ikke et mærkat
    const h = el.closest(".dre-item")?.querySelector(".dre-item__header .dre-repeat");
    const t = (h?.textContent || "").replace(/\s+/g, " ").trim();
    if (/^lige nu$/i.test(t)) return "";
    return t.length >= 2 && t.length <= 80 ? t : "";
  }

  function withTimeout(p, ms, fallback) {
    let t;
    return Promise.race([p, new Promise(r => { t = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(t));
  }

  // Se og Hørs liveblog bygges i browseren af Norkon Live Center, så indlægget står ikke i
  // sidens HTML. Linket (?p=lc-<id>) peger på et bestemt indlæg; kanal og tenant står i sidens
  // Nuxt-data som "livecenter","<kanal>","<tenant>". Indlægget hentes fra Norkons feed.
  const LC_FEED = "https://livecentercdn.norkon.net/BulletinFeed/";
  const LC_MAX_EARLIER = 3;
  function liveCenterPostId(url) {
    if (SITE !== "seoghoer") return "";
    try {
      const m = (new URL(url, location.href).searchParams.get("p") || "").match(/^lc-(\d+)$/);
      return m ? m[1] : "";
    } catch { return ""; }
  }
  function liveCenterChannel(html) {
    const m = (html || "").match(/"livecenter","(\d+)","([A-Za-z0-9_-]+)"/);
    return m ? { channel: m[1], tenant: m[2] } : null;
  }
  function liveCenterText(post) {
    const doc = new DOMParser().parseFromString(post?.content?.html || "", "text/html");
    doc.querySelectorAll("ncpost-content, script, style, blockquote, iframe").forEach(n => n.remove());
    const blocks = [...doc.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li")]
      .map(n => n.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
    const body = blocks.length ? blocks.join(" ") : (doc.body?.textContent || "").replace(/\s+/g, " ").trim();
    const title = String(post?.title || "").replace(/\s+/g, " ").trim();
    return [title, body].filter(Boolean).join("\n").slice(0, 1500);
  }
  async function fetchJson(url, ms) {
    try { const { res, raw } = await fetchWithTimeout(url, { credentials: "omit" }, ms); return res.ok ? JSON.parse(raw) : null; }
    catch { return null; }
  }
  async function liveCenterContext(html, postId) {
    const lc = liveCenterChannel(html);
    if (!lc) return "";
    const base = LC_FEED + encodeURIComponent(lc.tenant) + "/" + encodeURIComponent(lc.channel) + "/";
    let data = await fetchJson(base + "Initial/", FEED_TIMEOUT_MS);
    for (let i = 0; data && data.success !== false; i++) {
      const res = data.result || {};
      const posts = [].concat(res.addedOrChanged || [], res.bulletins || []);
      const hit = posts.find(p => String(p?.id) === postId);
      if (hit) return liveCenterText(hit);
      const ids = posts.map(p => Number(p?.id)).filter(n => n > 0);
      // Indlæggene kommer nyeste først; er det ønskede nyere end det ældste hentede, findes det ikke
      if (!res.hasMore || !ids.length || i >= LC_MAX_EARLIER || Number(postId) > Math.min(...ids)) return "";
      data = await fetchJson(base + "EarlierObj/" + Math.min(...ids) + "/", FEED_TIMEOUT_MS);
    }
    return "";
  }

  // En reel på Se og Hør og Billed-Bladet har ingen tekst i sidens HTML (siden bygges i browseren). Titel og
  // beskrivelse hentes fra JW Players åbne feed (Access-Control-Allow-Origin: *). Krediteringen sidst i beskrivelsen
  // (»Journalist: … / Foto: …«) tages ikke med. Uden beskrivelse: intet uddrag, og reelen sendes ikke til AI'en (runJob).
  // På B.T. er titlen alene nok (REEL_TITLE_ONLY); uden titel sendes reelen heller ikke
  const JW_MEDIA = "https://cdn.jwplayer.com/v2/media/";
  // Også stavefejl og flere roller før kolon, set i rigtige beskrivelser (»Jounalist: …«, »Journalist & video: …«,
  // »Journalist/Video: …«)
  const REEL_CREDIT = /^\s*(jou?r?n?alist\w*|foto\w*|redigering|klip|kamera|producer|produktion|tilrettelæggelse|video|vært\w*|lyd)\b[^:\n]{0,40}:/i;
  function reelText(media, id) {
    const it = media?.playlist?.[0];
    if (!it || it.mediaid !== id) return "";
    const lines = String(it.description || "").split(/\r?\n/);
    const cut = lines.findIndex(l => REEL_CREDIT.test(l));
    const desc = (cut < 0 ? lines : lines.slice(0, cut)).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
    const title = String(it.title || media.title || "").replace(/\s+/g, " ").trim();
    if (!desc && !(REEL_TITLE_ONLY && title)) return "";
    return [title, desc].filter(Boolean).join("\n").slice(0, EXCERPT_MAX);
  }
  async function reelContext(id) {
    return reelText(await fetchJson(JW_MEDIA + encodeURIComponent(id), FEED_TIMEOUT_MS), id);
  }

  // TV 2's live-sider: uddraget er altid et bestemt indlæg eller liveblog'ens sammendrag – aldrig liveblog'ens faste
  // beskrivelse (og:description, fx »TV 2 serverer et kort og præcist overblik …«), som TV 2 også giver på ?entry=-sider.
  // Gælder live-sider på alle *.tv2.dk (nyheder., sport., underholdning., vejr. …)
  const TV2_LIVE = /^https?:\/\/(?!play\.)([a-z0-9-]+\.)?tv2\.dk\/live\//i;
  const tv2Doc = (html) => new DOMParser().parseFromString(html, "text/html");
  const tv2Canonical = (doc) => doc.querySelector("link[rel='canonical']")?.href || doc.querySelector("meta[property='og:url']")?.content || "";
  // Et indlægs tekst: afsnittene i indlæggets tekstblok, højst 1.500 tegn. Uden tekst (fx kun en video): intet uddrag
  function tv2PostText(post) {
    const body = post.querySelector(".tc_post__body__post .tc_richcontent");
    if (!body) return "";
    const ps = [...body.querySelectorAll("p, li:not(:has(p))")].map(p => p.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
    return (ps.length ? ps.join("\n") : body.textContent.replace(/\s+/g, " ").trim()).slice(0, EXCERPT_MAX);
  }

  // Liveblogs uden ?entry= (fx forsidens kort, der linker til hele »Kort nyt«): indlægget findes ud fra
  // overskriften. Store og små bogstaver, mellemrum, anførselstegn og afsluttende tegn tæller ikke. Sammenligningen
  // (headlineKey) står i shared.js
  function tv2LivePost(html, articleUrl, headline) {
    const want = headlineKey(headline);
    if (!want) return "";
    const doc = tv2Doc(html);
    // Siden skal være den liveblog, kortet linker til
    const canonical = tv2Canonical(doc);
    if (!canonical || !samePage(canonical, articleUrl)) return "";
    for (const post of doc.querySelectorAll("article.tc_post")) {
      const title = post.querySelector(".tc_post__body__title");
      if (title && headlineKey(title.textContent) === want) return tv2PostText(post);
    }
    // Er liveblog'ens egen titel (og:title, <title> eller JSON-LD headline) kortets overskrift, er kortet hele
    // liveblog'en (en selvstændig live-artikel, eller en liveblog, hvis rubrik TV 2 skifter undervejs). Så bruges
    // liveblog'ens sammendrag (»Hvad sker der? …«) – ikke og:description, som på løbende liveblogs er den faste tekst
    // (»Følg den seneste udvikling fra … finansielle markeder her.«). »Kort nyt« har titlen »Kort nyt«
    const titles = [doc.querySelector("meta[property='og:title']")?.content || "", doc.querySelector("title")?.textContent || ""];
    const ld = [];
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try { const j = JSON.parse(s.textContent); for (const x of [].concat(j)) if (x && x.headline) { titles.push(String(x.headline)); ld.push(x); } } catch {}
    }
    const same = titles.some(t => headlineKey(t) === want || headlineKey(t.replace(/\s*[|–-]\s*TV ?2.*$/i, "")) === want);
    if (!same) return "";
    const lines = (el) => [...el.querySelectorAll("p, li:not(:has(p))")].map(p => p.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
    const summary = doc.querySelector(".tc_liveblog__body__summary");
    let out = summary ? lines(summary) : [];
    if (!out.length) {
      // Sammendraget i de strukturerede data (HTML i description)
      const d = ld.map(x => x.description).find(x => typeof x === "string" && x.trim());
      if (d) { const b = tv2Doc(d).body; out = lines(b); if (!out.length) out = [b.textContent.replace(/\s+/g, " ").trim()]; }
    }
    return out.filter(Boolean).join("\n").slice(0, EXCERPT_MAX);
  }

  // Liveindlæg med ?entry=<id>: TV 2 svarer med indlæggets egen adresse under samme liveblog
  // (…/<liveblog>/<indlæg>?entry=<id>), og indlægget står i siden som article.tc_post med id = <id>
  function tv2EntryPost(html, articleUrl) {
    const doc = tv2Doc(html);
    let entry = "";
    try {
      const a = new URL(articleUrl, location.href), c = new URL(tv2Canonical(doc), location.href);
      entry = a.searchParams.get("entry") || "";
      const ap = a.pathname.replace(/\/+$/, "");
      if (!entry || c.searchParams.get("entry") !== entry || c.hostname !== a.hostname || !(c.pathname === ap || c.pathname.startsWith(ap + "/"))) return "";
    } catch { return ""; }
    const post = [...doc.querySelectorAll("article.tc_post")].find(p => p.id === entry);
    return post ? tv2PostText(post) : "";
  }

  // Artikel på samme domæne som siden hentes direkte (højst ARTICLE_TIMEOUT_MS, højst ARTICLE_MAX_CHARS tegn efter
  // trimHtml); finalUrl = adressen efter en omdirigering. Fejler hentningen, kastes fejlen videre (fetchWithTimeout i
  // shared.js). keepScripts: Se og Hørs liveblog skal bruge sidens Nuxt-data, som står i et script
  async function fetchSameOrigin(url, keepScripts = false) {
    const { res, raw } = await fetchWithTimeout(url, { credentials: "include" }, ARTICLE_TIMEOUT_MS);
    if (!res.ok) return { html: "", finalUrl: "" };
    return { html: (keepScripts ? raw : trimHtml(raw)).slice(0, ARTICLE_MAX_CHARS), finalUrl: res.redirected ? res.url : "" };
  }

  // Artiklens HTML ({ html, finalUrl }): samme domæne hentes direkte, et andet via baggrunden (som kun tillader de sider,
  // udvidelsen kender). Huskes et par minutter pr. adresse, så samme artikel i flere kort (fx topkort og »Mest læste«)
  // og et resume bagefter kun giver én hentning. En mislykket hentning huskes ikke
  const HTML_MEMO_MS = 5 * 60000, HTML_MEMO_MAX = 60;
  const htmlMemo = new Map();   // adresse -> { at, p }
  function loadArticle(url) {
    const now = Date.now(), hit = htmlMemo.get(url);
    if (hit && now - hit.at < HTML_MEMO_MS) return hit.p;
    const entry = { at: now };
    const forget = () => { if (htmlMemo.get(url) === entry) htmlMemo.delete(url); };
    entry.p = (new URL(url, location.href).origin === location.origin ? fetchSameOrigin(url)
      : withTimeout(chrome.runtime.sendMessage({ action: "fetchArticle", url }), ARTICLE_MSG_TIMEOUT_MS, null)
        .then(r => ({ html: r?.html || "", finalUrl: r?.finalUrl || "" })))
      .then(r => { if (!r.html) forget(); return r; }, (e) => { forget(); throw e; });
    htmlMemo.delete(url); htmlMemo.set(url, entry);
    setTimeout(forget, HTML_MEMO_MS);   // ellers blev HTML'en liggende i hukommelsen, så længe fanen er åben
    if (htmlMemo.size > HTML_MEMO_MAX) htmlMemo.delete(htmlMemo.keys().next().value);   // den ældste
    return entry.p;
  }
  // Kun HTML'en (uden finalUrl)
  async function fetchHtml(url) { return (await loadArticle(url)).html; }

  // JFM-medier: brødteksten står ikke i sideskallen (.article__parts er tom). Zephr henter den efter
  // indlæsningen fra data-load-async-url. Vi henter den KUN, når siden selv oplyser, at artiklen er
  // gratis (isPaidArticle tom) eller brugeren har adgang (isAccessGranted "true") – aldrig bag en
  // betalingsmur, brugeren ikke selv kan læse.
  async function jfmAsyncBody(doc, articleUrl) {
    const path = doc.querySelector("article[data-load-async-url]")?.getAttribute("data-load-async-url");
    if (!path) return "";
    let gate = {};
    try { gate = JSON.parse(doc.querySelector(".article-paywall")?.dataset.zephrCustomData || "{}"); } catch {}
    if (gate.isPaidArticle !== "" && gate.isAccessGranted !== "true") return "";
    const html = await fetchHtml(new URL(path, articleUrl).href);
    if (!html) return "";
    const frag = new DOMParser().parseFromString(html, "text/html");
    const out = [];
    // Svaret ER selve artiklen (teksten ligger i .article__text inde i Zephrs .article-paywall-wrapper),
    // så her udelukkes kun figurer, reklamer og relaterede bokse – IKKE paywall-wrapperen som i NOT_BODY.
    const SKIP = "figure, figcaption, [class*='related'], [class*='relateret'], [class*='teaser'], [class*='Teaser'], [class*='recommend'], [class*='anbefal'], [class*='newsletter'], [class*='nyhedsbrev'], .adblock, .share";
    frag.querySelectorAll(".article__text p, .article__body p").forEach(p => {
      if (p.closest(SKIP)) return;
      const t = p.textContent.replace(/\s+/g, " ").trim();
      if (t.length >= 30) out.push(t);
    });
    return out.join("\n");
  }

  // ---------------------------------------------------------------------
  // Meningsindlæg og ledere: AI'en får at vide, at overskriften er skribentens (eller avisens) egen holdning,
  // så et krav i overskriften (»… – så skriv det ind i loven«) ikke lægges i munden på den, der omtales.
  // Genkendes på adressen eller artiklens egne data. Genre: { kind: "opinion"|"leader"|null, by: forfatterne }
  // ---------------------------------------------------------------------
  const JFM_HOSTS = (UNBAIT_SITES.find(x => x.id === "jfm")?.matches || []).map(m => m.replace(/^\*:\/\/\*\.|\/\*$/g, ""));
  const isJfmHost = (h) => JFM_HOSTS.some(d => h === d || h.endsWith("." + d));
  // [værtsnavn, sti for meningsindlæg, sti for ledere]
  const OPINION_URLS = [
    [hostRe("bt.dk"), /^\/debat\//, /^\/debat\/bt-mener/],
    [hostRe("ekstrabladet.dk"), /^\/nyheder\/lederen\//, /^\/nyheder\/lederen\//],
    [H_POL, /^\/debat\/(ledere|kroniken|klummer|debatindlaeg|samtaler)\//i, /^\/debat\/ledere\//i],
    [H_BER, /^\/(synspunkter|kronikker|ledere|kommentarer)\//, /^\/ledere\//],
    [H_JP, /^\/debat\/(leder|breve|kronik|kommentar)\//, /^\/debat\/leder\//]
  ];
  function urlGenre(url) {
    try {
      const u = new URL(url, location.href), h = u.hostname.replace(/^www\./, "");
      if (isJfmHost(h)) return /^\/(debat|debatgl)\//.test(u.pathname) ? { kind: "opinion" } : null;
      const r = OPINION_URLS.find(([hr, op]) => hr.test(h) && op.test(u.pathname));
      return r ? { kind: r[2].test(u.pathname) ? "leader" : "opinion" } : null;
    } catch { return null; }
  }
  const OPINION_SECTION = /^(opinion|debat|debatindlæg|kommentar|kommentarer|kronik|kronikker|klumme|klummer|synspunkter|læserbrev|læserbreve)$/i;
  const LEADER_SECTION = /^(leder|ledere|lederen)$/i;
  // Artiklens egne data: JSON-LD-typen OpinionNewsArticle, sektionen (Berlingske, JP), JFM's emner (»leder«)
  // og Y.dk's mærke »opinion« over overskriften. Forfatterne fra JSON-LD eller meta-felterne, uden e-mailadresser.
  function pageGenre(doc, chosen) {
    const metas = (sel) => [...doc.querySelectorAll(sel)].map(m => (m.content || "").trim()).filter(Boolean);
    const section = metas('meta[property="article:section"]')[0] || "";
    let terms = "";
    try { terms = JSON.parse(doc.querySelector(".article-paywall")?.dataset.zephrCustomData || "{}").terms || ""; } catch {}
    const h1 = doc.querySelector("h1");
    let yOpinion = false;
    for (let n = h1?.parentElement, i = 0; n && i < 3 && YDK; n = n.parentElement, i++)
      if ([...n.querySelectorAll("span")].some(s => s.textContent.trim().toLowerCase() === "opinion")) { yOpinion = true; break; }
    const typed = chosen.some(a => [].concat(a["@type"] || []).some(t => /^OpinionNewsArticle$/i.test(t)));
    const leader = LEADER_SECTION.test(section) || /(^|,)leder(,|$)/.test(terms);
    const opinion = typed || yOpinion || OPINION_SECTION.test(section);
    const names = chosen.flatMap(a => [].concat(a.author || [])).map(x => typeof x === "string" ? x : x?.name || "");
    const by = (names.some(Boolean) ? names : [...metas('meta[property="article:author"]'), ...metas('meta[name="author"]')])
      .map(x => String(x).replace(/\S+@\S+/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    // Forfatterne gemmes også, når kun adressen viser, at det er et meningsindlæg (fx B.T.)
    return { kind: leader ? "leader" : opinion ? "opinion" : null, by: [...new Set(by)].join(" og ").slice(0, 200) };
  }
  // Siger artiklen eller adressen leder, er det en leder (Berlingskes ledere har sektionen »Opinion«);
  // forfatterne står kun i artiklen
  function mergeGenre(page, url) {
    const kinds = [page?.kind, url?.kind];
    const kind = kinds.includes("leader") ? "leader" : kinds.includes("opinion") ? "opinion" : null;
    return kind ? { kind, by: page?.by || "" } : null;
  }
  // Linjen til AI'en (tom, når artiklen ikke er et meningsindlæg)
  function genreLine(g) {
    if (!g) return "";
    // Instruktionen står her og ikke i prompten, så den kun koster tokens ved meningsindlæg og ledere (bevidst valg).
    // »Leder« nævnes ikke som eksempel ved meningsindlæg: små modeller kopierer eksempler bogstaveligt
    if (g.kind === "leader") return "Leder: avisens egen holdning. Skriv avisens hovedpåstand som avisens holdning.";
    return (g.by ? "Meningsindlæg af " + g.by + "." : "Meningsindlæg.") + " Overskriften er skribentens holdning eller krav." +
      " Skriv skribentens hovedpåstand, og tilskriv den skribenten eller dennes organisation." +
      " Læg aldrig skribentens krav i munden på den, der omtales.";
  }

  async function getContext(url, headline = "", info = {}, lim = EXCERPT_LIM) {
    if (!url) return "";
    const pod = podcastContext(url);
    if (pod !== null) return pod;
    const reel = jwReelId(url);
    if (reel) return await reelContext(reel);
    const lcPost = liveCenterPostId(url);
    if (lcPost) {
      try {
        if (new URL(url, location.href).origin !== location.origin) return "";
        const { html } = await fetchSameOrigin(url, true);
        return await liveCenterContext(html, lcPost);   // ingen generisk liveblog-tekst
      } catch { return ""; }
    }
    // TV 2's live-sider på alle *.tv2.dk: et bestemt indlæg (?entry=) eller hele liveblog'en
    const tv2Live = TV2_LIVE.test(url);
    const tv2Entry = tv2Live && (() => { try { return new URL(url).searchParams.has("entry"); } catch { return false; } })();
    // Video- og live-sider uden tekst: kun hele led i stien (/video, /live?…), så fx /live-musik-… ikke rammes.
    // /tv/ er ikke med: Billed-Bladets TV-sektion (/kendte/danmark/tv/…) er almindelige artikler
    if (!tv2Live && /\/(live|video|play)(\/|$|[?#])|play\.tv2\.dk/i.test(url)) return "";
    try {
      const { html, finalUrl } = await loadArticle(url);
      if (!html) return "";
      return tv2Entry ? tv2EntryPost(html, url) : tv2Live ? tv2LivePost(html, url, headline) : await extractExcerpt(html, { articleUrl: url, finalUrl, headline, info, lim });
    } catch { return ""; }
  }

  // ---------------------------------------------------------------------
  // Kø: kun synlige (eller næsten synlige) overskrifter, 4 ad gangen
  // ---------------------------------------------------------------------
  const pending = [];
  let running = 0;
  const MAX_PARALLEL = 4;

  function updateStatus() {
    if (!enabled) return;
    const left = pending.length + running;
    let msg = `Omskrevet ${processedCount}`;
    if (left) msg += ` · ${left} i kø`;
    if (hiddenRoots.size) msg += ` · ${hiddenRoots.size} skjult`;
    if (failCount) msg += ` · ${failCount} fejl`;
    showStatus(msg, { error: failCount > 0 && processedCount === 0, detail: failCount ? lastError : "" });
  }

  function distanceToViewport(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return 1e9;
    if (r.bottom < 0) return -r.bottom + 2000;
    if (r.top > innerHeight) return r.top - innerHeight;
    return -1;
  }

  function alive(job) {
    // Opgaven gælder stadig: samme runde, tændt, elementet findes, og det er samme artikel
    const c = cards.get(job.el);
    if (!(enabled && job.runId === runId && job.el.isConnected && c && c.jobToken === job.token)) return false;
    if (isHiddenEl(job.el)) return false;   // skjult historie: ingen AI-kald
    if (findArticleUrl(job.el) !== job.url) return false;
    return c.showing === "ai"
      ? !!c.span && job.el.contains(c.span) && c.span.textContent === c.rewritten
      : cleanText(job.el) === c.origText;
  }

  // En opgave, der er droppet, mens kortet kortvarigt var taget ud af siden: kortet glemmes, så næste scanning finder
  // det igen. Skjulte og genbrugte kort klares af unhideRoot og checkReuse
  function dropJob(job) {
    const c = cards.get(job.el);
    if (!enabled || job.runId !== runId || c?.jobToken !== job.token || c.showing === "ai" || isHiddenEl(job.el)) return;
    resetCard(job.el, false);
    scheduleScan();
  }

  function later(fn, ms) {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
  }

  // Køen tages i rækkefølge efter afstand til skærmen. Afstanden måles kun igen, når siden er rullet; ellers måles kun nye
  // opgaver (getBoundingClientRect kan tvinge browseren til at beregne layoutet, og pump kører efter hver færdig opgave)
  function pump() {
    if (!enabled || running >= MAX_PARALLEL || !pending.length) return;
    const y = window.scrollY;
    for (const job of pending) if (job.distY !== y) { job.dist = distanceToViewport(job.el); job.distY = y; }
    pending.sort((a, b) => a.dist - b.dist);
    while (enabled && running < MAX_PARALLEL && pending.length) {
      const job = pending.shift();
      if (!alive(job)) { dropJob(job); continue; }
      running++;
      runJob(job).finally(() => { running--; updateStatus(); pump(); });
    }
  }

  // ---------------------------------------------------------------------
  // Menuen på AI-ikonet (højreklik). Ligger i sin egen shadow DOM, så sidens stil ikke rammer den.
  // »Prøv igen« og »Omskriv alligevel« laver et nyt AI-kald uden om den gemte omskrivning og opdaterer alle
  // kort med samme historie. »Behold originalen« huskes i baggrunden; ikonet står så nedtonet.
  // ---------------------------------------------------------------------
  let menuHost = null;
  const MENU_CSS = `:host{all:initial}.m{position:fixed;z-index:2147483647;min-width:210px;padding:6px;background:#0F1116;border:1px solid rgba(255,255,255,.12);border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.35);font:14px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#E6E9EF;text-align:left}
button{display:block;width:100%;text-align:left;padding:8px 10px;border:0;border-radius:8px;background:none;color:#E6E9EF;cursor:pointer;font:inherit;margin:0}
button:hover,button:focus-visible{background:rgba(255,255,255,.08);outline:none}small{display:block;color:#8A93A3;font-size:12px;margin-top:2px}`;
  function closeCardMenu() { menuHost?.remove(); menuHost = null; }
  // Seneste pegeredskab ("mouse", "touch" eller "pen") fra Pointer Events; afgør, om ikonet viser uddraget ved berøring
  let lastPointer = "";
  for (const ev of ["pointerover", "pointerdown"]) document.addEventListener(ev, (e) => { lastPointer = e.pointerType || ""; }, { capture: true, passive: true });
  function openCardMenu(el, btn) {
    closeCardMenu();
    hideTip();   // også en boks, der venter på at blive vist (langt tryk giver først fokus, så menuen)
    const c = cards.get(el);
    if (!c) return;
    const items = c.kept ? [["again", "Omskriv alligevel", "Ny omskrivning af artiklen"]]
      : [["retry", "Prøv igen", "Ny omskrivning – nyt AI-kald"], ["keep", "Behold originalen", "Omskriv ikke denne artikel igen"]];
    if (summaryMode !== "off") items.unshift(["summary", "Vis resume", summaryMode === "excerpt" ? "Uddrag fra artiklen" : "AI-resume af artiklen"]);
    menuHost = document.createElement("unbait-menu");
    const root = menuHost.attachShadow({ mode: "open" });
    const st = document.createElement("style"); st.textContent = MENU_CSS;
    const m = document.createElement("div"); m.className = "m"; m.setAttribute("role", "menu");
    for (const [a, t, sub] of items) {
      const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem"); b.dataset.a = a;
      b.append(t); const sm = document.createElement("small"); sm.textContent = sub; b.append(sm);
      b.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation(); closeCardMenu();
        if (a === "summary") { openSummary(el, btn); return; }   // modal-vinduet tager fokus
        cardAction(a, el); btn.focus({ preventScroll: true });
      });
      m.append(b);
    }
    m.addEventListener("keydown", (e) => {
      const bs = [...m.querySelectorAll("button")], i = bs.indexOf(root.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); bs[(i + (e.key === "ArrowDown" ? 1 : bs.length - 1)) % bs.length].focus(); }
      else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeCardMenu(); btn.focus({ preventScroll: true }); }
      e.stopPropagation();
    });
    for (const ev of ["click", "mousedown", "pointerdown", "contextmenu"]) m.addEventListener(ev, (e) => e.stopPropagation());
    root.append(st, m);
    selfWrite(() => document.documentElement.appendChild(menuHost));
    const r = btn.getBoundingClientRect(), w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
    m.style.top = (r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6) + "px";
    m.querySelector("button")?.focus({ preventScroll: true });
  }
  addEventListener("pointerdown", (e) => { if (menuHost && !e.composedPath().includes(menuHost)) closeCardMenu(); }, true);
  addEventListener("scroll", () => { closeCardMenu(); hideTip(); }, true);
  addEventListener("resize", () => { closeCardMenu(); hideTip(); });
  addEventListener("keydown", (e) => { if (menuHost && e.key === "Escape") closeCardMenu(); }, true);

  // ---------------------------------------------------------------------
  // Resume: når musen har hvilet på AI-ikonet i et sekund (eller ikonet har fokus), vises uddraget eller AI-resumeet
  // i en boks. »Vis resume« i ikonets menu åbner modal-vinduet med det samme. AI-resumeet kommer fra samme kald som
  // overskriften eller fra et eget kald (når det mangler). Begge ligger i en shadow root, så siden ikke påvirker dem
  // ---------------------------------------------------------------------
  let summaryMode = "excerpt";
  async function loadSummaryMode() {
    try { summaryMode = summaryModeOf((await SETTINGS_STORE.get({ summaryMode: "excerpt" })).summaryMode); }
    catch {}
  }
  // Boksen erstatter Chromes egen tekst ved ikonet (aria-label bliver stående)
  function setToggleTitle(btn, label) { btn.title = summaryMode === "off" ? label : ""; }
  function applySummaryMode() {
    hideTip(); closeSummary();
    document.querySelectorAll(".unbait-toggle").forEach(b => setToggleTitle(b, b.getAttribute("aria-label") || ""));
  }

  const POP_CSS = `:host{all:initial}
.box{position:fixed;z-index:2147483647;background:#0F1116;border:1px solid rgba(255,255,255,.12);box-shadow:0 8px 24px rgba(0,0,0,.35);font:13.5px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#E6E9EF;text-align:left;box-sizing:border-box}
.tip{width:320px;max-width:calc(100vw - 16px);padding:12px 14px;border-radius:12px;pointer-events:none}
.k{font-size:12px;font-weight:600;color:#8A93A3}.tip p{margin:6px 0 0}.tip .load{min-height:0}
.tip .note{margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,.08)}.note{font-size:11.5px;color:#E6E9EF;opacity:.6}
.veil{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
.dlg{position:relative;width:440px;max-width:100%;max-height:calc(100vh - 32px);overflow:auto;padding:16px 18px;border-radius:16px;font-size:14px;line-height:1.5;box-shadow:0 20px 50px rgba(0,0,0,.45)}
.mh{display:flex;align-items:center;justify-content:space-between;gap:12px}.mt{font-weight:700;font-size:15px;margin:0}
.mx{width:28px;height:28px;flex:none;border-radius:50%;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:#C6CAD1;font:16px/1 system-ui,sans-serif;cursor:pointer;padding:0}
.mx:hover,.mx:focus-visible{background:rgba(255,255,255,.12);outline:none}
.mo{font-size:12.5px;color:#8A93A3;margin-top:6px;padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,.08)}
.body{margin:12px 0 14px;white-space:pre-line}.load{color:#8A93A3;display:flex;align-items:center;gap:8px;min-height:60px}
.spin{width:12px;height:12px;flex:none;border-radius:50%;border:2px solid #3A3F4A;border-top-color:#7DB0FF;animation:sp 1s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.spin{animation:none}}
.mf{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:12px;color:#8A93A3;border-top:1px solid rgba(255,255,255,.08);padding-top:10px}
.mf a{color:#7DB0FF;text-decoration:none;white-space:nowrap}.mf a:hover,.mf a:focus-visible{text-decoration:underline;outline:none}`;
  const AI_NOTE = "AI-tekst kan indeholde fejl — tjek den fulde artikel";
  const NO_SOURCE = "Der er ingen tekst fra artiklen at lave et resume af.";
  const TIP_DELAY = 1000;   // musen skal hvile på ikonet så længe; ved C koster boksen et AI-kald første gang
  const TIP_MAX = 320;   // boksen viser højst så mange tegn af uddraget (hele står i modal-vinduet)
  const NO_EXCERPT = "Der er intet uddrag fra artiklen.";
  function popHost(tag) {
    const host = document.createElement(tag), root = host.attachShadow({ mode: "open" });
    const st = document.createElement("style"); st.textContent = POP_CSS;
    root.append(st);
    // Klik og taster i boksen må ikke nå siden (fx kortets link)
    for (const ev of ["click", "mousedown", "pointerdown", "contextmenu", "keydown"]) host.addEventListener(ev, (e) => e.stopPropagation());
    return { host, root };
  }
  const elm = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };

  // Uddraget: det, der blev hentet til overskriften; er overskriften taget fra cachen, hentes det nu (uden AI-kald)
  function excerptOf(c) {
    if (c.excerpt !== undefined) return Promise.resolve(c.excerpt);
    if (!c.excerptP) c.excerptP = cardContext(c)
      .then(t => { c.excerpt = t || ""; return c.excerpt; }).finally(() => { c.excerptP = null; });
    return c.excerptP;
  }

  let tipHost = null, tipTimer = null, tipFor = null;
  function hideTip() { clearTimeout(tipTimer); tipTimer = null; tipFor = null; tipHost?.remove(); tipHost = null; }
  function scheduleTip(el, btn) {
    if (summaryMode === "off" || menuHost || summaryHost) return;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => showTip(el, btn), TIP_DELAY);
  }
  function showTip(el, btn) {
    const c = cards.get(el);
    if (!c || !btn.isConnected || !enabled || menuHost) return;   // aldrig oven på menuen
    hideTip();
    tipFor = btn;
    const { host, root } = popHost("unbait-tip");
    const ai = summaryMode !== "excerpt";
    const box = elm("div", "box tip"), p = elm("p", "load");
    p.append(elm("span", "spin"), ai ? "Henter resume …" : "Henter uddrag …");
    box.setAttribute("role", "tooltip");
    box.append(elm("div", "k", ai ? "AI-resume" : "Uddrag fra artiklen"), p);
    if (ai) box.append(elm("div", "note", AI_NOTE));
    root.append(box);
    tipHost = host;
    selfWrite(() => document.documentElement.appendChild(host));
    const place = () => {
      const r = btn.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight;
      box.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
      box.style.top = (r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6) + "px";
    };
    place();
    // Flyttes musen, før svaret er der, lukker boksen; et AI-kald, der er i gang, bliver færdigt og gemmes
    const show = (text) => { if (tipFor !== btn) return; p.className = ""; p.textContent = text; place(); };
    if (ai) { summaryOf(el, c).then(r => show(summaryText(r))).catch(e => show(summaryText({ error: e.message || e }))); return; }
    excerptOf(c).then(t => {
      const one = (t || "").replace(/\s+/g, " ");
      show(!one ? NO_EXCERPT : one.length > TIP_MAX ? one.slice(0, TIP_MAX).replace(/\s+\S*$/, "") + " …" : one);
    });
  }
  const summaryText = (r) => r.summary || (r.none ? NO_SOURCE : "Resumeet kunne ikke laves: " + String(r.error || "ukendt fejl").slice(0, 120));

  let summaryHost = null, summaryReturn = null;
  function closeSummary() {
    if (!summaryHost) return;
    summaryHost.remove(); summaryHost = null;
    summaryReturn?.isConnected && summaryReturn.focus({ preventScroll: true });
    summaryReturn = null;
  }
  // AI-resumeet: fra samme kald som overskriften (c.summary), ellers et eget kald med op til 5.000 tegn af artiklen
  // Boksen og modal-vinduet deler samme forespørgsel (c.summaryP)
  function summaryOf(el, c) {
    if (c.summary) return Promise.resolve({ summary: c.summary });
    if (!c.summaryP) c.summaryP = requestSummary(el, c).finally(() => { c.summaryP = null; });
    return c.summaryP;
  }
  async function requestSummary(el, c) {
    const info = {};
    const src = await cardContext(c, info, SUMMARY_LIM);
    if (!src || src.startsWith("Artiklens titel:")) return { none: true };
    const genre = c.genre || genreLine(mergeGenre(info.genre, urlGenre(c.url)));
    const res = await withTimeout(chrome.runtime.sendMessage({ action: "summarize", article: c.url, text: c.origText, context: src, genre }),
      REWRITE_TIMEOUT_MS, { error: "AI svarede ikke i tide" });
    if (res?.summary) for (const x of [el, ...sameStory(el)]) { const o = cards.get(x); if (o) o.summary = res.summary; }
    return res || { error: "intet svar" };
  }
  function openSummary(el, btn) {
    const c = cards.get(el);
    if (!c || summaryMode === "off") return;
    hideTip(); closeSummary();
    const ai = summaryMode !== "excerpt";
    const { host, root } = popHost("unbait-summary");
    const veil = elm("div", "veil"), dlg = elm("div", "box dlg");
    dlg.setAttribute("role", "dialog"); dlg.setAttribute("aria-modal", "true");
    const title = elm("h2", "mt", ai ? "AI-resume" : "Uddrag fra artiklen"); title.id = "t";
    dlg.setAttribute("aria-labelledby", "t");
    const x = elm("button", "mx", "×"); x.type = "button"; x.setAttribute("aria-label", "Luk"); x.title = "Luk (Esc)";
    const mh = elm("div", "mh"); mh.append(title, x);
    const orig = elm("div", "mo", (c.rewritten ? "Original: " : "") + c.origText);
    const body = elm("div", "body load"); body.append(elm("span", "spin"), ai ? "Henter resume …" : "Henter uddrag …");
    const mf = elm("div", "mf"), note = elm("span", ai ? "note" : "", ai ? AI_NOTE : "Artiklens egen tekst");
    mf.append(note);
    if (c.url) { const a = elm("a", "", "Åbn artiklen ›"); a.href = c.url; mf.append(a); }
    dlg.append(mh, orig, body, mf);
    veil.append(dlg); root.append(veil);
    x.addEventListener("click", closeSummary);
    veil.addEventListener("click", (e) => { if (e.target === veil) closeSummary(); });
    veil.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeSummary(); return; }
      if (e.key !== "Tab") return;
      // Fokus bliver i vinduet
      const f = [...dlg.querySelectorAll("button, a[href]")], i = f.indexOf(root.activeElement);
      e.preventDefault(); f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
    });
    summaryHost = host; summaryReturn = btn;
    selfWrite(() => document.documentElement.appendChild(host));
    x.focus({ preventScroll: true });
    const show = (text, cls = "body") => { if (summaryHost !== host) return; body.className = cls; body.replaceChildren(text); };
    if (!ai) { excerptOf(c).then(t => show(t || NO_EXCERPT)); return; }
    summaryOf(el, c).then(r => show(summaryText(r))).catch(e => show(summaryText({ error: e.message || e })));
  }
  addEventListener("keydown", (e) => { if (e.key === "Escape") { hideTip(); if (summaryHost) closeSummary(); } }, true);

  // Alle kort på siden med samme historie (samme artikel og samme originale overskrift)
  function sameStory(el) {
    const c = cards.get(el);
    return c ? [...tracked].filter(x => { const o = cards.get(x); return o && x.isConnected && o.url === c.url && o.origText === c.origText; }) : [];
  }
  // Omskrivningen fjernes – originalen sættes tilbage (hvis den vises), AI-ikonet fjernes, og var kortet
  // omskrevet, tælles »Omskrevet« ned. Bruges af »Behold originalen« og når genkontrollen ikke gav en omskrivning
  function dropRewrite(el, c) {
    selfWrite(() => { if (c.showing === "ai" && c.nodes) el.replaceChildren(...c.nodes); el.querySelector(".unbait-toggle")?.remove(); unliftStale(); });
    inserted.delete(el);
    if (c.rewritten) processedCount = Math.max(0, processedCount - 1);
    c.rewritten = null; c.showing = "original"; c.span = null; c.anchor = null;
  }
  function markKept(el) {
    const c = cards.get(el);
    if (!c) return;
    dropRewrite(el, c);
    c.kept = true; c.jobId = null;
    selfWrite(() => { el.dataset.unbait = "kept"; });
    createToggle(el);
  }
  function showRewrite(el, text) {
    const c = cards.get(el);
    if (!c) return;
    const wasAi = !!c.rewritten;
    if (c.kept || !c.rewritten) selfWrite(() => el.querySelector(".unbait-toggle")?.remove());
    c.kept = false; c.rewritten = text; c.showing = "ai";
    selfWrite(() => { el.dataset.unbait = "done"; });
    applyRewrite(el, text);
    createToggle(el);
    if (!wasAi) processedCount++;
  }
  async function cardAction(action, el) {
    const c = cards.get(el);
    if (!c || !enabled) return;
    const group = sameStory(el);
    // Kortet kan være genbrugt til en anden artikel, mens der ventes på svar
    const same = (x) => { const o = cards.get(x); return !!o && x.isConnected && o.url === c.url && o.origText === c.origText; };
    if (action === "keep") {
      await chrome.runtime.sendMessage({ action: "keepOriginal", article: c.url, text: c.origText, keep: true }).catch(warnErr("Behold originalen"));
      group.filter(same).forEach(markKept); updateStatus(); return;
    }
    if (action === "again") await chrome.runtime.sendMessage({ action: "keepOriginal", article: c.url, text: c.origText, keep: false }).catch(warnErr("Omskriv igen"));
    showStatus(action === "again" ? "Omskriver igen…" : "Prøver igen…");
    let res;
    try {
      const context = await fetchContext(el, c);
      // En reel uden beskrivelse sendes ikke til AI'en
      res = !context && jwReelId(c.url) ? null : await requestRewrite(c, context, crypto.randomUUID(), true);
    } catch (e) { res = { error: e.message || String(e) }; }
    flushPending();
    if (!enabled) return;
    if (res && res.rewritten) {
      for (const x of group) if (same(x)) {
        if (res.summary) cards.get(x).summary = res.summary;
        showRewrite(x, res.rewritten);
      }
      updateStatus(); return;
    }
    // Ingen godkendt omskrivning: den gamle bliver stående (»Prøv igen«); var originalen beholdt, er den ikke længere
    if (action === "again") for (const x of group) {
      const o = cards.get(x); if (!o) continue;
      o.kept = false; selfWrite(() => { x.querySelector(".unbait-toggle")?.remove(); x.dataset.unbait = "skipped"; });
    }
    updateStatus();
    showStatus((action === "again" ? "Omskriv alligevel" : "Prøv igen") + " gav ingen ny omskrivning" +
      (res?.error ? " (" + String(res.error).slice(0, 60) + ")" : res?.timeout ? " (AI svarede ikke i tide)" : ""), { error: !!res?.error });
  }

  // Fælles for den almindelige omskrivning og »Prøv igen«/»Omskriv alligevel«
  // Artiklens uddrag (højst 8 sekunder); huskes til »Skjul indhold« (egne ord tjekkes også i uddraget) – men kun,
  // hvis opgaven stadig gælder (valid): et uddrag fra den forrige artikel må ikke skjule den nye
  // Kortets artikel og uddrag (højst CONTEXT_TIMEOUT_MS); "" ved fejl eller timeout
  const cardContext = (c, info = {}, lim = EXCERPT_LIM) => withTimeout(getContext(c.url, c.origText, info, lim), CONTEXT_TIMEOUT_MS, "");
  async function fetchContext(el, c, valid = () => true) {
    const info = {};
    const context = await cardContext(c, info);
    if (valid()) { c.genre = genreLine(mergeGenre(info.genre, urlGenre(c.url))); c.excerpt = context || ""; }
    if (context && valid()) excerptText.set(el, context.toLowerCase());
    return context;
  }
  // Beder baggrunden om en omskrivning (højst 90 sekunder). Baggrunden afgør, om adressens tekst bruges
  function requestRewrite(c, context, jobId, force = false) {
    return withTimeout(chrome.runtime.sendMessage({ action: "rewrite", ...(force ? { force: true } : {}), text: c.origText, article: c.url, context,
      label: c.label, genre: c.genre || "", urlText: urlText(c.url), jobId }), REWRITE_TIMEOUT_MS, { timeout: true });
  }

  function applyResult(job, res) {
    flushPending();                  // en tekstændring, der lige er sket, skal ugyldiggøre opgaven nu
    if (!alive(job)) return;
    const { el } = job;
    const c = cards.get(el);
    c.jobId = null;
    if (!res || res.off) { el.dataset.unbait = "error"; if (!res) { failCount++; lastError = "intet svar"; } return; }
    if (res.error) {
      if (res.code !== "off") { failCount++; lastError = res.error; }   // slukket er ikke en fejl
      el.dataset.unbait = "error";
      return;
    }
    if (res.cancelled) { delete el.dataset.unbait; return; }   // Annulleret før kaldet startede
    if (res.kept) { markKept(el); return; }   // »Behold originalen«
    if (res.summary) c.summary = res.summary;   // AI-resume fra samme kald som overskriften
    if (res.skip) {
      // En gammel omskrivning (fra cachen) blev vist, men genkontrollen af artiklen gav ingen
      // godkendt omskrivning: originalen sættes tilbage, og AI-ikonet fjernes – også hvis brugeren viste originalen
      if (c.rewritten) dropRewrite(el, c);
      el.dataset.unbait = "skipped";
      return;
    }
    // Uændret efter tjek: intet ændres – heller ikke, hvis brugeren har klikket originalen frem (ellers blev
    // omskrivningen vist igen og talt med to gange i »Omskrevet«)
    if (c.rewritten === res.rewritten) return;
    showRewrite(el, res.rewritten);
  }

  async function runJob(job) {
    const { el } = job;
    const c = cards.get(el);
    // Unikt på tværs af faner (R03). Samme id ved genforsøg efter en timeout: baggrunden arbejder videre, og det nye
    // spørgsmål kobler sig på kaldet, der er i gang (det betalte kald smides ikke væk, og opgaven kommer ikke bagerst i køen)
    const jobId = job.jobId ??= crypto.randomUUID();
    c.jobId = jobId;
    try {
      const context = await fetchContext(el, c, () => alive(job));
      if (!alive(job)) { dropJob(job); return; }
      // En reel på Se og Hør/Billed-Bladet uden beskrivelse hos JW Player sendes ikke til AI'en. En omskrivning
      // fra cachen (genkontrol efter 2 timer) bliver stående, så en fejl hos JW Player ikke fjerner den
      if (!context && jwReelId(c.url)) { c.jobId = null; if (!c.rewritten) el.dataset.unbait = "skipped"; return; }
      // Står et af brugerens ord i uddraget, skjules kortet nu, og intet sendes til AI'en
      if (context && hideActive() && hideCfg.words.length) {
        const root = cardRoot(el);
        const reason = hideReasonFor(el, root);
        if (reason) { c.jobId = null; hideRoot(root, reason); updateGroups(); updateStatus(); return; }
      }
      const res = await requestRewrite(c, context, jobId);
      if (!alive(job)) { dropJob(job); return; }
      if (res && res.timeout) {
        if ((job.timeouts || 0) < 2) {
          job.timeouts = (job.timeouts || 0) + 1;
          later(() => { if (alive(job)) { pending.push(job); updateStatus(); pump(); } }, RETRY_WAIT_MS);
          return;
        }
        // Fanen giver op: først nu stoppes opgaven i baggrunden
        chrome.runtime.sendMessage({ action: "cancelJob", jobId }).catch(() => {});   // opgaven kan være færdig
        applyResult(job, { error: "AI svarede ikke i tide" });
        return;
      }
      applyResult(job, res);
    } catch (e) {
      const m = e.message || String(e);
      if (/context invalidated/i.test(m)) {
        pending.length = 0;
        showStatus("Extensionen er opdateret – genindlæs siden", { error: true });
        return;
      }
      if (/message channel closed|Receiving end does not exist|Could not establish connection/i.test(m) && !job.retried) {
        job.retried = true;
        later(() => { if (alive(job)) { pending.push(job); pump(); } }, 1000);
        return;
      }
      if (!alive(job)) return;
      failCount++; lastError = m;
      el.dataset.unbait = "error";
    }
  }

  let tokenSeq = 0;
  async function processOne(el) {
    if (!enabled || !el.isConnected || isHiddenEl(el)) return;
    const text = cleanText(el);
    if (!looksLikeHeadline(text)) return;
    if (inserted.get(el) === text) return; // vores egen AI-tekst – afvent sidens rigtige overskrift
    if (noAIEl(el)) return; // BT's korte videoer og spil sendes ikke til AI'en
    const c = { url: findArticleUrl(el), origText: text, label: cardLabel(el), showing: "original", jobToken: ++tokenSeq };
    cards.set(el, c);
    tracked.add(el);
    selfWrite(() => { el.dataset.unbait = "pending"; });
    const job = { el, runId, token: c.jobToken, url: c.url };
    try {
      const res = await withTimeout(chrome.runtime.sendMessage({ action: "cached", text, article: c.url }), CACHED_TIMEOUT_MS, { miss: true });
      if (!alive(job)) return;
      if (res && !res.miss && !res.off) {
        applyResult(job, res);
        updateStatus();
        if (!res.stale) return;
        // Ældre end 2 timer: tjek i baggrunden, om artiklen er ændret
      }
    } catch {}
    if (!alive(job)) return;
    pending.push(job);
    updateStatus();
    pump();
  }

  // ---------------------------------------------------------------------
  // Find overskrifter, og hold øje med genbrugte nyhedskort
  // ---------------------------------------------------------------------
  // Overskrifterne pr. side (CSS-selektor). Beregnes én gang; sider uden egen post (TV 2) bruger ".tc_heading"
  const TEASER_HEADLINES = 'a[class*="TeaserLink"] h1, a[class*="TeaserLink"] h2, a[class*="TeaserLink"] h3, a[class*="TeaserLink"] [class*="itle"], a[class*="TeaserLink"]';
  const HEADLINE_SELECTORS = {
    // Også EB's sektionsliste (/nyheder/ …) og videolisten på artikelsiderne
    eb: ".dre-item__title, " + EB_LIST_ITEM + " h2.article-title, " + EB_VIDEO_CARD + " .video-clip-title",
    // Se og Hørs undersider (/kendte, /nyheder/viralt …) har små kort med billede, mærkat og overskrift:
    // <article><a href><…><h2>. Også titlerne i Se og Hørs og Billed-Bladets video-karruseller (ALLER_SLIDE_TITLE)
    seoghoer: ".dre-item__title, article > a[href] h2, " + ALLER_SLIDE_TITLE,
    billedbladet: ".dre-item__title, " + ALLER_SLIDE_TITLE,
    bt: TEASER_HEADLINES,
    berlingske: TEASER_HEADLINES,
    // DR's blok "Mere fra dr.dk" på artikelsiderne ("Indland lige nu", "Sport lige nu", "Seneste om kultur" …)
    // har a.dre-teaser-title i #hydra-more-news, ikke hydra-klasserne
    dr: "a.hydra-card-title, a.hydra-teaser-title, #hydra-more-news a.dre-teaser-title",
    politiken: 'a[href*="/art"] :is(h1, h2, h3, h4, h5)',
    // JP's nye design – kortet er en <article> med et tomt link som lag over hele kortet og
    // overskriften ved siden af linket. Nyhedsoverblikket øverst har stadig overskriften inde i linket.
    jp: 'a[href*="/ECE"] :is(h1, h2, h3, h4), article:has(> a[href*="/ECE"]) :is(h1, h2, h3, h4)',
    avisen: "a.FrontpageBox .Header",
    // JFM: forsidekort, boksen »Mest læste« og »Læs også« i artiklerne (h3.related-article__title i
    // a.related-article__link i article.related-article; boksen sættes ind af sidens script efter indlæsningen)
    jfm: ".teaser__title, .list-article__title, .related-article__title",
    // Y.dk – kun kort med et link (om overskriften eller som lag over kortet), ikke artikelsidens egen overskrift.
    // Også de grå tekstkort uden billede (article.bg-surface-toggle), hvor overskriften står i et <p>.
    // Kun de grå kort – <p> i andre kort er underrubrikker
    y: "article:has(> a[href]) :is(h1, h2, h3), a[href] :is(h1, h2, h3), article.bg-surface-toggle:has(> a[href]) > p",
    nyheder24: ".post-card .post-heading, a.recent-news-slider__item span.text-body-text",
    // Alt.dk – kun kortenes overskrifter; karrusellernes titler (»Julehåndarbejde« …) står uden for <article>
    altdk: "article a[href] h2.headline"
  };
  const HEADLINE_SELECTOR = HEADLINE_SELECTORS[SITE] || ".tc_heading";
  const selector = () => HEADLINE_SELECTOR;

  // Er et kendt kort blevet genbrugt til en anden artikel eller tekst af siden selv?
  function checkReuse(el) {
    const c = cards.get(el);
    if (!c) return;
    const urlChanged = findArticleUrl(el) !== c.url;
    const ourContentGone = c.showing === "ai" && (!el.contains(c.span) || c.span.textContent !== c.rewritten);
    const textChanged = c.showing !== "ai" && cleanText(el) !== c.origText;
    // Kortet viser nu en anden artikel – brugerens »vis alligevel« gjaldt den forrige
    if (ourContentGone || textChanged || urlChanged) revealed.delete(cardRoot(el));
    if (ourContentGone || textChanged) {
      resetCard(el, false);          // siden har selv skrevet ny tekst – den skal ikke overskrives
    } else if (urlChanged) {
      // Kun linket er skiftet. Vores AI-tekst må ikke blive den nye artikels "original":
      // sidens egen originaltekst sættes tilbage og behandles som udgangspunkt (R02c)
      resetCard(el, c.showing === "ai");
    }
  }

  // Overskrifter, der venter på at komme i nærheden af skærmen. Scanningen læser ikke deres tekst igen
  // (det sker, når de kommer i syne – processOne tjekker den der)
  const waiting = new Set();
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      waiting.delete(e.target);
      if (!cards.has(e.target)) processOne(e.target);
    }
  }, { rootMargin: "200% 0px" });  // to skærmhøjder frem: overskrifterne er klar, før man scroller ned til dem

  // EB trækker indholdet op over annoncebaggrunden (#wallpaperBackground, 2020 px) med negativ margen. Skjuler fx en
  // annonceblokker baggrunden, havner de øverste kort over sidens top; så sættes margenen til 0, som EB selv gør
  // ved mellembredderne. ResizeObserver fanger også skjul, der ikke ændrer DOM'en (fx et stylesheet fra en udvidelse)
  let wallpaperFixed = null, wallpaperSeen = null, wallpaperRO = null;
  function ebWallpaperFix(on = enabled) {
    if (SITE !== "eb") return;
    const wp = document.getElementById("wallpaperBackground"), sc = document.querySelector(".sitecontent--desktop");
    if (wp !== wallpaperSeen) {
      wallpaperRO ??= new ResizeObserver(() => ebWallpaperFix());
      if (wallpaperSeen) wallpaperRO.unobserve(wallpaperSeen);
      if (wp) wallpaperRO.observe(wp);
      wallpaperSeen = wp;
    }
    const hidden = !wp || wp.offsetHeight === 0;
    // Kun hvor EB's egen margen er negativ (måles, før margenen sættes til 0)
    const want = on && hidden && sc && (sc === wallpaperFixed || parseFloat(getComputedStyle(sc).marginTop) < 0) ? sc : null;
    if (want === wallpaperFixed) return;
    if (wallpaperFixed) wallpaperFixed.style.removeProperty("margin-top");
    if (want) want.style.setProperty("margin-top", "0px", "important");
    wallpaperFixed = want;
  }

  function scan() {
    if (!enabled) return;
    ebWallpaperFix();
    scanText = new Map();
    try { scanInner(); } finally { scanText = null; }
  }
  function scanInner() {
    // Kort, som siden har fjernet, glemmes (og deres opgave annulleres), så de ikke fylder i hukommelsen
    for (const el of [...tracked]) if (!el.isConnected) resetCard(el, false);
    for (const el of waiting) if (!el.isConnected) { waiting.delete(el); io.unobserve(el); }
    const els = [...document.querySelectorAll(selector())];
    const fresh = [];
    // 1) Skal kortet skjules? Afgøres pr. kort (et kort kan have flere overskriftselementer).
    // EB's karruselkort og BT's podcast-kort vurderes også, men de omskrives ikke (de er ikke med i trin 2).
    const carousel = SITE === "eb" ? [...document.querySelectorAll(CAROUSEL_ITEM)]
      : SITE === "bt" ? [...document.querySelectorAll(BT_PODCAST)] : [];
    const decided = new Map();
    // Kendte kort tjekkes ikke igen her – det sker ved hver ændring på siden (touchedCards i handleMutations)
    for (const el of [...els, ...carousel]) {
      if (inExcludedRegion(el) || isOwn(el)) continue;
      const root = cardRoot(el);
      if (!decided.get(root)) decided.set(root, hideReasonFor(el, root));
    }
    // EB's salgsbannere for Ekstra Bladet+ (iframe fra …/bannerhtml/data/PLUS/… eller klik-lag til /kampagner/…)
    // og Plus-salgsboksen nederst (.plus-footer) skjules under »Ekstra Bladet +«
    if (SITE === "eb") for (const box of ebPlusPromos())
      decided.set(box, hideActive() && hideCfg.plus && !revealed.has(box) ? "Ekstra Bladet+" : "");
    if (SITE === "avisen") for (const box of document.querySelectorAll(AVISEN_PARTNER))
      decided.set(box, hideActive() && hideCfg.adsAvisen && !revealed.has(box) ? "Annonce" : "");
    if (JFM) for (const box of jfmSportBoxes())
      decided.set(box, hideActive() && hideCfg.direkteSport && !revealed.has(box) ? "DirekteSport" : "");
    for (const [root, reason] of decided) {
      if (reason) hideRoot(root, reason);
      else if (hiddenRoots.has(root)) unhideRoot(root);
    }
    for (const r of [...hiddenRoots.keys()]) if (!r.isConnected) hiddenRoots.delete(r);
    updateGroups();
    updateChasers();
    if (hiddenRoots.size) updateStatus();
    // 2) Synlige overskrifter omskrives
    for (const el of els) {
      if (isHiddenEl(el)) continue;
      if (cards.has(el)) continue;
      if (waiting.has(el)) { fresh.push(el); continue; }   // venter allerede
      if (!isCandidate(el)) continue;
      if (noAIEl(el)) continue;      // BT's korte videoer og spil sendes ikke til AI'en
      if (!looksLikeHeadline(cleanText(el))) continue;
      fresh.push(el);
    }
    // Hvis både et element og et barn af det matcher, så brug kun barnet. Hvert element går op gennem sine
    // forældre én gang (ikke alle par sammenlignet, som ville være kvadratisk i antallet af overskrifter)
    const freshSet = new Set(fresh), hasChild = new Set();
    for (const el of fresh) for (let a = el.parentElement; a; a = a.parentElement) if (freshSet.has(a)) hasChild.add(a);
    fresh.filter(el => !waiting.has(el) && !hasChild.has(el)).forEach(el => { waiting.add(el); io.observe(el); });
    // Kun når siden slet ingen overskrifter har (heller ingen fejlede, afviste, beholdte eller skjulte) – ellers
    // bliver optællingen og en evt. fejlbesked stående
    if (!fresh.length && !tracked.size && !hiddenRoots.size && !pending.length && !running) showStatus("Fandt ingen overskrifter (endnu)");
  }

  // ---------------------------------------------------------------------
  // Tænd/sluk – fælles for alle faner via indstillingerne (SETTINGS_STORE)
  // ---------------------------------------------------------------------
  function turnOff() {
    enabled = false;
    runId++;                               // alt igangværende arbejde er nu ugyldigt
    pending.length = 0;
    timers.forEach(clearTimeout); timers.clear();
    io.disconnect(); waiting.clear();
    htmlMemo.clear();                      // tændes igen: artiklerne hentes forfra
    unhideAll();                           // slukket: alt vises igen
    ebWallpaperFix(false);
    for (const el of [...tracked]) resetCard(el, true);
    processedCount = 0; failCount = 0; lastError = "";
    showStatus("Slukket");
  }

  function turnOn() {
    enabled = true;
    runId++;
    showStatus("Tændt – scanner…");
    scan();
  }

  // Observeren oprettes altid, så nye nyhedskort også fanges, hvis UnbaitDK tændes senere.
  // Udvidelsens egne ændringer ignoreres, så statusboksen ikke udløser nye scanninger.
  // Scanningen venter på 400 ms ro, men højst SCAN_MAX_WAIT efter den første ændring – ellers kørte den aldrig
  // på sider, der ændrer sig hele tiden (et ur, en ticker), og nye kort blev ikke fundet
  const SCAN_QUIET = 400, SCAN_MAX_WAIT = 1000;
  let scanTimer = null, scanDue = 0;
  function scheduleScan() {
    const now = Date.now();
    if (!scanDue) scanDue = now + SCAN_MAX_WAIT;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => { scanTimer = null; scanDue = 0; scan(); }, Math.max(0, Math.min(SCAN_QUIET, scanDue - now)));
  }
  // De kendte kort, en række ændringer kan have rørt – fundet ud fra ændringerne, ikke ved at gennemgå alle kort:
  // ændringen er sket i kortet (samme område, som findArticleUrl finder linket i), inde i overskriften, på et link om
  // overskriften, eller kortet er sat ind på ny. Så giver fx et ur uden for kortene ikke et tjek af
  // alle kort. Fjernede kort glemmes ved næste scanning.
  const LINK_SCOPE = "article, [class*='teaser'], [class*='Teaser'], [class*='dre-item']";
  function touchedCards(mutations) {
    const out = new Set();
    const addIn = (root) => {
      if (!root) return;
      if (tracked.has(root)) out.add(root);
      for (const e of root.querySelectorAll("[data-unbait]")) if (tracked.has(e)) out.add(e);
    };
    for (const m of mutations) {
      const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!t?.isConnected) continue;
      addIn(t.closest(LINK_SCOPE));                                          // ændring i kortet
      const own = t.closest("[data-unbait]"); if (own && tracked.has(own)) out.add(own);   // ændring i overskriften
      if (m.type === "attributes") addIn(t);                                  // et link om overskriften har fået ny adresse
      if (m.type === "childList") for (const n of m.addedNodes) if (n.nodeType === 1) addIn(n);   // kort sat ind (igen)
    }
    return out;
  }
  // Siden har fjernet statusboksen eller udvidelsens stylesheet (fx DR, når sidens script overtager
  // siden): de sættes ind igen med det samme. Indsættelsen ignoreres af filteret nedenfor.
  function restoreOwn() {
    if (statusEl && !statusEl.isConnected) (document.body || document.documentElement).appendChild(statusEl);
    if (styleEl && !styleEl.isConnected) (document.head || document.documentElement).appendChild(styleEl);
  }
  function handleMutations(mutations) {
    checkPath();                     // DR skifter side uden genindlæsning
    restoreOwn();
    if (!enabled) return;
    // Ændret tekst tæller kun i en overskrift (kendt eller kandidat): et ur, en ticker eller »for 3 min. siden« uden for
    // overskrifterne giver hverken tjek eller scanning. Nye og fjernede elementer tæller altid (nye kort)
    const headSel = selector() + ", [data-unbait]";
    const inHeadline = (t) => !!t?.closest?.(headSel);
    const relevant = mutations.some(m => {
      const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (t?.closest?.("#unbait-status, #unbait-style")) return false;
      if (m.type === "attributes") return true;          // fx et link, der får ny href
      if (m.type === "characterData") return inHeadline(t);
      return [...m.addedNodes, ...m.removedNodes].some(n => n.nodeType === 1 ? !n.matches?.("#unbait-status, #unbait-style") : inHeadline(t));
    });
    if (!relevant) return;
    // Berørte kort tjekkes med det samme, så et forældet svar ikke kan nå at blive indsat;
    // den forsinkede scanning tager sig af nye kort og genbehandling (og tjekker alle kendte kort)
    for (const el of touchedCards(mutations)) checkReuse(el);
    scheduleScan();
  }
  // Navnet under tælleren i statusboksen (»+ flere«, når puljen kan bruges)
  function refreshAiName() {
    chrome.runtime.sendMessage({ action: "getEnabled" }, (res) => {
      if (chrome.runtime.lastError || !res) return;
      aiName = res.model || "";
      if (statusEl && lastStatus) showStatus(lastMsg, { error: lastIsError, detail: lastDetail });   // Samme besked og farve som før navneskiftet
    });
  }
  // Baggrunden siger til, når nøglerne er ændret (dem kan indholdsscriptet ikke selv se)
  chrome.runtime.onMessage.addListener((msg) => { if (msg?.action === "modelChanged") refreshAiName(); });
  mo = new MutationObserver(handleMutations);
  mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });

  chrome.storage.onChanged.addListener((changes, area) => {
    // Også modelskift hos OpenAI og OpenRouter (Gemini skifter udbyder med modellen)
    // Også puljen og nøglerne (»+ flere« efter modelnavnet)
    if (area === SETTINGS_AREA && (changes.provider || changes.openaiModel || changes.openrouterModel || changes.groqModel || changes.ollamaModel || changes.customModels || changes.pool)) refreshAiName();
    if (area === SETTINGS_AREA && changes.summaryMode) { summaryMode = summaryModeOf(changes.summaryMode.newValue); applySummaryMode(); }
    if (area === SETTINGS_AREA && Object.keys(HIDE_DEFAULTS).some(k => changes[k])) {
      // Nye skjul-indstillinger gælder med det samme
      loadHideCfg().then(() => { if (!enabled) return; unhideAll(); scan(); updateStatus(); });
    }
    if (area !== SETTINGS_AREA || !(changes.enabled || changes.sites)) return;
    if (changes.enabled) globalOn = changes.enabled.newValue !== false;
    if (changes.sites) siteOn = siteEnabled(changes.sites.newValue);
    applyOnOff();
  });

  // Sider: er fluebenet for denne side fjernet i indstillingerne, gør unbAIt DK intet her –
  // heller ingen statusboks. Det gælder også en side, der allerede er åben.
  // Det samme gælder DR's TV- og lydsider.
  let globalOn = false, siteOn = false, pathOff = offPath(), lastPath = location.pathname;
  // Pause pr. medie fra browserens højrekliksmenu. Hver JFM-avis har sin egen nøgle (»jfm:fyens.dk«)
  const PAUSE = (() => {
    const s = UNBAIT_SITES.find(x => x.id === SITE);
    if (!s) return { key: "", name: "" };
    if (s.id !== "jfm") return { key: s.id, name: s.name };
    const h = location.hostname.toLowerCase(), d = siteDomains(s).find(d => h === d || h.endsWith("." + d)) || h;
    return { key: "jfm:" + d, name: d };
  })();
  let pausedHere = false;
  const reportIcon = () => chrome.runtime.sendMessage({ action: "tabIcon", paused: globalOn && siteOn && !pathOff && pausedHere }).catch(() => {});   // udvidelsen kan være genindlæst
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.action !== "pauseChanged") return;
    const p = Array.isArray(msg.paused) && msg.paused.includes(PAUSE.key);
    if (p === pausedHere) return;
    pausedHere = p;
    if (started) applyOnOff();
  });
  function siteEnabled(list) { return (Array.isArray(list) ? list : DEFAULT_SITES).includes(SITE); }
  function removeStatus() { selfWrite(() => { statusEl?.remove(); statusEl = null; lastStatus = null; }); }
  function applyOnOff() {
    const here = siteOn && !pathOff;
    reportIcon();
    if (globalOn && here && !pausedHere) { if (!enabled) turnOn(); return; }
    closeCardMenu(); hideTip(); closeSummary();
    if (enabled) turnOff();
    if (!here) removeStatus();
    else showStatus(globalOn && pausedHere ? `Pauset på ${PAUSE.name}` : "Slukket");
  }
  // Har siden skiftet adresse (uden genindlæsning) til eller fra DR's TV- og lydsider?
  let started = false;
  function checkPath() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    const off = offPath();
    if (off === pathOff) return;
    pathOff = off;
    if (started) applyOnOff();
  }
  window.addEventListener("popstate", checkPath);

  loadSummaryMode();
  chrome.runtime.sendMessage({ action: "getEnabled" }, (res) => {
    if (chrome.runtime.lastError) return;
    aiName = res?.model || "";
    globalOn = res?.enabled !== false;
    siteOn = siteEnabled(res?.sites);
    pausedHere = Array.isArray(res?.paused) && res.paused.includes(PAUSE.key);
    started = true;
    checkPath();
    reportIcon();
    if (!siteOn || pathOff) { loadHideCfg(); return; }
    if (globalOn && !pausedHere) {
      loadHideCfg().finally(() => { if (!globalOn || !siteOn || pathOff || pausedHere) return; turnOn(); later(scan, 1500); });
    } else {
      loadHideCfg();
      showStatus(globalOn && pausedHere ? `Pauset på ${PAUSE.name}` : "Slukket");
    }
  });
})();
