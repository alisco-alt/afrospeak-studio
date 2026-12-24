# Correctifs ciblés après essai Ubuntu — 7 décembre 2026

## Portée et limite de preuve

Cette passe corrige des causes vérifiables dans le dépôt et ajoute des tests de non-régression. Je n’ai pas accès à l’installation Ubuntu de l’utilisateur et n’ai lancé ni production pilote réelle ni appel aux fournisseurs externes. Aucun MP4 n’a été produit ici. Le message rapporté (`_postCoverageDeadlineAt is not defined`) n’a donc pas été reproduit sur cette machine : le correctif de scope est testé par contrat de code, pas par un run complet qui atteint réellement l’admission QC.

## Défauts corrigés

### Deadline post-couverture et erreurs contextualisées

- `_postCoverageDeadlineAt` et son calcul de temps restant étaient dans le bloc `try` de `run()`, plus étroit que la fonction d’orchestration. L’état reste local à chaque exécution — pas de variable globale — mais se trouve maintenant dans le scope de `run()`, avant le `try`, afin que toutes les étapes/callbacks de cette exécution partagent exactement la même échéance.
- Le gestionnaire d’erreur conserve le message original et l’étape active : `p.error`, l’historique d’étape et le journal indiquent désormais `[étape] erreur`. Cela rend notamment une `ReferenceError` exploitable sans en masquer la cause.
- Tests : le contrat vérifie que la déclaration précède le `try`, que l’échéance est initialisée après cette déclaration et que l’erreur reçoit son nom d’étape. Cela ne remplace pas la reproduction du run Ubuntu.

### Collecte, extraction et qualification des sources

- Le parseur RSS tolère les dates mal formées (stockées comme absentes au lieu de faire tomber le flux) et conserve le nom/URL de l’éditeur `<source>` de Google News au lieu d’attribuer à tort tous les articles à l’agrégateur.
- L’extracteur HTML lit les métadonnées même si les attributs `meta` ne sont pas dans un ordre précis, privilégie `<article>`, puis `<main>`, et écarte scripts, navigation, menus, formulaires, pieds de page et modules annexes identifiés comme recommandations/publicité.
- Un texte de plus de 80 mots extrait des paragraphes est marqué `body_extracted` — cela signifie « corps substantiel extrait », pas « article entier certifié ». Un extrait RSS garde le statut `rss_summary`; un téléchargement incomplet/échoué est journalisé avec son URL et son erreur, et son extrait n’est jamais présenté comme intégral.
- Le seuil `SOURCES_MIN_VERIFIED` (défaut : **2 éditeurs distincts avec corps substantiel extrait**) mesure une couverture minimale de lecture, pas un recoupement de faits. `sourceCoverage` sépare maintenant articles retenus, tentatives de téléchargement, pages téléchargées, corps substantiels, éditeurs distincts et `factsActuallyCrossChecked: 0`; l’interface montre également la limite. Une seule source substantielle — même primaire/officielle — est signalée explicitement, sans fausse revendication de corroboration. Une source officielle est acceptée comme matière, mais ne remplace pas une source indépendante.
- Les requêtes de rédaction étiquettent clairement les résumés RSS, corps extraits et extraits de statut inconnu.

### Provenance visuelle et décompte de timeline

