# Audit de AfroSpeak Studio — état réel au 7 décembre 2026

> Rapport d’audit historique, conservé comme journal de décision. Il n’est pas la source d’exploitation actuelle. Pour l’état opérationnel, les commandes, le statut des tests, la migration et les limites de production pilote, utiliser `docs/MOTEUR-LOCAL.md` uniquement.

## Résumé exécutif

Le dépôt n'est pas un projet vide à réécrire : il contient un moteur de production substantiel et plusieurs générations de corrections, ainsi que des rendus MP4 de preuve antérieurs. La chaîne principale **brief/script → storyboard → médias → voix → sous-titres → rendu FFmpeg → contrôle qualité** est implémentée. Les modules chargés et les tests unitaires établissent des capacités réelles, mais ne suffisent pas à affirmer qu'une production complète et reproductible fonctionne dans cette session.

Le constat déterminant est l'écart entre la promesse et le chemin réellement présent : le mode sujet et le mode script existent ; l'import de texte/script existe ; **l'import de PDF/document n'existe pas**. Le mode documentaire est aujourd'hui un profil éditorial/style et non une expérience dédiée de chapitres, sources et archives. Le moteur de médias dispose de recherches et de filtres sophistiqués, mais la pertinence de chaque résultat n'est pas vérifiée par un humain ni par une compréhension visuelle fiable. L'interface conserve une branche de progression simulée qui annonce à tort « vidéo terminée » quand son API ne répond pas.

Un autre blocage est de sécurité et de durabilité : l'accès est ouvert par défaut dans `server.js`, des API historiques sensibles ne passent pas par les gardes d'authentification des routes SaaS, et des appels acceptent une URL fournie par l'utilisateur. Il existe déjà une conception de comptes, de quotas, de file et de stockage objet, mais elle cohabite avec le serveur de production locale et n'est pas une barrière globale.

**Décision d'architecture :** conserver la chaîne utile, ne pas effectuer de réécriture générale, traiter d'abord les faux succès et les frontières de sécurité, puis fiabiliser les tests/render worker. N'effacer aucun des 68 modules `lib/` sur la seule base de sa taille. Le point de départ est la branche active fournie par Arena `arena/b1cbdd6e-afrospeak-studio` ; aucune autre branche n'a été créée.

## Méthode et limites

- Inventaire de tous les fichiers suivis (`git ls-files`) : app Express/CLI, 68 modules `lib/`, 46 suites `tests/`, 29 sources/outils Remotion, UI statique, scripts, configurations de déploiement, documents, exemples et preuves vidéo.
- Lecture des manifestes npm, de l'orchestrateur, des routes, du stockage, de la configuration éditoriale, de TTS, des sources/médias, des scripts de production locale et des tests concernés.
- `npm ci --ignore-scripts` a installé les dépendances JS. `npm audit fix` a appliqué les mises à jour compatibles sans migration majeure : le lockfile passe de **9 vulnérabilités (2 critiques, 1 haute, 6 modérées)** à **7 modérées, 0 haute, 0 critique**. Les 7 restantes viennent de l'arbre ESLint 8 / `glob` / `rimraf`; la résolution suggérée par npm exige ESLint 10 et donc une migration majeure, qui n'a pas été forcée.
- `npm run doctor` a réellement démarré. La première version du diagnostic affichait FFmpeg comme disponible même si son binaire était absent : elle absorbait l'erreur d'exécution. Ce faux positif a été corrigé pour vérifier l'exit code de `util.run(FFMPEG, ['-version'])`, et une régression a été ajoutée. FFprobe est bien fourni ; aucun LLM n'est configuré, `edge-tts`, `yt-dlp` ou `gallery-dl` ne sont présents.
- `npm test` a exécuté 47 suites après les corrections de test : **696 assertions réussies, 7 en échec** avec un FFmpeg de test temporaire. Les échecs sont détaillés dans la section Tests ci-dessous.
- Aucun secret fournisseur n'est configuré dans l'environnement de cette session. Les services externes nécessaires à une production éditoriale réelle ne sont donc pas disponibles. Les règles réseau de l'environnement limitent par ailleurs les fournisseurs externes usuels.
- Je n'ai pas lancé de production pilote complète et ne présente pas les MP4 versionnés dans `proofs/` comme un rendu produit aujourd'hui. FFmpeg embarqué ne signifie pas que les ressources/source/voix externes sont disponibles.

