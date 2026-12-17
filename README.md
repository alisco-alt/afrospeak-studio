# 🎬 AfroSpeak Studio

**Studio local-first de production vidéo documentaire.** L’interface Node/Express
et les rendus sont conçus pour s’exécuter sur votre ordinateur. La production
complète dépend toutefois des binaires, moteurs d’inférence, voix et sources
média effectivement installés/configurés; leur présence n’est jamais présumée.

## Miniatures PNG locales

Activez `--thumbnail` pour générer, en plus de la vidéo, deux miniatures
Remotion (1280×720 et 1080×1920). La photo réelle provient du storyboard ;
le titre peut être fourni avec `--thumbnail-title` (3 à 6 mots). Une option
d'interface et l'API sont disponibles, avec fichiers d'attribution séparés.
Installation, droits, conditions de licence Remotion et exemples :
[MINIATURES.md](MINIATURES.md).


> 🚀 **Déploiement gratuit en 25 min** → voir **[DEPLOIEMENT.md](DEPLOIEMENT.md)**
> Render (conteneur) + Neon (base) + Cloudflare R2 (vidéos) + Groq (IA) = **0 €/mois**

---

## Deux façons de l'utiliser

| Mode | Commande | Pour qui |
|---|---|---|
| **Studio local** | `npm start` puis ouvrez `http://localhost:7860` | Interface personnelle sans écran de connexion; projets et fichiers locaux par défaut |
| **CLI autonome** | `node index.js --topic "…"` | production en lot, pilote automatique |

```bash
npm ci --ignore-scripts
npm start                  # interface locale : http://localhost:7860
npm run doctor             # diagnostic opérationnel des composants
```

`npm start` utilise le profil local : propriétaire unique sans login, stockage
local et écoute sur `127.0.0.1`. Les appels LLM distants restent bloqués par
défaut; avec `AFROSPEAK_ALLOW_CLOUD=1 npm start`, la cascade est verrouillée
sur les modèles marqués gratuits d’OpenRouter/Groq. Les fournisseurs de voix
payants restent désactivés. Le lancement de l’interface ne signifie pas que
les dépendances de production vidéo sont installées. Voir
[Démarrage local-first Ubuntu](docs/LOCAL-FIRST-UBUNTU.md) pour les prérequis
et la distinction entre moteurs présents et fonctionnels.

---

## Architecture applicative (déploiement distant optionnel)

| Couche | Fichier | Rôle |
|---|---|---|
| **Comptes** | `lib/auth.js` | JWT HS256 + bcrypt, cookie httpOnly |
| **Base** | `lib/db.js` | Neon Postgres, repli JSON local |
| **File** | `lib/queue.js` | 1 rendu à la fois (contrainte 512 Mo) |
| **Stockage** | `lib/storage.js` | Cloudflare R2 / S3, purge du disque éphémère |
| **API SaaS** | `lib/webapp.js` | inscription, quotas, polling de progression |
| **Conteneur** | `Dockerfile` | Node + FFmpeg + yt-dlp + Chromium |

---

## Démarrage local

Le guide complet (prérequis Ubuntu, stockage local, accès cloud et tailles des composants) est dans [docs/LOCAL-FIRST-UBUNTU.md](docs/LOCAL-FIRST-UBUNTU.md). Pour lancer l’interface après l’installation des dépendances : `npm start`.

Pour une production CLI :

```bash
node index.js --topic "Le cacao ivoirien face à la flambée des prix" \
              --format vertical --style brut --minutes 1
```

Le serveur et l’interface démarrent sans clé API. La production complète, elle,
exige les outils média locaux (FFmpeg/FFprobe, Tesseract pour le QC OCR), une
voix disponible, un modèle de vision fonctionnel et des médias réellement
accessibles/licenciés. Sans ces prérequis, le studio doit afficher l’étape
bloquée; un démarrage réussi ne prouve pas qu’un MP4 peut être produit.

### Fournisseurs cloud : désactivés par défaut en mode local

