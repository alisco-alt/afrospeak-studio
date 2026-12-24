'use strict';
/**
 * Veille & collecte : flux RSS africains/éco, extraction d'articles,
 * recherche d'actualité. Sert de matière première aux scripts.
 */
const { fetchBuf, stripHtml, sha1, DIRS, readJSON, writeJSON, logger } = require('./util');
const log = logger('sources');
const path = require('path');

const FEEDS = [
  { id: 'ecofin', name: 'Agence Ecofin', url: 'https://www.agenceecofin.com/feed/rss', lang: 'fr', tags: ['éco', 'afrique'] },
  { id: 'ecofin_finance', name: 'Ecofin Finance', url: 'https://www.agenceecofin.com/finance/feed/rss', lang: 'fr', tags: ['finance'] },
  { id: 'ecofin_tech', name: 'Ecofin Tech', url: 'https://www.agenceecofin.com/telecom/feed/rss', lang: 'fr', tags: ['tech'] },
  { id: 'jeuneafrique', name: 'Jeune Afrique', url: 'https://www.jeuneafrique.com/feed/', lang: 'fr', tags: ['politique', 'éco'] },
  { id: 'bbcafrique', name: 'BBC Afrique', url: 'https://feeds.bbci.co.uk/afrique/rss.xml', lang: 'fr', tags: ['actu'] },
  { id: 'rfiafrique', name: 'RFI Afrique', url: 'https://www.rfi.fr/fr/afrique/rss', lang: 'fr', tags: ['actu'] },
  { id: 'financialafrik', name: 'Financial Afrik', url: 'https://www.financialafrik.com/feed/', lang: 'fr', tags: ['finance'] },
  { id: 'sikafinance', name: 'Sika Finance', url: 'https://www.sikafinance.com/rss/actualites', lang: 'fr', tags: ['bourse', 'uemoa'] },
  { id: 'apanews', name: 'APA News', url: 'https://apanews.net/feed/', lang: 'fr', tags: ['actu'] },
  { id: 'africanews_fr', name: 'Africanews FR', url: 'https://fr.africanews.com/feed/rss', lang: 'fr', tags: ['actu'] },
  { id: 'lemondeafrique', name: 'Le Monde Afrique', url: 'https://www.lemonde.fr/afrique/rss_full.xml', lang: 'fr', tags: ['actu'] },
  { id: 'techcabal', name: 'TechCabal', url: 'https://techcabal.com/feed/', lang: 'en', tags: ['tech', 'startup'] },
  { id: 'techpoint', name: 'Techpoint Africa', url: 'https://techpoint.africa/feed/', lang: 'en', tags: ['tech'] },
  { id: 'africareport', name: 'The Africa Report', url: 'https://www.theafricareport.com/feed/', lang: 'en', tags: ['éco'] },
  { id: 'semafor_africa', name: 'Semafor Africa', url: 'https://www.semafor.com/rss/africa.xml', lang: 'en', tags: ['actu'] },
  { id: 'reuters_africa', name: 'Google News Afrique', url: 'https://news.google.com/rss/search?q=afrique+%C3%A9conomie&hl=fr&gl=FR&ceid=FR:fr', lang: 'fr', tags: ['agrégé'] },

  /* ── VEILLE LIGNE ÉDITORIALE — émancipation, unité, souveraineté ──
   * Demande explicite : la chaîne AfroSpeak est dédiée à l'émancipation
   * du continent et à l'éveil des consciences ; l'unité africaine et la
   * souveraineté en sont les piliers. Ces flux thématiques garantissent
   * que la veille VOIT ce qui se passe sur ces fronts, pas seulement ce
   * qui fait le buzz. Le scoring d'alignement (lib/ligne.js) classe
   * ensuite. Même canal éprouvé que « reuters_africa » (Google News
   * RSS) : requêtes larges thématiques, robustes et fraîches. */
  { id: 'ligne_souverainete', name: 'Souveraineté africaine', url: 'https://news.google.com/rss/search?q=souverainet%C3%A9+OR+Franc+CFA+OR+%22banque+centrale%22+afrique&hl=fr&gl=FR&ceid=FR:fr', lang: 'fr', tags: ['ligne', 'souveraineté'] },
  { id: 'ligne_zlecaf', name: 'Unité & ZLECAf', url: 'https://news.google.com/rss/search?q=ZLECAf+OR+%22Union+africaine%22+OR+CEDEAO+OR+int%C3%A9gration+africaine&hl=fr&gl=FR&ceid=FR:fr', lang: 'fr', tags: ['ligne', 'unité'] },
  { id: 'ligne_transformation', name: 'Industrie & valeur locale', url: 'https://news.google.com/rss/search?q=industrialisation+Afrique+OR+%22transformation+locale%22+OR+lithium+OR+cacao+transformation&hl=fr&gl=FR&ceid=FR:fr', lang: 'fr', tags: ['ligne', 'industrie'] },
  { id: 'ligne_ressources', name: 'Minerais & dépendances', url: 'https://news.google.com/rss/search?q=mines+Afrique+OR+cobalt+OR+%22terres+rares%22+OR+%22fuite+des+capitaux%22&hl=fr&gl=FR&ceid=FR:fr', lang: 'fr', tags: ['ligne', 'ressources'] },
  { id: 'ligne_histoire', name: 'Histoire & mémoires', url: 'https://news.google.com/rss/search?q=restitution+art+ africain+OR+panafricanisme+OR+histoire+afrique+OR+d%C3%A9colonisation&hl=fr&gl=FR&ceid=FR:fr', lang: 'fr', tags: ['ligne', 'éveil'] },
  /* Sources d'analyse panafricaines en anglais (graceful si injoignables :
   * news() écarte déjà un flux mort sans faire tomber les autres). */
  { id: 'africanarguments', name: 'African Arguments', url: 'https://africanarguments.org/feed/', lang: 'en', tags: ['analyse'] },
  { id: 'allafrica', name: 'AllAfrica', url: 'https://allafrica.com/tools/headlines/rdf/latest/headlines.rdf', lang: 'en', tags: ['actu'] },
];