- Les photos trouvées dans le HTML d’un article ne reçoivent plus la fausse licence « Crédit source de presse ». La source et la page restent traçables, mais auteur/licence sont laissés absents et `licenseStatus: unknown`; le contrôle strict échoue fermé tant que ces droits ne sont pas documentés.
- Le contrôle strict préflight maintenant le modèle vision avant collecte média ou extraction de frames; l’absence du fournisseur/modèle bloque la production et apparaît dans le projet/interface. Le rapport persiste le fournisseur et l’ID sélectionnés, le type de requête et la preuve tarifaire disponible. La sélection automatique n’inclut plus Groq; Groq exige `VISION_ALLOW_PAID=1` explicite et n’est pas présenté comme gratuit, car le tarif/quota gratuit réel du compte n’est pas démontré. Les verdicts par plan restent liés aux frames et n’admettent que `MATCH`.
- La timeline persiste ses décomptes après voix, segmentation sémantique, expansion des séquences, coupes de densité et nombre final de plans. Son résumé distingue plans narratifs, cartons titre, bandeaux, callouts, éléments à l’écran, mots de sous-titres et transitions : les overlays/sous-titres ne sont pas additionnés comme des plans.
- `timeline.planCounts` conserve le script initial, l’après-segmentation, l’après-expansion, l’après-coupes de durée et le total final. Le test représente explicitement 14→36 puis exécute les coupes réelles du helper de durée sur 36 plans pour obtenir 69; il n’exécute pas la segmentation sémantique d’un vrai projet et ne prouve donc pas que ces mêmes nombres seront atteints sur Ubuntu. Les valeurs réelles de l’installation utilisateur restent à recueillir.

### Conservation locale

- En profil `AFROSPEAK_LOCAL_MODE=1`, `pruneLocal()` ne supprime plus les sorties et l’interface ne purge plus automatiquement le dossier de travail à la fin d’un rendu. Le statut stockage indique que les fichiers sont sur le disque local et recommande de sauvegarder `data/` et `output/`.
- La conservation locale n’est pas une sauvegarde matérielle : il faut sauvegarder ces dossiers avant migration, réinstallation ou panne du disque.

## Fichiers modifiés pour cette passe

- `lib/pipeline.js`, `lib/webapp.js`, `public/index.html` — couverture documentaire séparée, préflight vision avant médias, identité/coût demandé et affichage des statuts; compteurs de timeline.
- `lib/visionProvider.js`, `lib/verifiedMedia.js`, `lib/llm.js`, `scripts/start-local.sh` — opt-ins stricts, refus des identifiants non prouvés gratuits, Groq non automatique/non gratuit par défaut; avant génération OpenRouter, le tarif courant doit aussi être zéro dans les postes catalogue `prompt`, `completion`, `request` et dans tout poste supplémentaire déclaré. La preuve catalogue et le modèle exact remontent sur le résultat direct LLM; la vérification est mise en cache 5 minutes.
- `lib/scriptwriter.js` — provenance de la matière marquée comme non vérifiée indépendamment; accroche/fidélité/non-remplissage testés.
- `package-lock.json` — correctifs runtime compatibles, sans changement de spécification npm du `package.json`.
- Tests ciblés ajoutés/renforcés : `test-source-coverage.js`, `test-vision-preflight.js`, `test-timeline-counts.js`, `test-sources-extraction.js`, `test-llm-free-only.js`, `test-c456-matiere-boussole.js` et contrats vision.

Le dépôt contenait déjà de nombreuses modifications suivies et non suivies avant cette passe; elles ont été conservées.

## Validation effectuée dans le sandbox

- `npm ci --ignore-scripts` : versions lockées installées sans scripts de téléchargement de binaires; `package-lock.json` est resté inchangé par l’installation.
- Les quatre vulnérabilités runtime initiales ont été traitées par des versions patch/minor compatibles dans le lockfile : Express 4.22.2→4.22.3, body-parser 1.20.6→1.20.9, proxy-addr 2.0.7→2.0.8 et qs 6.15.3→6.16.3. `cross-spawn` (outil ESLint dev) est passé à 7.1.2. `npm audit --omit=dev` rapporte **0 vulnérabilité runtime**.
- `npm audit` rapporte encore **5 vulnérabilités modérées de développement** via ESLint 8.57.1, file-entry-cache, flat-cache, glob et rimraf. Le correctif npm annoncé est ESLint 10.17.0 (changement majeur, Node ≥20.19), incompatible avec le contrat actuel Node ≥18 sans migration/test. Aucune mise à jour majeure/forcée n’a été faite.
- `npm test` : **797 assertions OK, 0 KO sur 61 suites** (suite complète après ces changements); ce résultat ne prouve pas un rendu Ubuntu.
- `node tests/test-local-first-launch.js` : **10 OK**, y compris serveur HTTP local et garde d’origine.
- `node tests/test-llm-free-only.js` : **8 OK**; deux mocks contrôlent le tarif du catalogue (refus avant complétion si un poste est payant, puis propagation des prix zéro et du modèle exact).
- Préflight d’intégration : sélection vision absente simulée bloque `run()` avant collecte média; le fournisseur n’a été contacté que par mock.
- `node --check` sur les fichiers JavaScript touchés, `bash -n scripts/start-local.sh` et `git diff --check` passent.
- Aucun fournisseur LLM/voix/vision/média réel n’a été appelé. Les tests de modèle/tarif/faits sont des fixtures/mock; aucun modèle gratuit n’a été invoqué ni qualifié par une réponse en direct.
- `npm audit --omit=dev` : 0 vulnérabilité runtime; audit complet : 5 modérées dev-only, détails ci-dessus.
- Dans ce sandbox (pas l’Ubuntu utilisateur), `ffmpeg`, `ffprobe` et `tesseract` ne sont pas disponibles; aucun MP4 n’a été produit et aucune qualification multimédia Ubuntu n’est revendiquée.

