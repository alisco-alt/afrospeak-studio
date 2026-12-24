'use strict';
const assert = require('assert');
const sources = require('../lib/sources');

let ok = 0, ko = 0;
function test(name, fn) {
  try { fn(); ok++; console.log('  ok  ' + name); }
  catch (error) { ko++; console.log('  KO  ' + name + ' — ' + error.message); }
}

const paragraph = 'Les autorités et les représentants du secteur ont publié les nouveaux chiffres après plusieurs semaines de consultations. '
  + 'Le rapport précise que les investissements productifs ont progressé dans plusieurs régions et décrit les mesures prévues pour soutenir les entreprises locales. '
  + 'Les responsables ont également détaillé les critères retenus, les échéances de mise en œuvre et les mécanismes de suivi. '
  + 'Des entreprises indépendantes ont confirmé que les données couvrent plusieurs périodes et distinguent les annonces des résultats déjà observés. '
  + 'Les analystes interrogés rappellent que les comparaisons doivent tenir compte des changements de méthode et des écarts entre secteurs. '
  + 'Le document présente enfin les limites des estimations et précise quelles informations restent à confirmer au prochain trimestre.';
const html = `<!doctype html><html><head>
<meta content="Titre économique vérifié" property="og:title">
<meta content="Le Quotidien" property="og:site_name">
<meta content="https://cdn.example.test/lead.jpg" property="og:image">
<meta content="2026-11-30T10:00:00Z" property="article:published_time">
<title>Titre de repli</title></head><body>
<nav><p>${paragraph}</p></nav>
<article><h1>Titre affiché</h1><p>${paragraph}</p>
<div class="related-sidebar"><p>Articles recommandés et contenus connexes à ne pas traiter comme le corps rédactionnel.</p></div>
<p>${paragraph}</p><img data-src="/photos/meeting.jpg" alt="Réunion de travail"></article>
<aside><p>${paragraph}</p></aside></body></html>`;

test('l’extraction d’article isole les paragraphes éditoriaux des rubriques annexes', () => {
  const article = sources.extractArticleHtml(html, 'https://www.example.test/article/');
  assert.equal(article.title, 'Titre économique vérifié');
  assert.equal(article.site, 'Le Quotidien');
  assert.equal(article.published, '2026-11-30T10:00:00.000Z');
  assert.equal(article.textStatus, 'body_extracted');
  assert.ok(article.words >= 80);
  assert.ok(article.text.includes('investissements productifs'));
  assert.ok(!article.text.includes('Articles recommandés'));
  assert.ok(!article.text.includes('Réunion de travail'));
  assert.equal(article.image, 'https://cdn.example.test/lead.jpg');
  assert.equal(article.images[0].url, 'https://www.example.test/photos/meeting.jpg');
});

test('une page de modules annexes ne devient pas un faux corps intégral', () => {
  const page = `<html><body><main><div class="newsletter"><p>${paragraph}</p></div>
    <nav><p>${paragraph}</p></nav><p>Lire aussi nos autres analyses économiques ici.</p></main></body></html>`;
  const article = sources.extractArticleHtml(page, 'https://example.test/');
  assert.equal(article.words, 0);
  assert.equal(article.textStatus, 'insufficient_article_body');
});

test('plusieurs gabarits HTML réalistes fournissent un corps substantiel sans compter les modules annexes', () => {
  const variants = [
    `<article><h1>Rapport</h1><p>${paragraph}</p><aside><p>Voir aussi nos dossiers recommandés.</p></aside></article>`,
    `<main><div class="article-content"><p>${paragraph}</p></div><div class="related-stories"><p>${paragraph}</p></div></main>`,
    `<body><div class="story-body"><p>${paragraph}</p></div><footer><p>${paragraph}</p></footer></body>`,
  ];
  for (const [index, markup] of variants.entries()) {
    const article = sources.extractArticleHtml(markup, `https://publisher-${index}.example.test/story`);
    assert.equal(article.textStatus, 'body_extracted', `gabarit ${index + 1}`);
    assert.ok(article.words >= 80, `gabarit ${index + 1} doit dépasser le seuil substantiel`);
    assert.ok(!/Voir aussi|recommandés|related-stories/i.test(article.text), `gabarit ${index + 1} exclut les modules annexes`);
  }
});

test('le RSS retient le média éditeur et ne casse pas sur une date invalide', () => {
  const xml = `<rss><channel><item><title>Investissements au Sénégal</title>
    <link>https://news.google.com/rss/articles/demo</link>
    <description><![CDATA[Un résumé éditorial utile.]]></description>
    <pubDate>not-a-date</pubDate><source url="https://journal.example">Journal Exemple</source>
    </item></channel></rss>`;
  const [item] = sources.parseFeed(xml, { id: 'gnews_dynamic', name: 'Google News', lang: 'fr', tags: [] });
  assert.equal(item.source, 'Journal Exemple');
  assert.equal(item.publisherUrl, 'https://journal.example');
  assert.equal(item.date, null);
  assert.equal(item.textStatus, 'rss_summary');
  assert.match(item.summary, /résumé éditorial/);
});

console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
process.exit(ko ? 1 : 0);