Le mode `npm start` ne contacte pas le LLM cloud par défaut. Une clé API
présente dans `.env` ne vaut pas autorisation de l’utiliser. Pour une session
autorisée, `AFROSPEAK_ALLOW_CLOUD=1 npm start` active uniquement OpenRouter et
Groq, et uniquement les modèles déclarés gratuits; le texte du projet est alors
envoyé à ces fournisseurs, dont les quotas/conditions peuvent évoluer. Les
clés se saisissent dans Réglages → Configuration ou dans un `.env` non partagé.
Les TTS OpenAI/ElevenLabs demandent séparément `AFROSPEAK_ALLOW_PAID=1`. La
vision cloud reste soumise à son opt-in `VISION_ALLOW_CLOUD=1`.

---

## 🧠 Architecture

| Module | Rôle |
|---|---|
| `index.js` | **Orchestrateur CLI** — enchaîne les 6 étapes de bout en bout |
| `server.js` | **Serveur web** — API REST + interface + routes SaaS |
| `lib/llm.js` | **LLM local** — Ollama / DeepSeek-R1, raisonnement, hors ligne |
| `lib/scriptwriter.js` | Écriture du script : hook, développement, CTA |
| `lib/sources.js` | Veille : 23 flux RSS (actu + **ligne éditoriale**) + extraction d'articles |
| `lib/ligne.js` | **Ligne éditoriale** — émancipation, unité, souveraineté : boussole des sujets |
| `lib/tts.js` | Voix off + **timings mot à mot** |
| `lib/media.js` | Banques libres : Pexels, Pixabay, Unsplash, Openverse, Wikimedia, NASA |
| `lib/social.js` | **Scraping réseaux sociaux & archives** avec cookies de session |
| `lib/renderer.js` | Montage FFmpeg : Ken Burns, transitions, mixage |
| `lib/captions.js` | Sous-titres ASS calés sur la voix |
| `lib/overlays.js` | Incrustations : crédits, titres, cartes chiffres, lower-thirds |
| `lib/music.js` | Lit musical généré (aucun droit) |
| `lib/autopilot.js` | Production en continu |
| `server.js` | API REST + SSE + interface web |

---

## 1️⃣ Scripts par IA locale gratuite (Ollama / DeepSeek)

Le studio privilégie un **modèle de raisonnement installé sur votre machine** :
pas de clé, pas de quota, pas d'envoi de données.

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama pull deepseek-r1:7b       # ~4,7 Go — recommandé (raisonnement)
ollama serve
```

Détection et priorité automatiques :
`deepseek-r1` › `qwq` › `qwen3` › `qwen2.5` › `llama3.x` › `mistral` › `gemma`

Le bloc `<think>…</think>` des modèles de raisonnement est retiré
automatiquement, et le JSON est extrait même si la réponse est bruitée.

**Chaîne de repli** (jamais de blocage) :
1. Ollama local
2. Serveur local compatible OpenAI (llama.cpp, LM Studio, vLLM)
3. Clé distante si vous en avez configuré une
4. **Moteur AfroWriter** intégré — templates + matière RSS

---

## 2️⃣ Médias : banques libres + réseaux sociaux

### Sources ouvertes (aucune configuration)
Openverse (~700 M médias CC), Wikimedia Commons, Internet Archive, NASA,
Mastodon. Avec clés facultatives : Pexels, Pixabay, Unsplash.

### Scraping réseaux sociaux avec cookies de session

Basé sur **yt-dlp** et **gallery-dl** (libres) :

```bash
pip install yt-dlp gallery-dl
```

| Plateforme | Outil | Session |
|---|---|---|
| Internet Archive, Mastodon, Reddit, YouTube | natif / yt-dlp | ouverte |
| X (Twitter), Instagram | gallery-dl | cookies requis |
| TikTok, Facebook | yt-dlp | cookies requis |

**Injection de cookies** — deux méthodes :

1. **Fichier** : extension « Get cookies.txt » → collez le contenu dans
   *Réseaux & archives → Sessions & cookies*. Le format simple
   `auth_token=xxx; ct0=yyy` est aussi accepté et converti automatiquement.
2. **Navigateur local** : `--browser chrome` (ou firefox, edge, brave, safari)
   lit directement la session ouverte.

L'expiration des cookies est détectée et signalée avant toute requête.

```bash
node index.js --topic "Port d'Abidjan" --social \
              --platforms archive,mastodon,x --browser chrome \
              --accounts x:@AgenceEcofin,youtube:@BrutOfficiel
