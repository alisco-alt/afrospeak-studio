# Moteur local AfroSpeak Studio

## Entrée recommandée

**État opérationnel courant :** `docs/MOTEUR-LOCAL.md` est la référence unique pour les commandes, tests et blocages du pilote. `docs/AUDIT-TRANSFORMATION-2026-12-07.md` est un rapport historique, pas la source de vérité courante.

La commande topic/style/channel passe par `index.js` :

```sh
node index.js --topic "Cacao ivoirien" --format vertical --style bankable --minutes 1.5 --channel afrospeak
```

`--topic`, `--format`, `--style`, `--minutes` et `--channel` sont lus dans le brief de production. L’identifiant `afrospeak` est conservé dans le projet (`channelId`) et le profil visuel vient de la configuration AfroSpeak locale. Le dépôt ne contient pas encore de registre de plusieurs chaînes : n’utiliser que `afrospeak` pour le moment.

Cette commande passe par `lib/productionEngine.js`, la même frontière que les routes web et les workers, puis par l’unique orchestrateur principal `lib/pipeline.js`. Elle doit pouvoir terminer script → voix → médias avec provenance → vérification visuelle → montage → contrôle. Toute erreur, absence de verdict exact `MATCH`, média sans provenance ou plan refusé bloque le rendu et laisse `media-verification.json` dans le dossier projet. Le modèle vision par défaut est `auto` : sélection locale Ollama avec capacité `vision` vérifiée, puis modèles OpenRouter multimodaux gratuits dont le catalogue confirme `image` en entrée, puis un modèle Groq vision allowlisté et actif si le cloud a été explicitement autorisé.

L’interface `/api/videos`, les routes historiques de projet et les commandes CLI topic/script appellent toutes `productionEngine.createProject()` et `productionEngine.run()`. `npm run produce` est désormais un wrapper de compatibilité autour du même moteur. La réponse canonique expose statut, progression, historique réel des étapes, erreur et artefacts. L’historique est alimenté par les transitions `setStep()` effectivement exécutées, pas par un pourcentage simulé.

> **La production pilote réelle n’a pas été exécutée** : les blocages constatés et les dépendances manquantes sont listés dans « Production pilote réelle — bloquée, non lancée » plus bas. Aucun résultat de fixture n’est présenté comme un MP4 produit.

## Préparer la machine

1. Installer Node.js 18 ou plus récent, puis les dépendances du dépôt :
   ```sh
   npm ci
   ```
2. Installer FFmpeg et FFprobe sur le système et vérifier leur présence :
   ```sh
   ffmpeg -version
   ffprobe -version
   ```
   Le paquet `ffmpeg-static` ne garantit pas à lui seul que son binaire ait été téléchargé correctement; le diagnostic doit exécuter effectivement le binaire. Attention : la commande `node index.js --doctor` inclut aussi une sonde de veille (jusqu’à trois articles) et a donc un accès réseau; ne pas la confondre avec les tests offline.
3. La vision locale n’est pas obligatoire si un fournisseur compatible existe. `node index.js --doctor` vérifie d’abord les modèles Ollama exposant explicitement la capacité `vision`. Pour une voie locale : installer Ollama, puis `ollama pull qwen2.5vl:7b`; le modèle doit apparaître dans `/api/show` avec `capabilities: [.., "vision"]`. Les modèles text-only sont refusés même s’ils répondent au chat.
4. Configurer le générateur de script et une voix via les fournisseurs déjà supportés par le pipeline. `node index.js --script fichier.txt` et `npm run produce -- --script fichier.txt` sont des entrées compatibles du même moteur; le second est un wrapper de compatibilité. Aucun modèle Piper dédié n’est branché au moteur partagé actuellement.
5. Autoriser l’accès réseau nécessaire aux fournisseurs de médias libres utilisés par `lib/media.js`. La production n’est pas hors ligne; l’option `--offline` est réservée aux fixtures de test et exige `--offline-fixtures <json>`.

