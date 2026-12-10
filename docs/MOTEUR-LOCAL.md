# Moteur local AfroSpeak Studio

## Entrée recommandée

La commande topic/style/channel passe par `index.js` :

```sh
node index.js --topic "Cacao ivoirien" --format vertical --style bankable --minutes 1.5 --channel afrospeak
```

`--topic`, `--format`, `--style`, `--minutes` et `--channel` sont lus dans le brief de production. L’identifiant `afrospeak` est conservé dans le projet (`channelId`) et le profil visuel vient de la configuration AfroSpeak locale. Le dépôt ne contient pas encore de registre de plusieurs chaînes : n’utiliser que `afrospeak` pour le moment.

Cette commande passe par `lib/productionEngine.js`, la même frontière que les routes web et les workers, puis par l’unique orchestrateur principal `lib/pipeline.js`. Elle doit pouvoir terminer script → voix → médias avec provenance → vérification visuelle → montage → contrôle. Toute erreur, absence de verdict exact `MATCH`, média sans provenance ou plan refusé bloque le rendu et laisse `media-verification.json` dans le dossier projet. Le modèle vision par défaut est Ollama local `qwen2.5vl:7b`; changer le modèle avec `--vision-model <nom>`.

L’interface `/api/videos`, les routes historiques de projet et les commandes CLI topic/script appellent toutes `productionEngine.createProject()` et `productionEngine.run()`. `npm run produce` est désormais un wrapper de compatibilité autour du même moteur. La réponse canonique expose statut, progression, historique réel des étapes, erreur et artefacts. L’historique est alimenté par les transitions `setStep()` effectivement exécutées, pas par un pourcentage simulé.

> La commande n’a pas été lancée pendant l’audit : elle ferait une production réelle, utiliserait les accès et médias de la machine, et pourrait produire un MP4. La disponibilité end-to-end dépend donc encore de la configuration locale listée ci-dessous.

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
3. Démarrer Ollama localement et installer un modèle compatible vision. Le défaut du contrat strict est `qwen2.5vl:7b`. Aucun modèle ni service vision distant n’est appelé par ce contrat.
4. Configurer le générateur de script et une voix via les fournisseurs déjà supportés par le pipeline. `node index.js --script fichier.txt` et `npm run produce -- --script fichier.txt` sont des entrées compatibles du même moteur; le second est un wrapper de compatibilité. Aucun modèle Piper dédié n’est branché au moteur partagé actuellement.
5. Autoriser l’accès réseau nécessaire aux fournisseurs de médias libres utilisés par `lib/media.js`. La production n’est pas hors ligne; l’option `--offline` est réservée aux fixtures de test et exige `--offline-fixtures <json>`.

Aucun secret ou clé API n’est requis pour la vérification vision (Ollama local). Les clés de fournisseurs facultatifs ne doivent être ajoutées que dans la configuration locale de l’utilisateur; aucune clé n’est codée dans le dépôt. La recherche de médias de la voie stricte n’inclut pas de fournisseur payant.

## Répartition des responsabilités et limites d’unification

- `lib/media.js` reste l’adaptateur unique des fournisseurs, téléchargements et normalisation.
- `lib/mediaFetcher.js` reste l’admission/recherche plan par plan utilisée par le pipeline historique; `lib/batchSource.js` gère le partage d’un lot/caches et les budgets, `lib/archivesVideo.js` l’accès spécialisé aux archives.
- `lib/sourcing.js` contient les règles éditoriales et les seuils; `lib/agentMonteur.js` arbitre le plan; `lib/pipeline.js` séquence les étapes, persistence projet et export.
- `lib/verifiedMedia.js` ajoute la preuve visuelle stricte et peut chercher des candidats vidéo complémentaires via `media.js` si un segment existant échoue. Les photos sont exclues de cette recherche sauf intention fixe déclarée. Les remplacements web repassent par la validation avant rendu.
- FFmpeg reste l’unique moteur du master principal. Remotion est conservé pour Motion spécialisé/miniatures, pas comme second assembleur documentaire.
- `lib/localProduction.js` conserve encore un chemin de rendu historique utilisé par des tests et des preuves; il n’est plus l’entrée de `index.js` ni de `npm run produce`. Ce module n’est pas supprimé : plusieurs tests l’appellent encore, donc l’inatteignabilité n’est pas démontrée. Le retrait de son implémentation reste un chantier distinct avec migration de ses assertions.

Cette passe ne fusionne pas intégralement les algorithmes sophistiqués du pipeline : le contrat média fait une acquisition complémentaire lorsqu’un candidat historique est absent ou rejeté. La recherche historique et les audits de `mediaFetcher` restent présents pour préserver les budgets et filtres. Il n’est donc pas honnête d’annoncer que tous les mécanismes internes ont déjà été rationalisés.

## Contrat média strict

`lib/verifiedMedia.js` offre une fonction stable d’acquisition à partir de la narration du plan. En production, la narration complète est passée telle quelle à la recherche, puis l’image extraite du candidat est envoyée au modèle vision local. Seuls les tokens exacts `MATCH` et `NO_MATCH` sont valides; seuls `MATCH` et une provenance complète permettent l’admission. Erreur d’extraction, erreur modèle, texte supplémentaire, réponse absente, provenance incomplète et `NO_MATCH` échouent fermés.