## Cartographie du chemin d'exécution

```text
CLI index.js ────────────────┐
                             ├── lib/pipeline.js (orchestrateur principal)
Interface public/index.html ─┘      ├── scriptwriter / redacteurChef / sources / ligne
                                    ├── scriptImporte → storyboard / agentMonteur
                                    ├── media / mediaFetcher / batchSource / archivesVideo
                                    │      / pressePhotos / webScraper / sourcing / entites
                                    ├── tts / edgetts / voiceClone / captions
                                    ├── music / sfx / overlays / motionGraphics / renderer
                                    ├── qualityGate / masterConformity / visualGrade
                                    └── fichiers JSON projet + output / FFmpeg

Autre voie : scripts/produce-local.js → lib/localProduction.js (pipeline local distinct,
Piper requis pour une vraie voix, banques de médias licenciées/repli Wikimedia).

Serveur Express : server.js → routes historiques /api/* + lib/webapp.js (auth,
comptes, quotas, queue, Neon, S3). Les deux voies d'accès et deux modèles de projet
ne sont pas unifiés.

Motion séparé : motion/src/ Remotion + lib/motion.js (pont/API) + scènes JSON.
```

### Composants et classement A–F

| Domaine / composants | Classe | Diagnostic vérifié |
|---|---|---|
| `lib/pipeline.js`, `scriptwriter.js`, `redacteurChef.js`, `scriptImporte.js` | **A à conserver / B à corriger** | Orchestre bien les étapes, sait importer un script sans le réécrire et sauvegarde les étapes. L'orchestrateur concentre presque 8 000 lignes et beaucoup de politiques imbriquées ; la structure est difficile à modifier, mais aucune preuve n'autorise à jeter le moteur. Pas d'import PDF repéré. |
| `lib/tts.js`, `edgetts.js`, `captions.js`, `prononciation.js`, `textmetrics.js`, `edge_tts_helper.py` | **A à conserver / B à corriger** | Plusieurs fournisseurs et alignement/estimation mot à mot. La voie historique peut tomber jusqu'au silence calibré : le fichier produit peut être lisible sans narration effective. En local, Piper est prévu mais dépend d'un modèle hors dépôt. Ne jamais faire passer le silence pour un succès voix. |
| `lib/media.js`, `mediaFetcher.js`, `batchSource.js`, `archivesVideo.js`, `pressePhotos.js`, `webScraper.js`, `sources.js`, `gdelt.js`, `reseau.js` | **A à conserver / C à simplifier** | Recherche multi-source, téléchargement, cache et provenance existent. `mediaFetcher.js` (3 439 lignes) et les couches de collecte se recouvrent partiellement ; leur présence ne prouve ni disponibilité d'une séquence ni correspondance sémantique. Filtrage et enrichissement sont très coûteux. Rester sur les fournisseurs qui passent des tests de bout en bout ; un résultat pauvre doit être signalé et non maquillé. |
| `lib/sourcing.js`, `contexte.js`, `identiteGeo.js`, `entites.js`, `agentMonteur.js`, `masterConformity.js`, `qualityGate.js`, `visualGrade.js`, `qualityAdapter.js`, `filtreEditorial.js`, `citation.js` | **A à conserver / C à simplifier** | Boussole éditoriale AfroSpeak bien documentée dans `ligne.js` et `config.js`, adaptation des requêtes, licences/provenance, admission et QC. La preuve actuelle ne vérifie pas l'image visuellement contre chaque phrase. Les couches de score/admission devraient avoir un contrat unifié et une raison explicite de rejet ; ne pas assouplir les contrôles en les contournant. |
| `lib/renderer.js`, `overlays.js`, `motionGraphics.js`, `lut.js`, `music.js`, `sfx.js`, `ambiance.js`, `autoMotionGraphics.js`, `mediaTransform.js`, `presets.js` | **A à conserver / B à corriger** | Rendu FFmpeg réel avec titres, transitions, sous-titres, mixage et traitements. La dépendance statique FFmpeg répond au `doctor` malgré l'absence de `ffmpeg` dans PATH. Il faut valider un export complet avant d'affirmer le mixage/synchronisation. |
| `motion/` + `lib/motion.js` | **B à corriger / C à simplifier** | Remotion a des composants et scènes réelles, mais le test révèle des scènes embarquées qui ne respectent plus le contrat : types `video` non acceptés, médias d'archives absents (`img/aes/*`, `img/af/*`, `img/mr/*`) et watermark forcé dans une scène. Le pont est une voie secondaire expérimentale, distincte du pipeline FFmpeg. Réparer les assets/contrats ou ne pas la présenter comme prête ; ne pas la supprimer sans décider l'usage. |
| `server.js`, `lib/webapp.js`, `auth.js`, `db.js`, `queue.js`, `storage.js` | **B à corriger / F à reconstruire partiellement** | Express, JWT/bcrypt, comptes, Neon, S3 et file existent. Ils sont en parallèle des routes de projet local. La garde SaaS est appliquée à certaines routes de `webapp`, pas à l'ensemble de l'API historique. Les modèles de persistance/projet et la file en mémoire ne garantissent pas la reprise après redémarrage. À reconstruire comme une frontière de sécurité et un état tâche/projet cohérent, pas comme un nouveau moteur. |
| `public/index.html`, `public/style.css`, `public/auth.html`, `lib/webapp.js` | **B à corriger / D à fusionner** | UI réelle avec sujet, script, découverte, projet, médias et édition du storyboard. API historique et API SaaS présentent des interfaces de production concurrentes. `index.html` inclut encore le simulateur de production et des confirmations d'enregistrement local/non persistant. À fusionner progressivement sur un seul contrat et supprimer toute fausse confirmation. |
| `lib/autopilot.js`, `intelligence.js`, `gdelt.js`, `ligne.js`, flux `sources.js` | **A à conserver / B à corriger** | Veille configurée pour souveraineté, unité/ZLECAf, industrie, ressources et histoire ; la configuration éditoriale réelle est disponible. `doctor` a vu 0 articles lors de l'essai (dans l'environnement restreint), donc la veille de cette session n'est pas validée. Distinguer sources, faits, interprétations et sujets déjà produits avant d'automatiser. |
| `lib/thumbnail.js`, `badge.js`, `aiassets.js`, `voiceClone.js`, réseaux `social.js` et `social-phase1-additions.js` | **B à corriger / C à simplifier** | Briques utiles et parfois intégrées, dépendantes de fournisseurs, cookies ou configurations. La génération de voix clonée et d'illustrations IA requiert une validation de consentement/droit et d'étiquetage ; ne pas activer par défaut. Les réseaux sociaux ne sont pas un fournisseur de médias interchangeables garanti. |
| `scripts/produce-local.js`, `lib/localProduction.js`, `scripts/setup-local-production.sh` | **A à conserver comme voie reproductible / B à corriger** | Chemin local indépendant et plus strict, avec QC et exigence explicite de Piper ou d'un mode dégradé eSpeak. Setup volontaire (ne télécharge rien implicitement à la production). C'est le meilleur candidat pour un pilote reproductible quand ses dépendances locales et médias licenciés sont présentes, mais cela ne remplace pas le parcours web. |
| `tests/` et `proofs/` | **A à conserver / B à corriger** | 46 suites, validations unitaires nombreuses et preuves de rendus antérieurs. Plusieurs tests échouent actuellement ou vérifient le texte source plutôt qu'une production réelle ; les MP4 historiques ne valident pas la tête actuelle de branche. La suite de test doit distinguer unit, integration FFmpeg et e2e fournisseur. |
| Documents racine, `ANALYSE-*`, `CORRECTIFS-*`, `MISSION*`, `ROADMAP*` | **C à simplifier** | Documentation très volumineuse, avec rapports datés et potentiellement obsolètes ; certains constats se contredisent selon la révision. Conserver les rapports d'historique, promouvoir un état courant concis, ne pas archiver/supprimer avant vérification de chaque usage. |
| `lancer_faille.py`, `produire_faille_generale.js`, `reprise_aes3.js`, `verifier_faille.js`, `test_batch.js` | **E candidate, pas supprimée** | Scripts nommés autour de tests/productions ponctuels ; aucun usage utilisateur courant n'a été établi lors de cet audit rapide. Vérifier la référence dans les docs et l'historique avant suppression. |
| `package-lock.json`, `motion/package-lock.json`, Docker/deployment YAML | **B à corriger** | Le lockfile racine est suivi alors qu'une règle `.gitignore` le mentionne ; bonne reproductibilité via `npm ci`, à préserver. Déploiements ciblent `main`, et certaines variables de sécurité sont facultatives/non activées : corriger les valeurs de production après un test de compatibilité du parcours authentifié. |