La vision Ollama locale ne nécessite pas de clé. OpenRouter ne devient sélectionnable qu’avec une clé et `VISION_ALLOW_CLOUD=1`. Le catalogue doit démontrer `image` en entrée, `text` en sortie, un endpoint retourné par le filtre de disponibilité et des tarifs nuls : les chaînes documentées `"0"` et le nombre `0` sont acceptés; les coûts `prompt`, `completion`, `image` et `request` sont exigés; tout autre coût déclaré et chaque entrée de `pricing.overrides` sont inspectés. Tarif positif, `null`, champ applicable absent, type inconnu ou override non démontré gratuit exclut le modèle. La sélection automatique s’appuie sur ces métadonnées et une préférence de classement, pas sur une liste de noms figée; un modèle multimodal récent peut être découvert sans changement de code. Groq reste opt-in et bloqué tant que l’opérateur n’a pas configuré `VISION_CLOUD_MAX_SPEND_USD` et `VISION_CLOUD_MAX_COST_PER_CALL_USD`; ces réservations conservatrices ne remplacent pas une autorisation de compte. Les clés sont lues depuis `.env` ou `data/config.json`, jamais codées dans le dépôt.

Chaque vidéo fournit quatre frames extraites dans l’intervalle exact contrôlé/monté. Quand le modèle le permet, elles sont envoyées ensemble et chaque résultat JSON porte son index, son verdict, sa raison et une confiance facultative. Le parseur exige quatre indices uniques, verdicts et raisons; aucun verdict global n’est répliqué artificiellement. Seul un refus explicite du fournisseur concernant l’image multiple déclenche quatre appels individuels de secours; une réponse JSON partielle/ambiguë échoue fermée. Ollama, Groq et OpenRouter partagent ce contrat; Groq conserve l’opt-in et son registre de dépense.

## Répartition des responsabilités et limites d’unification

- `lib/media.js` reste l’adaptateur unique des fournisseurs, téléchargements et normalisation.
- `lib/mediaFetcher.js` reste l’admission/recherche plan par plan utilisée par le pipeline historique; `lib/batchSource.js` gère le partage d’un lot/caches et les budgets, `lib/archivesVideo.js` l’accès spécialisé aux archives.
- `lib/sourcing.js` contient les règles éditoriales et les seuils; `lib/agentMonteur.js` arbitre le plan; `lib/pipeline.js` séquence les étapes, persistence projet et export.
- `lib/verifiedMedia.js` ajoute la preuve visuelle stricte et peut chercher des candidats vidéo complémentaires via `media.js` si un segment existant échoue. Les photos sont exclues de cette recherche sauf intention fixe déclarée. Les remplacements web repassent par la validation avant rendu.
- FFmpeg reste l’unique moteur du master principal. Remotion est conservé pour Motion spécialisé/miniatures, pas comme second assembleur documentaire.
- `lib/localProduction.js` conserve encore un chemin de rendu historique utilisé par des tests et des preuves; il n’est plus l’entrée de `index.js` ni de `npm run produce`. Ce module n’est pas supprimé : plusieurs tests l’appellent encore, donc l’inatteignabilité n’est pas démontrée. Le retrait de son implémentation reste un chantier distinct avec migration de ses assertions.

Cette passe ne fusionne pas intégralement les algorithmes sophistiqués du pipeline : le contrat média fait une acquisition complémentaire lorsqu’un candidat historique est absent ou rejeté. La recherche historique et les audits de `mediaFetcher` restent présents pour préserver les budgets et filtres. Il n’est donc pas honnête d’annoncer que tous les mécanismes internes ont déjà été rationalisés.

## Contrat média strict

`lib/verifiedMedia.js` offre une fonction stable d’acquisition à partir de la narration du plan. La narration complète alimente la recherche, puis quatre frames distinctes du candidat sont envoyées ensemble au modèle vision configuré (ou individuellement en secours explicitement détecté). Les verdicts structurés valides sont `MATCH`, `PARTIAL`, `NO_MATCH`, `UNCERTAIN` et `HUMAN_REVIEW`; seul `MATCH` sur chacun des quatre index, accompagné d’une provenance complète, permet l’admission. Réponse incomplète/ambiguë, erreur d’extraction/modèle, provenance incomplète, partiel et incertitude échouent fermés.