const CACHE = path.join(DIRS.cache, 'feeds.json');

function tag(xml, name) {
  const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  if (!m) return '';
  return cdata(m[1]);
}
function cdata(s) {
  const m = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(s);
  return (m ? m[1] : s).trim();
}

function parseFeed(xml, feed) {
  const items = [];
  const blocks = xml.match(/<item[\s\S]*?<\/item>/gi) || xml.match(/<entry[\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks.slice(0, 40)) {
    const title = stripHtml(tag(b, 'title'));
    let link = tag(b, 'link');
    if (!link) {
      const m = /<link[^>]*href=["']([^"']+)["']/i.exec(b);
      link = m ? m[1] : '';
    }
    const desc = stripHtml(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content:encoded'));
    const rawDate = tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || '';
    const parsedDate = rawDate ? new Date(rawDate) : null;
    const date = parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate.toISOString() : null;
    const sourceTag = /<source\b([^>]*)>([\s\S]*?)<\/source>/i.exec(b);
    const publisher = sourceTag ? stripHtml(sourceTag[2]) : '';
    const publisherUrlMatch = sourceTag && /\burl=["']([^"']+)["']/i.exec(sourceTag[1]);
    let image = '';
    const mi = /<media:(?:content|thumbnail)[^>]*url=["']([^"']+)["']/i.exec(b)
      || /<enclosure[^>]*url=["']([^"']+\.(?:jpg|jpeg|png|webp))[^"']*["']/i.exec(b)
      || /<img[^>]+src=["']([^"']+)["']/i.exec(b);
    if (mi) image = mi[1];
    if (!title || !link) continue;
    items.push({
      id: sha1(link).slice(0, 12),
      title, link, image,
      summary: desc.slice(0, 700),
      date,
      source: publisher || feed.name, sourceId: feed.id,
      publisher, publisherUrl: publisherUrlMatch ? publisherUrlMatch[1] : '',
      textStatus: 'rss_summary', lang: feed.lang, tags: feed.tags,
    });
  }
  return items;
}

async function fetchFeed(feed) {
  const res = await fetchBuf(feed.url, { timeout: 20000, retries: 1 });
  if (!res.ok) throw new Error(`${feed.id} HTTP ${res.status}`);
  return parseFeed(res.text(), feed);
}

/** Aggregate news across feeds, freshest first. */
/* ════════ PERTINENCE D'UN ARTICLE PAR RAPPORT À UN SUJET ════════ */

/** Mots grammaticaux : présents partout, ils ne prouvent aucun rapport. */
const MOTS_VIDES = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'da', 'au', 'aux', 'et', 'ou',
  'en', 'dans', 'sur', 'sous', 'pour', 'par', 'avec', 'sans', 'vers', 'chez',
  'que', 'qui', 'quoi', 'dont', 'ce', 'ces', 'cet', 'cette', 'son', 'sa', 'ses',
  'leur', 'leurs', 'est', 'sont', 'ete', 'etre', 'avoir', 'fait', 'plus', 'moins',
  'tout', 'tous', 'toute', 'toutes', 'apres', 'avant', 'entre', 'contre',
  'the', 'of', 'in', 'on', 'and', 'for', 'with', 'to', 'from', 'at', 'as',
]);

/** Normalise : minuscules, sans accents. */
function normaliser(s) {
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Mots porteurs de sens d'un texte (>3 lettres, hors mots grammaticaux). */
function motsUtiles(s) {
  return normaliser(s)
    .split(/[^a-z0-9]+/)
    .filter(w => w.length > 3 && !MOTS_VIDES.has(w));
}

/**
 * Noms propres du sujet (Nigeria, Zamfara, CEDEAO…). Ce sont eux qui
 * déterminent de quoi on parle : un article sur le Nigeria DOIT contenir
 * « Nigeria », faute de quoi il traite d'autre chose.
 */
function nomsPropres(sujet) {
  const out = [];
  // Mots capitalisés hors début de phrase, et sigles en majuscules
  const re = /\b([A-ZÀ-Þ][\wÀ-ÿ-]{2,}|[A-Z]{3,})\b/g;
  let m;
  while ((m = re.exec(String(sujet || ''))) !== null) {
    const w = normaliser(m[1]);
    if (w.length > 2 && !MOTS_VIDES.has(w)) out.push(w);
  }
  return [...new Set(out)];
}

/**
 * Note de 0 à 1 : à quel point l'article traite-t-il DU sujet demandé ?
 * Un nom propre partagé pèse bien plus qu'un mot commun.
 */
function pertinenceArticle(item, sujet) {
  const foin = normaliser(item.title + ' ' + (item.summary || ''));
  const propres = nomsPropres(sujet);
  const utiles = motsUtiles(sujet);
  if (!utiles.length) return 1;

  // Un nom propre du sujet présent dans l'article : preuve forte
  const propresTrouves = propres.filter(w => foin.includes(w));

  // Sans aucun nom propre commun, un article n'est pas sur le même sujet.
  if (propres.length && !propresTrouves.length) return 0;

  /* Le pays ne suffit pas : « Nigeria » apparaît aussi bien dans un article
   * sur les enlèvements que dans un résultat sportif ou un dividende
   * bancaire. On exige donc AUSSI un recoupement thématique — les mots du
   * sujet qui ne sont pas des noms propres (insécurité, investissements…).
   */
  const themes = utiles.filter(w => !propres.includes(w));
  const themesTrouves = themes.filter(w => foin.includes(w)
    // tolère les variantes morphologiques : investissement/investissements
    || (w.length > 5 && foin.includes(w.slice(0, w.length - 2))));

  const partPropres = propres.length ? propresTrouves.length / propres.length : 0;
  const partThemes = themes.length ? themesTrouves.length / themes.length : 1;

  /* ── LE THÈME EST ÉLIMINATOIRE, PAS PONDÉRABLE ──
   * La somme pondérée laissait passer un article qui ne partageait QUE le
   * nom propre. Mesuré sur « Nigeria : l'insécurité freine les
   * investissements » : « Nigeria remporte un match amical » obtenait 0,45
   * — pile le seuil — et partait dans le prompt du LLM comme matière
   * première. D'où des scripts qui greffent un fait divers sportif sur un
   * sujet économique.
   *
   * Un nom propre commun ne prouve rien : il désigne un pays, et un pays
   * produit des centaines d'actualités sans rapport. Si AUCUN mot
   * thématique du sujet n'apparaît, l'article traite d'autre chose. */
  if (themes.length && !themesTrouves.length) return 0;

  return Math.min(1, partPropres * 0.45 + partThemes * 0.55);
}

/**
 * Ne conserve que les articles réellement consacrés au sujet.
 * Le seuil est volontairement exigeant : mieux vaut deux articles justes
 * que six articles dont cinq parlent d'autre chose.
 */
function filtrerParPertinence(list, query, seuil = 0.5) {
  const notes = list.map(i => ({ i, n: pertinenceArticle(i, query) }));
  const gardes = notes.filter(x => x.n >= seuil).sort((a, b) => b.n - a.n);
  return gardes.map(x => x.i);
}

/* Ids des flux « ligne éditoriale » (émancipation/unité/souveraineté). */
const FEEDS_LIGNE = FEEDS.filter(f => (f.tags || []).includes('ligne')).map(f => f.id);

async function news({ sources = [], query = '', limit = 40, maxAgeHours = 0 } = {}) {
  /* Sans sélection explicite : les 10 premiers flux PLUS les flux de
   * ligne éditoriale — la veille doit VOIR les fronts de souveraineté,
   * d'unité et de transformation, pas seulement les généralistes. */
  const wanted = sources && sources.length
    ? FEEDS.filter(f => sources.includes(f.id))
    : FEEDS.filter(f => FEEDS.indexOf(f) < 10 || FEEDS_LIGNE.includes(f.id));
  const cached = readJSON(CACHE, { at: 0, byFeed: {} });
  const now = Date.now();
  const out = [];
  const results = await Promise.allSettled(wanted.map(async f => {
    const c = cached.byFeed[f.id];
    if (c && now - c.at < 10 * 60 * 1000) return c.items;
    const items = await fetchFeed(f);
    cached.byFeed[f.id] = { at: now, items };
    return items;
  }));
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled') out.push(...result.value);
    else log.warn(`Flux RSS indisponible (${wanted[i].id}) : ${String(result.reason && result.reason.message || result.reason).slice(0, 180)}`);
  }
  cached.at = now;
  try { writeJSON(CACHE, cached); } catch (e) {}

  let list = out;
  if (query) {
    /* ── FILTRAGE STRICT : un seul sujet, pas « n'importe quel mot » ──
     * L'ancien filtre acceptait un article dès qu'UN SEUL mot du sujet
     * apparaissait (`.some`). Sur « Nigeria : l'insécurité freine les
     * investissements », des mots creux comme « les » ou « des » suffisaient :
     * 5 articles sur 6 retenus parlaient du Mali, du Cameroun ou de l'Afrique
     * du Sud. Ces articles hors sujet partaient ensuite dans le prompt du LLM
     * comme « matière première » — d'où les vidéos qui mélangeaient plusieurs
     * actualités sans rapport.
     *
     * Nouvelle règle : on ne garde que les articles qui parlent VRAIMENT du
     * sujet, en s'appuyant sur les mots porteurs de sens (noms propres,
     * termes longs) et non sur la grammaire.
     */
    list = filtrerParPertinence(list, query);
  }
  if (maxAgeHours > 0) {
    const cut = now - maxAgeHours * 3600e3;
    list = list.filter(i => !i.date || new Date(i.date).getTime() > cut);
  }
  const seen = new Set();
  list = list.filter(i => {
    const key = i.title.toLowerCase().slice(0, 60);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  list.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  return list.slice(0, limit);
}

/**
 * Extrait le corps rédactionnel sans confondre les modules annexes avec le
 * texte de l'article. Extracteur conservateur : une page sans paragraphes
 * substantiels reste un résumé, pas un « intégral » inventé.
 */
function extractArticleHtml(html, url = '') {
  const source = String(html || '');
  const meta = name => {
    const tags = source.match(/<meta\b[^>]*>/gi) || [];
    for (const tag of tags) {
      const attrs = {};
      tag.replace(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
        (_, key, a, b, c) => { attrs[key.toLowerCase()] = a || b || c || ''; return _; });
      const identity = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase();
      if (identity === String(name).toLowerCase()) return attrs.content || '';
    }
    return '';
  };
  const title = stripHtml(meta('og:title') || meta('twitter:title')
    || (/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(source) || [])[1]
    || (/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(source) || [])[1] || '');
  const imageRaw = meta('og:image') || meta('twitter:image') || '';
  let hostname = '';
  try { hostname = url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch (_) {}
  const site = stripHtml(meta('og:site_name') || meta('publisher') || hostname);
  const published = meta('article:published_time') || meta('datePublished')
    || meta('pubdate') || meta('date');

  const firstRegion = regex => (regex.exec(source) || [])[0] || '';
  const articleRegion = firstRegion(/<article\b[^>]*>[\s\S]*?<\/article>/i)
    || firstRegion(/<main\b[^>]*>[\s\S]*?<\/main>/i)
    || firstRegion(/<body\b[^>]*>[\s\S]*?<\/body>/i)
    || source;
  const removeBlocks = (input, tagName, predicate = () => true) => {
    const token = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi');
    const matches = [...input.matchAll(token)];
    const ranges = [];
    const stack = [];
    for (const match of matches) {
      const closing = /^<\//.test(match[0]);
      if (!closing) {
        const attrs = match[0].slice(tagName.length + 1, -1);
        stack.push({ start: match.index, remove: predicate(attrs) });
      } else if (stack.length) {
        const opened = stack.pop();
        if (opened.remove) ranges.push([opened.start, match.index + match[0].length]);
      }
    }
    let output = '';
    let cursor = 0;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start < cursor) continue;
      output += input.slice(cursor, start) + ' ';
      cursor = end;
    }
    return output + input.slice(cursor);
  };
  let body = articleRegion;
  for (const tag of ['script', 'style', 'noscript', 'nav', 'menu', 'aside', 'footer', 'header', 'form', 'iframe', 'svg']) {
    body = removeBlocks(body, tag);
  }
  body = removeBlocks(body, 'div', attrs =>
    /(?:sidebar|related|recommend|newsletter|social|share|advert|promo|breadcrumb|comments?|author-bio|widget|navigation|menu|site-header|site-footer)/i
      .test(attrs));

  const paras = [];
  for (const match of body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const paragraph = stripHtml(match[1]);
    if (paragraph.length >= 50 && !/^(?:lire aussi|à lire aussi|read more|related|publicité|s'abonner|abonnez-vous|subscribe)\b/i.test(paragraph)) {
      paras.push(paragraph);
    }
  }
  const text = [...new Set(paras)].join('\n\n').slice(0, 16000);
  const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
  const images = [];
  for (const match of body.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const attr = name => {
      const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
      return found ? (found[1] || found[2] || found[3] || '') : '';
    };
    let imageUrl = attr('src') || attr('data-src') || attr('data-original');
    if (!imageUrl) {
      const srcset = attr('srcset');
      imageUrl = srcset ? srcset.split(',')[0].trim().split(/\s+/)[0] : '';
    }
    if (!imageUrl || /(?:logo|avatar|icon|pixel|tracker|spacer)/i.test(`${imageUrl} ${attr('alt')}`)) continue;
    try {
      const parsed = new URL(imageUrl, url || undefined);
      if (!['http:', 'https:'].includes(parsed.protocol)) continue;
      imageUrl = parsed.toString();
    } catch (_) { continue; }
    if (!images.some(image => image.url === imageUrl)) images.push({ url: imageUrl, alt: stripHtml(attr('alt')) });
    if (images.length >= 20) break;
  }
  let image = '';
  try {
    if (imageRaw) {
      const parsed = new URL(imageRaw, url || undefined);
      if (['http:', 'https:'].includes(parsed.protocol)) image = parsed.toString();
    }
  } catch (_) { image = ''; }
  const parsedPublished = published ? new Date(published) : null;
  return {
    url, title, image, images, site, published: parsedPublished && Number.isFinite(parsedPublished.getTime())
      ? parsedPublished.toISOString() : '', text, words,
    textStatus: words >= 80 ? 'body_extracted' : 'insufficient_article_body',
  };
}

/** Fetch and extract a readable article body + publication metadata. */
async function article(url) {
  const { validatePublicHttpUrl } = require('./urlSecurity');
  url = (await validatePublicHttpUrl(url)).toString();
  const res = await fetchBuf(url, { timeout: 25000, retries: 1, safeRedirects: true });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return extractArticleHtml(res.text(), url);
}

/** Free trend signal: Google News topic volume proxy via search feed. */
async function trends(topic, lang = 'fr') {
  const u = `https://news.google.com/rss/search?q=${encodeURIComponent(topic)}&hl=${lang}&gl=FR&ceid=FR:${lang}`;
  try {
    const res = await fetchBuf(u, { timeout: 15000, retries: 1 });
    const items = parseFeed(res.text(), { id: 'gnews', name: 'Google News', lang, tags: ['trend'] });
    return { topic, count: items.length, items: items.slice(0, 12) };
  } catch (e) { return { topic, count: 0, items: [] }; }
}


/* ══════════════════ INTÉGRATION GDELT (PHASE 2) ══════════════════ */

/* GDELT optionnel — dégrade gracieusement */
let _gdelt = null;
try { _gdelt = require('./gdelt'); } catch (e) {}

/**
 * Veille enrichie : RSS + GDELT + Google News en un seul appel.
 * @returns {Promise<Array>} articles unifiés
 */
async function newsEnhanced(opts = {}) {
  const { query = '', limit = 40, maxAgeHours = 48, useGDELT = true } = opts;

  // 1. Flux RSS classiques
  const rssItems = await news({ query, limit, maxAgeHours }).catch(() => []);

  // 2. GDELT : articles récents
  let gdeltItems = [];
  if (useGDELT && _gdelt) {
    try {
      const gdeltQuery = query || 'africa economy';
      const docs = await _gdelt.queryDocs({
        query: gdeltQuery,
        maxrecords: Math.min(limit, 50),
        hours: maxAgeHours || 48,
      });
      gdeltItems = docs.map(a => ({
        id: a.id || 'gdelt_' + sha1(a.url).slice(0, 12),
        title: a.title,
        link: a.url,
        image: a.socialimage || '',
        summary: a.summary || a.title,
        date: a.seendate || null,
        source: a.domain || 'GDELT',
        sourceId: 'gdelt',
        lang: a.language === 'fra' ? 'fr' : 'en',
        tags: a.themes || [],
        fromGDELT: true,
      }));
    } catch (e) { /* GDELT indisponible — on continue avec RSS */ }
  }

  // 3. Fusion et déduplication
  const all = [...rssItems, ...gdeltItems];
  const seen = new Set();
  const unique = all.filter(a => {
    const key = (a.title || '').toLowerCase().slice(0, 80);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Trier par date (plus récent d'abord)
  unique.sort((a, b) => {
    const da = a.date ? new Date(a.date).getTime() : 0;
    const db = b.date ? new Date(b.date).getTime() : 0;
    return db - da;
  });

  return unique.slice(0, limit);
}

/**
 * Veille GDELT : sujets tendance en Afrique.
 * @returns {Promise<{topics}>}
 */
async function gdeltTrending(opts = {}) {
  if (!_gdelt) return { topics: [] };
  try {
    return await _gdelt.trending(opts);
  } catch (e) {
    return { topics: [] };
  }
}

/* ════════════════════════════════════════════════════════════════ */
/* FALLBACK D'ACTUALITÉS — DuckDuckGo News + Google News RSS       */
/* ════════════════════════════════════════════════════════════════ */

/**
 * Scraping DuckDuckGo News : résultats HTML parsés au regex.
 * Utilisé quand les flux RSS et GDELT ne suffisent pas.
 */
async function searchDuckDuckGoNews(query, { limit = 20, maxAgeHours = 0 } = {}) {
  if (!query) return [];
  const url = 'https://duckduckgo.com/html/?q=' + encodeURIComponent(query) + '&iar=news';
  try {
    const res = await fetchBuf(url, {
      timeout: 15000, retries: 1,
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
    });
    if (!res.ok) { log.warn('DuckDuckGo News HTTP ' + res.status); return []; }
    const html = res.text();
    const items = [];

    // DuckDuckGo : résultats dans <a class="result__a" href="..."> et <a class="result__snippet">
    const resultBlocks = html.split(/class="result[^"]*"/);
    for (let i = 1; i < resultBlocks.length && items.length < limit; i++) {
      const block = resultBlocks[i];
      // Lien : l'URL réelle est dans uddg= paramètre
      const linkMatch = /href="([^"]*uddg=([^&"]+)[^"]*)"/.exec(block);
      if (!linkMatch) continue;
      let link = '';
      try { link = decodeURIComponent(linkMatch[2]); } catch (e) { link = linkMatch[1]; }
      // Titre
      const titleMatch = />([^<]{10,200})<\/a>/.exec(block);
      if (!titleMatch) continue;
      const title = stripHtml(titleMatch[1]).trim();
      // Snippet
      const snippetMatch = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block);
      const summary = snippetMatch ? stripHtml(snippetMatch[1]).trim().slice(0, 700) : '';
      // Source : souvent dans un <a class="result__url">
      const sourceMatch = /class="result__url"[^>]*>([^<]+)/.exec(block);
      const source = sourceMatch ? stripHtml(sourceMatch[1]).trim() : '';

      if (!title || !link) continue;
      items.push({
        id: sha1(link).slice(0, 12),
        title, link, image: '',
        summary,
        date: null,
        source: source || 'DuckDuckGo',
        sourceId: 'ddg',
        lang: 'fr',
        tags: ['search', 'fallback'],
      });
    }
    log.info('DuckDuckGo News : ' + items.length + ' résultat(s) pour « ' + query.slice(0, 40) + ' »');
    return items;
  } catch (e) {
    log.warn('DuckDuckGo News indisponible : ' + e.message);
    return [];
  }
}

/**
 * Google News RSS dynamique : requête spécifique au sujet.
 * Plus fiable que DuckDuckGo, mais limité en fraîcheur selon Google.
 */
async function searchGoogleNewsRSS(query, { limit = 20, maxAgeHours = 0 } = {}) {
  if (!query) return [];
  const feed = {
    id: 'gnews_dynamic',
    name: 'Google News (dynamique)',
    url: 'https://news.google.com/rss/search?q=' + encodeURIComponent(query) + '&hl=fr&gl=FR&ceid=FR:fr',
    lang: 'fr', tags: ['search', 'fallback'],
  };
  try {
    const items = await fetchFeed(feed);
    log.info('Google News RSS : ' + items.length + ' résultat(s) pour « ' + query.slice(0, 40) + ' »');
    return items.slice(0, limit);
  } catch (e) {
    log.warn('Google News RSS indisponible : ' + e.message);
    return [];
  }
}

/**
 * Veille avec fallback automatique en cascade :
 *   1. Flux RSS classiques (news())
 *   2. Si < 2 résultats → Google News RSS (searchGoogleNewsRSS)
 *   3. Si encore < 2 → DuckDuckGo News (searchDuckDuckGoNews)
 *   4. Fusion, déduplication, filtrage par pertinence
 * Garantit qu'on trouve TOUJOURS de la matière première pour le script.
 */
async function newsWithFallback({ query = '', limit = 6, sources: srcIds = [], maxAgeHours = 0 } = {}) {
  // 1. Flux RSS
  let items = [];
  try {
    items = await news({ query, limit, sources: srcIds, maxAgeHours });
  } catch (e) { log.warn('RSS indisponible : ' + e.message); }

  // 2. Google News si pas assez
  if (items.length < 2 && query) {
    log.info('RSS insuffisant (' + items.length + ') — bascule Google News');
    try {
      const gnews = await searchGoogleNewsRSS(query, { limit: 20 });
      items = [...items, ...gnews];
    } catch (e) { log.warn('Google News échoué : ' + e.message); }
  }

  // 3. DuckDuckGo si encore pas assez
  if (items.length < 2 && query) {
    log.info('Encore insuffisant (' + items.length + ') — bascule DuckDuckGo News');
    try {
      const ddg = await searchDuckDuckGoNews(query, { limit: 20 });
      items = [...items, ...ddg];
    } catch (e) { log.warn('DuckDuckGo échoué : ' + e.message); }
  }

  // 4. Déduplication par lien
  const seen = new Set();
  let unique = items.filter(i => {
    const key = (i.link || i.title || '').toLowerCase().slice(0, 100);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // 5. Filtrage par pertinence si on a une query
  if (query && unique.length > 0) {
    unique = filtrerParPertinence(unique, query, 0.35);
  }

  return unique.slice(0, limit);
}

module.exports = {
  FEEDS, news, article, extractArticleHtml, trends, parseFeed,
  // exposés pour les tests d'isolation du sujet
  pertinenceArticle, filtrerParPertinence, nomsPropres, motsUtiles,
  newsEnhanced, gdeltTrending,
  searchDuckDuckGoNews, searchGoogleNewsRSS, newsWithFallback,
  FEEDS, FEEDS_LIGNE,
};