## Fonctionnalités : promesse contre exécution

| Fonction | État | Fondement / limite |
|---|---|---|
| Idée → script → vidéo | **Implémentée mais non qualifiée end-to-end ici** | API et `pipeline.run()` enchaînent les étapes. Aucun LLM/API n'est configuré dans l'environnement ; la veille a retourné 0 article. |
| Script fourni → vidéo | **Implémentée** | `scriptImporte` conserve le texte fourni mot pour mot et crée des segments/storyboard. Tests d'import verts. Voix et rendu dépendants des fournisseurs et médias. |
| Document/PDF → vidéo | **Absente** | Aucun endpoint/formulaire d'import de document, extraction PDF ni validation de citation n'a été trouvé. Le parseur de script traite texte structuré, pas les fichiers PDF. |
| Documentaire avancé | **Partiel** | Style/profil documentaire et support de chapitres/archives sont présents, mais pas de mode-projet complet avec gestion des sources/chapitres distincte et timeline dédiée. |
| Veille éditoriale | **Partiellement fonctionnelle** | Agrégation RSS/GDELT et identité éditoriale existent ; aucune source disponible dans le test courant. Score de potentiel/anti-répétition et distinction preuve/hypothèse à valider, pas à présumer. |
| Recherche de séquences par segment | **Partielle** | Requêtes par plan, plusieurs banques et provenance. Aucune preuve systématique de vérification sémantique visuelle ; les résultats peuvent être photos/vidéos génériques. |
| Voix et sous-titres | **Partielle, techniquement étayée** | TTS avec plusieurs providers et timing estimé ou précis ; silence de repli possible ; aucun audio produit dans l'audit. |
| Rendu vidéo | **Moteur présent, qualification actuelle manquante** | FFmpeg/FFprobe fonctionnels selon `doctor`; deux fichiers MP4 antérieurs sont suivis dans `proofs/`. Un rendu pilote actuel n'a pas été exécuté. |
| Édition/révision storyboard | **Partielle et exposée** | Routes de remplacement/réouverture et interface présentes. Pas de garantie de reprise persistante en cas de déploiement éphémère. |