```

Les archives longues sont automatiquement **découpées en extraits courts**
(~20 s) exploitables en b-roll.

---

## 3️⃣ Montage et synchronisation

- **Durée de chaque plan = durée réelle de sa narration.** L'image suit le mot.
- **Ken Burns** : zoom/pan déterministe et varié (in, out, left, right, up, down).
- **Transitions** par style : cut sec (Brut), fondu (Écofin), zoom (Money Radar).
- **Auto-crop** des bandes noires sur les vidéos sources.
- **Mixage** : voix compressée + normalisée (EBU R128, −16 LUFS), musique
  auto-duckée par *sidechain*.
- Limitation automatique des threads FFmpeg pour ne pas saturer les petites machines.

### Synchronisation mot à mot

| Fournisseur | Précision |
|---|---|
| ElevenLabs | **exacte** (timings caractère par caractère) |
| Google TTS (gratuit) | mesurée par segments courts (~±80 ms) |
| OpenAI | estimée pondérée |

Les timings alimentent à la fois les sous-titres incrustés et le fichier `.srt`.

---

## 4️⃣ Incrustations et gestion des droits

### Sous-titres dynamiques — mode « nuage » (pop)
**Le style des grands shorts verticaux** : un nuage arrondi (jaune par
défaut) suit le mot PRONONCÉ à l'instant, posé au **pixel près** — chaque
mot est mesuré avec le vrai TTF (aller-retour FFmpeg, ~30 ms pour toute
la vidéo), plus aucune estimation. Chiffres et montants en or, noms
propres et sigles en cyan, mots forts (« record », « flambée »…)
surlignés, micro pop d'échelle à l'ouverture de chaque groupe.
Disponible dans tous les styles verticaux (`viral`, `bankable`, `brut`,
`impact`) ; `karaoke`, « un mot à la fois » et « par phrase » restent
disponibles. Réglages : `CAPTION_PILL_TAIL` (tenue du nuage après le
mot), `CAPTION_PILL=0` (désactiver), `captionPill: 'brand'` (couleur de
marque). Karaoké mot surligné, un mot à la fois, ou par phrase. Police
grasse, contour noir, voile sombre pour la lisibilité. La largeur des
lignes est calculée sur les **métriques réelles des polices** : jamais de
débordement.

### ⚖️ Crédit source obligatoire

Chaque média affiche dans un coin, en petits caractères semi-transparents :

```
Source : @AgenceEcofin / X
Source : PeriscopeFilm / Internet Archive
```

- Coin réglable (4 positions), 4 tailles.
- Le compte d'origine est **conservé à chaque étape** de la collecte.
- Les crédits complets (auteur, licence, URL) sont aussi écrits dans le
  fichier `_youtube.txt` prêt pour la description.

> **Avertissement.** Les médias issus des réseaux sociaux restent la propriété
> de leurs auteurs. Le crédit incrusté ne vaut pas licence. Réservez cet usage
> au **court extrait cité** à des fins d'information ou de commentaire, et
> retirez tout média sur demande de l'ayant droit. Pour un usage commercial
> sans risque, privilégiez les banques libres (Pexels, Pixabay, Openverse).

---

## 5️⃣ Robustesse

Chaque appel réseau et chaque commande FFmpeg est encapsulé :

- **FFmpeg** : code de sortie et stderr capturés, message d'erreur lisible.
- **Scraping** : diagnostic automatique — cookies expirés, limite de requêtes,
  blocage IP, média supprimé — sans jamais interrompre la production.
- **Budget temps** : le scraping s'arrête au bout de 3 min et bascule sur les
  banques libres.
- **Repli en cascade** : LLM → AfroWriter · ElevenLabs → OpenAI → Google →
  silence calibré · réseaux → banques libres → fond dégradé.
- **Pertinence** : un visuel hors sujet est rejeté au profit d'une banque libre.
- **Reprise** : chaque plan déjà rendu est réutilisé si on relance un projet.

---

## 📋 Commandes

```bash
node index.js --doctor                    # diagnostic complet
node index.js --topic "Sujet" --style brut --format vertical
node index.js --auto --count 3            # 3 sujets choisis dans la veille
node index.js --watch --every 180         # production en continu
node index.js --serve --port 7860         # interface web
node index.js --list                      # vidéos produites
node index.js --help
```

### Options principales

| Option | Valeurs |
|---|---|
| `--format` | `landscape` (16:9), `vertical` (9:16), `square` |
| `--style` | `ecofin`, `brut`, `moneyradar`, `doc` |
| `--minutes` | durée cible |
| `--quality` | `draft`, `high`, `max` |
| `--captions` | `karaoke`, `word`, `phrase`, `none` |
| `--social` | active le scraping réseaux/archives |
| `--platforms` | `archive,mastodon,reddit,x,tiktok,instagram,youtube` |
| `--browser` | `chrome`, `firefox`, `edge`, `brave`, `safari` |
| `--accounts` | `x:@compte,tiktok:@compte` |
| `--credit-corner` | `bottom-right`, `bottom-left`, `top-right`, `top-left` |
| `--credit-size` | `tiny`, `small`, `medium`, `large` |

---

## 📦 Livrables par vidéo

```
output/
├── mon-sujet_a1b2c3.mp4            # master H.264 + AAC, faststart
├── mon-sujet_a1b2c3.srt            # sous-titres YouTube
├── mon-sujet_a1b2c3_thumb.jpg      # miniature
└── mon-sujet_a1b2c3_youtube.txt    # titre, description, tags, CRÉDITS
```

---

## 🎨 Styles de montage

| Style | Inspiration | Plans | Sous-titres |
|---|---|---|---|
| **ecofin** | Agence Écofin | 5–9 s | phrase, sobre |
| **brut** | Brut | 1,8–3,4 s | karaoké géant |
| **moneyradar** | Money Radar | 2,6–5 s | karaoké, grade sombre |
| **doc** | documentaire | 7–12 s | discret, Ken Burns lent |

---

## 🔧 Prérequis

- **Node.js ≥ 18** (FFmpeg et FFprobe sont installés par npm)
- *Optionnel* : Ollama (scripts IA), `pip install yt-dlp gallery-dl` (réseaux sociaux)

Licence : usage personnel et éditorial. Respectez les droits des médias tiers.

## Mission 8 — production locale avec livraison bloquée par le QC

```bash
# Une fois : dépendances système + modèle Piper (voir MISSION8-QUALITE.md)
bash scripts/setup-local-production.sh
PATH="$PWD/.venv/bin:$PATH" npm run produce -- \
  --script examples/mission8-abidjan.json \
  --piper-model data/models/fr_FR-siwis-medium.onnx \
  --output output/abidjan.mp4 --strict
```

Cette voie isolée ne charge aucun fournisseur cloud. Elle livre le MP4 seulement
après le PASS du gate local ; elle refuse plutôt que de livrer un fond de secours
hors sujet. TXT/JSON, sourcing Commons libre ou `--offline`, reprises bornées,
rapports JSON + texte, crédits et manifeste d'empreintes.

**Portée et limites du QC, installation, scripts et preuve :
[MISSION8-QUALITE.md](MISSION8-QUALITE.md).** Le score n'est pas une certification
artistique ; la géographie est contrôlée via les métadonnées, le watermark par OCR.