## Contrôles conseillés sur Ubuntu (sans réinstallation)

Depuis la racine du dépôt mis à jour :

```bash
node --version
ffmpeg -version
ffprobe -version
tesseract --list-langs
npm ci --ignore-scripts
npm test
npm run doctor
```

`npm run doctor` est un diagnostic; selon la configuration, ses sondes de veille peuvent accéder au réseau. Aucun secret ne doit être copié dans un ticket/rapport. Vérifier dans l’interface Réglages que le fournisseur/modèle réellement sélectionné est gratuit et autorisé avant d’activer l’opt-in cloud; un test de configuration ne prouve pas une génération.

Après tests, une production pilote économique courte ne peut être déclarée réussie que si le pipeline termine et que l’opérateur contrôle le MP4 obtenu, son audio/synchronisation, ses crédits, le rapport de vérification visuelle et le QC final. Cette passe ne fournit pas de chemin MP4, car aucun rendu n’a été produit.

## Éléments qui ne sont pas démontrés (ne pas assimiler aux tests)

- Deadline post-couverture : le code garde une déclaration englobante et passe `deadlineAt` aux callbacks observés; le test existant contrôle surtout la structure source. **Pas de test dynamique de `run()` prouvant que tous les appels asynchrones QC partagent cette valeur ni reproduction de longue durée**; la correction `ReferenceError` n’est pas déclarée définitivement prouvée.
- Sources : les tests d’extraction valident plusieurs structures HTML réalistes et la couverture compte les articles/pages/corps disponibles; la quantité de texte extrait reste une mesure de lecture, pas une vérification indépendante. Pas de démonstration générale de corroboration de faits entre éditeurs distincts. Une source substantielle unique doit rester un avertissement visible; vérifier ce statut sur un run réel.
- Vision : les mocks vérifient l’absence de fournisseur et la barrière de sélection; aucune clé, requête, réponse `MATCH`, image ni droits/licence n’ont été validés en direct. Les cas de médias non décodables, d’URL bloquée et de droits inconnus doivent rester en rejet/revue humaine en mode strict.
- Timeline : 14 → 36 (+22 segmentation) → 69 (+33 coupes durée), overlays exclus dans un test représentatif; le test ne démontre ni la persistance des mêmes chiffres sur une production complète, ni l’absence de dérive dans un vrai projet.
- Scriptwriter : les scénarios de test couvrent accroche/structure/fidélité/non-remplissage; aucun score éditorial ou test humain du contenu d’une production réelle n’est revendiqué.
- Le résultat de succès `costProof` est disponible dans l’API LLM directe. Ce passage n’a pas démontré sa persistance/affichage pour tous les appels encapsulés par `chatJSON` ou dans l’interface de production; aucun appel réel n’a qualifié prix, facturation ou quota du compte.

Pour le seul pilote Ubuntu prévu, suivre `docs/PILOTE-UBUNTU-60-90S.md` et joindre manifeste, sources/crédits, preuve vision, QC et durée obtenue. Aucun fichier de production n’a été créé dans le sandbox.