## Blocages et défauts à traiter en premier

1. **Faux succès UI (bloquant confiance).** `public/index.html` appelle `simulate()` quand l'API ne répond pas et termine avec « Vidéo terminée (simulation) ». À supprimer/remplacer par une erreur claire et une reprise, sans faux état `done`.
2. **API exposée par défaut.** `server.js` crée automatiquement le propriétaire lorsque `REQUIRE_AUTH` n'est pas `1`. Les routes historiques de config, projets, import URL, autopilot et bibliothèque sont montées après la couche SaaS sans garde générale. `POST /api/config` écrit notamment une configuration. `render.yaml` fixe `DISABLE_SIGNUP=0` et n'active pas `REQUIRE_AUTH`; `koyeb.yaml` ne déclare pas ces garde-fous.
3. **Entrées URL à risque SSRF.** Les endpoints article et remplacement/import de média acceptent des URLs contrôlées par requête. Le traitement doit limiter protocoles/hôtes/résolution IP et vérifier les redirections ; une vérification naïve de l'URL initiale ne suffit pas.
4. **Mode documentaire absent.** L'import de script n'est pas un import de document. Ne pas afficher cette capacité comme prête avant extraction contrôlée, citations et provenance par fragment.
5. **Persistance et reprise incomplètes.** Les projets principaux sont des JSON sur disque (`pipeline.js`), la file est en mémoire (`queue.js`), alors que le stockage local est explicitement qualifié d'éphémère. Le miroir Neon n'est pas le stockage autoritaire du storyboard.
6. **Contrats de rendus parallèles.** Production historique (`pipeline`) et voie locale (`localProduction`) ne partagent pas le même protocole de tâches/dépendances. Remotion ajoute une troisième voie sans validation cohérente des assets embarqués.
7. **Voix fallback silencieuse.** Une exportation peut être valide techniquement, mais ne pas contenir de narration. Cette sortie doit être signalée comme dégradée et ne pas être assimilée à la livraison demandée.
8. **Dépendances vulnérables et vieillissantes.** `npm audit` signale 9 vulnérabilités; `eslint@8` est direct et obsolète. Une mise à jour majeure d'ESLint n'est pas automatique : migration et tests nécessaires.