Un média admis doit avoir un fichier présent, une URL média, une page source, un auteur, une licence et un fournisseur; les fixtures/illustrations IA sont inadmissibles en production. Le rapport vérifie chaque plan, enregistre les raisons de rejet et empêche une livraison si un plan manque. Les exports de crédits contiennent par plan les URL, l’auteur, la licence, le modèle/verdict et les secondes utilisées. Chaque clip vidéo accepté (fichier d’au moins 1,2 seconde et intervalle source non vide) est contrôlé sur exactement quatre points temporels distincts, tous inclus dans l’intervalle passé au rendu; un refus partiel fait échouer le plan et signale `needsHumanReview`. Le seuil opérationnel est l’unanimité (fraction de frames `MATCH` = 1); ce score mesure la cohérence des échantillons et n’est pas une probabilité calibrée. Une photo doit porter une intention fixe explicite; graphiques/cartes/animations sont étiquetés comme illustratifs et exigent une source de données, jamais comme preuve d’un événement réel.

`--offline --offline-fixtures fixtures.json` ne fait que valider le contrat avec des fichiers locaux; même un `MATCH` fixture ne peut pas être livré comme production. Les suites utilisent des mocks/fixtures et ne font pas de sourcing réel.

## Adaptateur vision et sélection sans présumer du multimodal