Un média admis doit avoir un fichier présent, une URL média, une page source, un auteur, une licence et un fournisseur; les fixtures/illustrations IA sont inadmissibles en production. Le rapport vérifie chaque plan, enregistre les raisons de rejet et empêche une livraison si un plan manque. Les exports de crédits contiennent par plan les URL, l’auteur, la licence, le modèle/verdict et les secondes utilisées. Les vidéos d’au moins quatre secondes sont contrôlées sur quatre points temporels; un refus partiel fait échouer le plan et signale `needsHumanReview`. Le seuil opérationnel est l’unanimité (fraction de frames `MATCH` = 1); ce score mesure la cohérence des échantillons et n’est pas une probabilité calibrée. Une photo doit porter une intention fixe explicite; graphiques/cartes/animations sont étiquetés comme illustratifs et exigent une source de données, jamais comme preuve d’un événement réel.

`--offline --offline-fixtures fixtures.json` ne fait que valider le contrat avec des fichiers locaux; même un `MATCH` fixture ne peut pas être livré comme production. Les suites utilisent des mocks/fixtures et ne font pas de sourcing réel.

## Simplifications et suppressions

Aucun module n’a été supprimé : l’audit d’appels n’a pas établi d’inatteignabilité. Les fonctions de recherche historique `candidates`/`premiumCandidates` restent exportées et couvertes; le nouveau sourcing narration-led est le seul chemin utilisé par `localProduction.source()`. Aucun test historique n’a été supprimé pour faire passer la suite.

Le changement de frontières est ciblé : la voie localProduction transmet maintenant la narration au contrat strict et refuse toute livraison sans média `MATCH`; la voie pipeline vérifie tout le storyboard avant le rendu et exporte des crédits plus complets. La branche Remotion qui utilise des exemples d’assets absents est conservée mais ces scénarios restent déclarés bloqués par leurs erreurs précises. Aucun fichier vidéo n’a été créé.

## Sécurité et reprise : portée exacte

- Les API du routeur SaaS protègent toutes les routes métier après les seules routes auth publiques; les routes historiques qui tombent hors de ce routeur sont protégées par `auth.required`. Le mode sans session n’est plus implicite : `SINGLE_USER=1` doit être activé volontairement.
- Les routes admin (configuration/secrets, pull LLM, cookies, autopilot, suppression bibliothèque) exigent `adminOnly`. Les opérations historiques `/api/projects/:id` vérifient le propriétaire associé à la ligne vidéo, et l’UI SaaS vérifie également `user_id`.
- Les imports HTTP(S) et téléchargements suivent des redirections manuelles et rejettent localhost, adresses privées/link-local et destinations DNS privées. Tests avec redirect interne sont hors réseau.
- Les secrets de configuration restent masqués via l’API et les fichiers locaux de secret/config sont chmod 0600 quand la plateforme le permet. Aucun secret n’est ajouté au dépôt.
- `lib/queue.js` persiste les métadonnées de tâches en attente/en cours sous `data/production-queue.json` et le serveur les rehydrate depuis les projets après redémarrage; le moteur reste sérialisé par la file.

Ce n’est pas une certification de sécurité complète : la résolution DNS n’est pas épinglée à l’adresse utilisée par le socket (un scénario de rebinding reste à tester/fermer), la protection CSRF/rate-limit d’authentification n’a pas été auditée ici, et la persistance locale ne remplace pas une sauvegarde/versioning externe. Ces limites restent ouvertes; ne pas exposer un mode `SINGLE_USER` à un réseau public sans reverse-proxy et contrôles additionnels.

## Tests et limites de validation

Résultat de cette passe : `npm test` termine avec succès, **693 ok, 0 ko sur 49 suites**. Les tests d’intégration FFmpeg/Tesseract ont été `SKIP` sur cette machine car les exécutables requis sont absents; les assertions unitaires restent exécutées. Avant cette passe, le dernier résultat historique disponible était **696 ok, 7 ko sur 47 suites** avec FFmpeg temporaire; il ne constitue pas une comparaison strictement identique, car le nombre de suites et les conditions d’exécution ont changé.

- `node tests/test-verified-media.js` : tests offline du verdict strict, erreurs, appel de recherche narration-led, fixture CLI, couverture des plans et crédits; aucun réseau.
- `node tests/test-motion-integration.js` : validation des scénarios et rejet explicite des exemples qui référencent des médias absents ou un kind inconnu.
- `node tests/test-runtime-diagnostics.js` : contrôle du diagnostic réel FFmpeg.
- `npm test` : exécute toutes les suites. Les intégrations exigeant les binaires FFmpeg/Tesseract sont signalées `SKIP` si ces exécutables sont absents; leurs tests unitaires demeurent actifs. Un `SKIP` n’est pas une preuve d’intégration réelle sur cette machine.

À compléter sur la machine cible avant de déclarer une production reproductible : `node index.js --doctor`, disponibilité d’Ollama/modèle vision, fournisseur script/voix, puis (avec autorisation explicite) une production courte et inspection du rapport média/QC. Aucun sourcing ni rendu n’est à déduire des tests fixture.

## Pilote réel — non exécuté faute de ressources

Je n’ai pas simulé ni lancé de production. Dans ce checkout, `command -v` ne trouve aucun de `ffmpeg`, `ffprobe`, `tesseract`, `ollama`, `piper` ou `espeak-ng`; après `npm ci --ignore-scripts`, le chemin déclaré par `ffmpeg-static` n’existe pas non plus. Aucun identifiant de fournisseur LLM, voix ou médias n’est présent dans l’environnement. Sans FFmpeg/FFprobe, un modèle de script et voix, un modèle vision local, et des fournisseurs médias joignables/licenciés, je ne peux pas produire ni valider un MP4 réel de 3–5 minutes. Le contrôle complet sur machine utilisateur reste impératif.