## Tests exécutés réellement

- `npm ci --ignore-scripts` : succès, 230 paquets installés. `npm ci` avec scripts a échoué ici au téléchargement du binaire `ffmpeg-static` (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`). Pour exercer les tests FFmpeg, j'ai installé temporairement `imageio-ffmpeg` sous `/tmp` (aucun binaire ajouté au dépôt) et lancé `PYTHONPATH=/tmp/afrospeak-imageio npm test`.
- `npm audit fix` : réduction des vulnérabilités à **7 modérées**, aucune haute/critique. `npm audit fix --force` n'a pas été utilisé.
- `npm run doctor` a d'abord révélé un faux positif dans sa propre vérification FFmpeg ; le code a été corrigé. `node tests/test-runtime-diagnostics.js` valide désormais que le diagnostic exécute réellement le binaire. Ce test doit être relancé avec et sans FFmpeg installée.
- `npm test` avec la binaire FFmpeg de test : **696 assertions OK / 7 KO** sur 47 suites.
  - `test-motion-integration.js` : 75/80. Trois scènes ont des images manquantes, `video` est un kind inconnu et le test relève un watermark imposé dans `af-aes-v3`. Ce sont des contrats/assets défectueux réels, laissés visibles.
  - `test-mission8-qc.js` : 67/69 sur cette machine. Deux vérifications de QC réel ne passent pas car le gate exige Tesseract/OCR pour vérifier texte et watermark ; Tesseract n'est pas installé. Les tests fail-closed ne sont pas transformés en faux PASS.
  - `test-visual-grade.js` : passe avec le binaire temporaire. Sans celle-ci, FFmpeg n'est pas dans le PATH et l'intégration échoue.
  - `test-mission13-drip.js` : l'ancien test de comparaison au commit c0075ca (absent du clone) a été remplacé par une vérification des seuils actuels documentés. Il passe désormais (8/8).
  - Le total initial sans dépendances était 607/11 KO ; les dépendances résolvent les suites scope/thumbnail. L'absence de Tesseract et les défauts Motion restent visibles.
- `node tests/test-ui-syntax.js` : **5/5** après retrait de la simulation, des sujets de veille non vérifiés et ajout d'un contrat d'écriture stricte.
- Aucune sonde HTTP de sécurité n'a été lancée dans cette passe pour éviter d'exposer/modifier un compte ou une configuration locale. Les risques rapportés sont établis par le code et les valeurs de déploiement, et doivent être confirmés par des tests isolés avant correction.
- Aucune génération de voix, recherche média réelle, production complète ni contrôle qualité MP4 de livraison n'a été exécuté. Un pilote complet reste **non vérifié**, et ne peut pas l'être honnêtement sans fournisseur vocal/LLM ou matériel vocal local et sources médias accessibles.

## Plan de transformation recommandé

### P0 — confiance et sécurité

- Retirer le simulateur UI et afficher un état d'erreur réel quand l'API est indisponible.
- Protéger uniformément toutes les API de production/configuration, réserver auth aux comptes et exiger le rôle admin pour configuration, veille automatique et opérations globales ; laisser les routes de login/register/me explicitement ouvertes.
- Définir une stratégie sûre et explicite : authentification obligatoire sur déploiement public, mode mono-utilisateur local uniquement sur `localhost` ou protection configurable ; inscrire ces choix dans les blueprints.
- Verrouiller les imports URL (HTTP(S) seulement, IP privées/métadonnées rejetées, contrôle redirection/DNS), ajouter des tests SSRF sans requête réseau réelle.

### P1 — une production vérifiable

- Ajouter un test de rendu court fixture-only : voix de fixture pré-générée non silencieuse, médias locaux déclarés, rendu FFmpeg, SRT et assertions ffprobe/absence de noir/pistes audibles.
- Remplacer le test Motion périmé par des contrats exacts : assets requis suivis, kinds supportés, archivage explicite si non utilisés.
- Mettre en place un contrat commun `{job, project, stage, progress, error, artifacts}` ; ne pas faire de persistance projet basée sur API distante sans config explicite.
- Échouer en erreur explicite si la voix est silencieuse sauf option de prévisualisation dégradée clairement identifiée.

### P2 — périmètre documentaire et simplification

- Construire l'import document comme un vrai flux (PDF/HTML/TXT, texte extrait conservé, provenance/pages, incertitudes) avant d'ajouter le bouton.
- Unifier la recherche média par adaptateurs et scorer avec provenance ; commencer par les providers réellement testés, et montrer les alternatives si le seuil de pertinence n'est pas atteint.
- Découper l'orchestrateur et rationaliser les filtres seulement après que les tests d'intégration décrits existent.
- Conserver Remotion comme rendu de motion design spécialisé si des utilisateurs le demandent ; FFmpeg reste l'unique montage/master actuel tant que Remotion n'a pas un vrai lien temporel à la voix et aux rushes.
- Réviser les dépendances vulnérables par mises à jour ciblées puis vérifier tests/build, sans `npm audit fix --force`.

## Corrections effectuées après le diagnostic

- Retrait du simulateur de production qui créait un projet fictif et affichait « Vidéo terminée (simulation) » ; l'interface indique maintenant clairement qu'aucune production n'a été lancée si l'API échoue.
- Retrait des sujets de démonstration périmés présentés sur la page de veille sans backend. L'interface affiche un état vide et explique qu'aucun sujet vérifié n'a été reçu.
- Ajout de `apiRequire` aux écritures d'identité, configuration, pilote automatique et suppression : l'UI ne confirme plus ces opérations lorsque le serveur ne les a pas validées. Le champ ElevenLabs utilise le nom de clé attendu (`elevenlabs`) ; les réglages de production affichés sont maintenant transmis à l'API lors de l'enregistrement.
- Correction du diagnostic CLI FFmpeg qui absorbait son erreur de démarrage puis imprimait un faux « FFmpeg disponible ».
- Remplacement du test `mission13` qui dépendait de références Git historiques absentes par un contrat explicite des seuils de sourcing actuels.
- Mise à jour ciblée du `package-lock.json` : retrait des avis critiques/hauts sans changement majeur de l'API ; les vulnérabilités de l'arbre ESLint restent ouvertes.
- Ajout de ce rapport d'audit complet. Aucun module métier n'a été supprimé ou réécrit. Les défauts de sécurité, la persistance, la voie documentaire et les assets Motion restent à traiter.

Ces changements sont volontairement limités : ils éliminent des faux succès et rendent le diagnostic honnête sans casser les moteurs de production. La production pilote ne sera déclarée réussie qu'après création et contrôle d'un nouveau fichier vidéo avec narration et provenance réellement vérifiées.