`lib/visionProvider.js` est l’unique adaptateur appelé par `verifiedMedia.js`. Il envoie les mêmes prompts et images à Ollama (`/api/chat`), OpenRouter (`/api/v1/responses`) ou Groq (chat completions image_url). Le sélecteur ne suppose jamais qu’un modèle textuel accepte une image : Ollama doit exposer `capabilities: vision` dans `/api/show` ([API officielle](https://docs.ollama.com/api-reference/show-model-details)); OpenRouter est filtré par `architecture.input_modalities` et `output_modalities`, l’endpoint multimodal ([guide image](https://openrouter.ai/docs/guides/overview/multimodal/image-understanding), [catalogue](https://openrouter.ai/docs/api_reference/models)) et des prix égaux à zéro; Groq est limité à l’identifiant `qwen/qwen3.8-27b` dont la [documentation Vision officielle](https://console.groq.com/docs/vision) montre l’entrée image, puis confirmé actif dans `/models`. Les réponses retournent fournisseur et modèle réellement utilisés. Modèle/prix/capacité et accès évoluent : les métadonnées sont consultées en direct, aucun modèle gratuit n’est garanti disponible.

Pour OpenRouter/Groq, définir `VISION_ALLOW_CLOUD=1` dans `.env` marque le consentement explicite à l’utilisation du compte cloud. OpenRouter reste bloqué sauf tarifs explicitement à zéro (`"0"` ou nombre `0`) et endpoints disponibles dont les tarifs et overrides sont tous démontrés gratuits; Groq ne passe qu’avec le plafond journalier et la réservation unitaire configurés et validés par l’opérateur. Le plafond est une réservation estimée, pas un relevé de facturation fournisseur : configurez un coût unitaire maximal conservateur et vérifiez les factures/limites du compte. Sans moteur fonctionnel, le rapport média échoue avec le diagnostic « Aucun moteur de vision fonctionnel »; les contrôles stricts ne sont jamais désactivés. `node index.js --doctor` distingue candidat/capacité annoncée d’une inférence réellement réussie.

`visualSearchPlanWithModel()` utilise le modèle de raisonnement déjà configuré via `lib/llm.js` (local prioritaire, puis fournisseurs explicitement déclarés gratuits, avec `freeOnly`; aucun repli vers fournisseur payant). Il produit une direction JSON validée par schéma : sujet, type temporel/factuel, séquences observables, type de preuve, contexte historique/actuel/générique, motif et requête média par séquence. Les requêtes valides alimentent directement la recherche. Si le moteur est absent ou le JSON invalide, le plan heuristique est conservé et sa sortie porte `planner: heuristic-fallback` ainsi que `fallbackReason`; ce n’est pas présenté comme un raisonnement du modèle. Les candidats sont dédupliqués, téléchargés, comparés aux images et classés; un titre seul ne permet jamais l’admission. Le verdict multi-images examine tous les échantillons : unanimité `MATCH` = conforme; mélange/`PARTIAL` = revue humaine; sortie invalide ou incertaine = échec fermé, jamais de contournement.

Une preuve est réutilisée seulement si le hash du fichier, le hash de narration, le hash de la fiche visuelle (sujet/action/type) et les bornes `sourceIn`/`sourceOut` correspondent, ainsi que le modèle explicitement demandé. Chaque frame admise est échantillonnée dans cet intervalle; le rendu FFmpeg reçoit les mêmes bornes de recherche et de durée. Un remplacement, changement de narration, de contexte ou de plage invalide donc le cache. Le rapport inclut la fiche, les requêtes utilisées, les frames, leurs verdicts, leur raison et le fournisseur/modèle. Les pilotes/automatisations n’acceptent que la conformité stricte `MATCH`.

## Démarrage local exact

1. Depuis la racine : `npm ci`, puis vérifier `node --version` (18+) et `ffmpeg -version` / `ffprobe -version`. Si le téléchargement postinstall de `ffmpeg-static` échoue pour une raison TLS, utiliser `npm ci --ignore-scripts`, installer FFmpeg/FFprobe par le gestionnaire système et configurer `FFMPEG_PATH`/`FFPROBE_PATH`; ne pas désactiver la validation TLS.
2. Lancer `npm start` (alias de `node index.js --serve`) et ouvrir `http://localhost:7860`. L’interface statique et les routes API sont servies par le même processus.
3. Pour le mode connexion, ouvrir `/auth.html`, créer le premier compte depuis « Créer un compte », puis se connecter. Le premier compte de la base devient administrateur; il est conservé dans `data/db.json` en local sans `DATABASE_URL`. Après création, on peut fermer les inscriptions avec `DISABLE_SIGNUP=1`.
4. Pour un seul propriétaire sans écran de connexion, définir `SINGLE_USER=1`, `OWNER_EMAIL` et un `OWNER_PASSWORD` fort **avant le premier démarrage**. L’application crée ce compte si absent et attache sa session au navigateur. Ne pas exposer ce mode sur un réseau public. Conserver ces valeurs et le dossier `data/`; changer l’e-mail du propriétaire ou supprimer la base locale peut rendre les anciens projets invisibles.
5. Les projets web/API sont filtrés par l’identifiant propriétaire stocké dans la base. Les dossiers `data/projects`, `data/db.json`, `data/config.json`, `data/work` et `output` doivent être sauvegardés ensemble pour maintenir l’association projet/fichiers. Les fichiers MP4/SRT utilisent `/output/...` avec authentification; les aperçus temporaires utilisent `/api/media/file` et nécessitent également une session.
6. Configurer les accès optionnels en `.env` (fichier ignoré par Git, ne jamais partager) ou via Réglages admin : clés script/voix et médias selon le fournisseur choisi. Exemple vision locale : `VISION_PROVIDER=auto`, `OLLAMA_VISION_MODEL=qwen2.5vl:7b`. Exemple cloud : définir `OPENROUTER_API_KEY` ou `GROQ_API_KEY` et `VISION_ALLOW_CLOUD=1`. Les clés sont masquées dans l’API de configuration. Puis lancer `node index.js --doctor`.
7. CLI : `node index.js --topic "Port d'Abidjan et cacao" --minutes 1 --vision-provider auto`; script : `node index.js --script mon-script.txt --topic "Port d'Abidjan"`. Ces chemins utilisent `productionEngine`; absence de fournisseur vision, de voix ou de média vérifiable est une erreur bloquante, pas un rendu réussi.

### Migration contrôlée des anciens projets locaux

Avant de modifier `SINGLE_USER`, l’e-mail propriétaire, la configuration de base ou le dossier `data/`, faire d’abord l’inventaire sans écriture :

```sh
node scripts/audit-legacy-projects.js
```

Le rapport distingue `owned`, `unassociated`, `owner-missing` et `orphaned-owner`. Les deux derniers états sont protégés : aucun propriétaire inconnu/manquant n’est réattribué automatiquement. Les anciens JSON ne sont jamais supprimés ni modifiés. Pour ne lier que des projets dont l’absence d’association a été revue et approuvée, utiliser l’ID et l’e-mail existants du propriétaire choisi, puis énumérer explicitement les IDs :

```sh
node scripts/audit-legacy-projects.js --apply \
  --owner-id 'ID_EXISTANT' --owner-email 'EMAIL_EXISTANT' \
  --projects 'id-projet-1,id-projet-2'
```

L’outil refuse Neon (`DATABASE_URL`/`NEON_DATABASE_URL`) et toute ligne déjà associée à un compte. Avant l’écriture atomique de `data/db.json`, il conserve une copie de la base et les JSON sélectionnés sous `data/backups/legacy-project-migration-*`; le chemin apparaît dans sa sortie. Récupération de la base locale (arrêter le serveur avant la copie) : `cp <backup>/db.json data/db.json`. Les snapshots de projets restent dans `<backup>/projects/`; ils n’ont pas été modifiés par la migration. Pour Neon, prendre une sauvegarde Neon séparée et préparer/revoir une migration SQL distincte; ce script n’y touche jamais.

Pour conserver les associations existantes, réutiliser le même compte propriétaire, le même `OWNER_EMAIL` et le même dossier de données. Si `SINGLE_USER=1` pointe vers un autre e-mail, arrêter et faire l’inventaire avant tout changement; l’application masque les projets d’un autre propriétaire plutôt que de les transférer.

## Simplifications et suppressions

Aucun module n’a été supprimé : l’audit d’appels n’a pas établi d’inatteignabilité. Les fonctions de recherche historique `candidates`/`premiumCandidates` restent exportées et couvertes; le nouveau sourcing narration-led est le seul chemin utilisé par `localProduction.source()`. Aucun test historique n’a été supprimé pour faire passer la suite.

Le changement de frontières est ciblé : la voie localProduction transmet maintenant la narration au contrat strict et refuse toute livraison sans média `MATCH`; la voie pipeline vérifie tout le storyboard avant le rendu et exporte des crédits plus complets. La branche Remotion qui utilise des exemples d’assets absents est conservée mais ces scénarios restent déclarés bloqués par leurs erreurs précises. Aucun fichier vidéo n’a été créé.

## Sécurité et reprise : portée exacte

- Les API du routeur SaaS protègent toutes les routes métier après les seules routes auth publiques; les routes historiques qui tombent hors de ce routeur sont protégées par `auth.required`. Le mode sans session n’est plus implicite : `SINGLE_USER=1` doit être activé volontairement.
- Les routes admin (configuration/secrets, pull LLM, cookies, autopilot, suppression bibliothèque) exigent `adminOnly`. Les opérations historiques `/api/projects/:id` vérifient le propriétaire associé à la ligne vidéo, et l’UI SaaS vérifie également `user_id`.
- Les imports HTTP(S) et téléchargements suivent chaque redirection manuellement, rejettent les hôtes/adresses privées et épinglent la socket vers l’adresse IP publique validée afin que le client ne refasse pas une résolution DNS entre contrôle et connexion. Les accès locaux `/output`, `/cache` et `/api/media/file` demandent à la fois une session et une association au projet de l’utilisateur; un fichier de cache non référencé par un projet lui appartenant retourne 404. Tests de contrats et de redirection interne hors réseau, plus bornes owner/project dans `userOwnsArtifact`.
- Les secrets de configuration restent masqués via l’API et les fichiers locaux de secret/config sont chmod 0600 quand la plateforme le permet. Aucun secret n’est ajouté au dépôt.
- `lib/queue.js` persiste les métadonnées de tâches en attente/en cours sous `data/production-queue.json` et le serveur les rehydrate depuis les projets après redémarrage; le moteur reste sérialisé par la file.

Ce n’est pas une certification de sécurité complète : l’épinglage DNS couvre maintenant la connexion de téléchargement et chaque redirection, mais l’intégration réseau vers un serveur contrôlé simulant un rebinding n’a pas été exécutée; la protection CSRF/rate-limit d’authentification n’a pas été auditée ici, et la persistance locale ne remplace pas une sauvegarde/versioning externe. Ne pas exposer un mode `SINGLE_USER` à un réseau public sans reverse-proxy et contrôles additionnels.

## Tests et limites de validation

Validation du 7 décembre 2026 : `npm ci --ignore-scripts` installe 230 dépendances JS. `npm test` passe **747 ok, 0 ko sur 56 suites**; `git diff --check` passe. Ces tests incluent des simulations provider/fixtures uniquement. Le QC multimédia signale **FFmpeg absent et Tesseract absent**, et saute l’intégration du rendu/OCR réel; la suite Motion valide 60 contrats mais ne lance pas Remotion. Aucun fournisseur d’inférence, de voix ou de média n’a été appelé pendant ces tests. npm signale **7 vulnérabilités modérées**; aucun `npm audit fix` n’a été lancé.

- `node tests/test-verified-media.js` : tests offline du verdict strict, erreurs, appel de recherche narration-led, fixture CLI, couverture des plans et crédits; aucun réseau.
- `node tests/test-motion-integration.js` : validation des scénarios et rejet explicite des exemples qui référencent des médias absents ou un kind inconnu.
- `node tests/test-runtime-diagnostics.js` : contrôle du diagnostic réel FFmpeg.
- `npm test` : exécute toutes les suites. Les intégrations exigeant les binaires FFmpeg/Tesseract sont signalées `SKIP` si ces exécutables sont absents; leurs tests unitaires demeurent actifs. Un `SKIP` n’est pas une preuve d’intégration réelle sur cette machine.

## Production pilote réelle — bloquée, non lancée

Aucun MP4 réel n’a été produit/visionné/écouté dans cette session; aucun fixture n’est présenté comme une vidéo. Le pilote 60–90 s reste bloqué par les prérequis constatés le 7 décembre 2026 :

- **FFmpeg** absent du PATH et moteur vidéo non installé; **FFprobe** du paquet npm est détecté par `--doctor` mais ne remplace pas FFmpeg.
- **Vision** : Ollama absent; aucun candidat image fonctionnel. `VISION_ALLOW_CLOUD` est absent et les providers OpenRouter/Groq sont donc bloqués. Il n’y a ni clés OpenRouter/Groq, ni opt-in cloud. Aucun appel cloud ou payant n’a été effectué.
- **Raisonnement/script** : `--doctor` indique aucun LLM configuré; le pipeline retomberait sur AfroWriter, pas sur un modèle qui dirigerait les images. Aucune clé locale/cloud script n’est présente.
- **Médias** : aucune clé Pexels/Unsplash et aucun accès source/clip vérifié n’a été produit. `yt-dlp` et `gallery-dl` sont absents. Le sourcing documentaire réel n’a pas été tenté faute de moteur vision fonctionnel.
- **Contrôle/voix** : Tesseract absent, donc OCR qualité non exécutable. Le diagnostic annonce Google TTS disponible, mais une narration réelle n’a pas été générée ni validée; `edge-tts` est indisponible.
- **Configuration locale** : `data/config.json` et `data/db.json` absents. L’inventaire contrôlé `node scripts/audit-legacy-projects.js` retourne zéro ancien projet JSON dans ce workspace (`unassociatedIds: []`).

Pour débloquer sans coût obligatoire : installer FFmpeg/Tesseract, installer Ollama et un modèle vision qui annonce `capabilities: vision`, configurer un modèle de raisonnement local, et valider une source vidéo réellement accessible/licenciée. Puis exécuter `node index.js --doctor`, lancer `node index.js --topic "Port d'Abidjan et filière cacao" --minutes 1`, examiner et lire/écouter le MP4 ainsi que son manifeste, `media-verification.json`, crédits et rapport QC. OpenRouter/Groq ne doivent être activés qu’après autorisation explicite et contrôle des prix; aucun fournisseur payant ne sera sollicité sans cette autorisation.
