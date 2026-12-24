# Procédure pilote Ubuntu — un seul rendu de 60 à 90 secondes

Cette procédure décrit un essai futur sur la machine Ubuntu de l’opérateur. **Aucun rendu Ubuntu ni MP4 n’a été produit dans le sandbox.** Le pilote n’est qualifié « réussi » qu’après un rendu réel terminé, contrôlé et accompagné de ses rapports. Une fixture, un mode offline ou un simple préflight ne vaut pas production.

## 1. Sauvegarder et vérifier les prérequis sans lancer de rendu

Depuis la racine du dépôt, arrêter d’abord le serveur si une ancienne instance est active, puis sauvegarder les données existantes avant tout test :

```bash
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$HOME/afrospeak-backups/$stamp"
cp -a data output "$HOME/afrospeak-backups/$stamp/" 2>/dev/null || true
node --version
npm --version
ffmpeg -version
ffprobe -version
tesseract --list-langs
npm ci --ignore-scripts
npm test
npm run doctor
```

`npm ci --ignore-scripts` installe les versions lockées, sans réécrire le lockfile et sans lancer les scripts de téléchargement de binaires. L’audit npm du lockfile courant a signalé neuf vulnérabilités; elles ne sont pas corrigées par cette commande. Ne pas lancer `npm audit fix`/`--force` dans le cadre de ce pilote.

Dans le rapport du diagnostic, confirmer avant d’ouvrir le Studio :

- FFmpeg, FFprobe et les langues Tesseract nécessaires sont réellement détectés;
- une voix de production compatible est disponible et aucun fournisseur TTS payant n’est autorisé par inadvertance;
- la vision choisie est un modèle local **vision** (par exemple un modèle Ollama dont `/api/show` expose `capabilities: vision`) ou un modèle OpenRouter dont le tarif à zéro est confirmé par le catalogue et par tous les endpoints disponibles;
- aucun consentement Groq payant n’est activé (`VISION_ALLOW_PAID` absent). La gratuité et le quota gratuit d’un compte Groq ne sont pas démontrés par le catalogue modèle; le routeur `auto` n’utilise donc pas Groq comme repli.

Pour favoriser une validation sans frais de fournisseur vision, régler le modèle local dans l’environnement privé de l’opérateur (ne pas partager les clés) :

```bash
VISION_PROVIDER=ollama
VISION_MODEL=qwen2.5vl:7b
```

Puis contrôler localement que le modèle est installé et que sa capacité image est annoncée :

```bash
ollama list
curl --fail http://127.0.0.1:11434/api/tags
```

Le lancement doit rester bloqué avant collecte des médias si le préflight ne confirme pas le fournisseur et l’ID exact du modèle. Ne pas contourner ce refus ni désactiver la vérification stricte.

## 2. Lancer exactement une production

Démarrer `npm start`, ouvrir `http://localhost:7860`, puis créer une seule vidéo depuis l’interface :

1. Choisir un sujet circonscrit, vérifiable et assez récent pour que les sources disponibles puissent le couvrir; éviter un sujet généraliste.
2. Dans le brief, demander une durée indicative de **1 min 15 s**. La durée est une indication éditoriale, pas un quota : aucune phrase ne doit être ajoutée pour remplir le temps.
3. Ne pas activer une voix ou un fournisseur payant. Garder l’option de contrôle strict; le moteur de production l’impose même si le client omet ce champ.
4. Laisser cette unique production finir. Ne pas relancer automatiquement si elle échoue, manque de sources, de voix ou de vision.

La production est arrêtée, non « réussie », en cas de préflight vision bloqué, de média non décodable, de provenance/droits absents, de verdict différent de `MATCH`, de validation humaine en attente, de manque de sources, d’échec du rendu ou de QC final en échec. Ne pas remplacer un échec par une fixture.

Le critère de durée du pilote est un fichier réellement exporté de 60 à 90 secondes **sans remplissage artificiel**. Si la durée diffère, enregistrer l’écart et s’arrêter après cet essai; ne pas lancer un deuxième rendu dans cette procédure.

## 3. Sceller le dossier de preuve du pilote

Depuis le projet terminé, relever son identifiant dans le Studio, puis conserver le dossier complet correspondant :

- `data/projects/<ID>.json` — brief, script, sources éditoriales utilisées, compteurs timeline, `sourceCoverage`, préflight de vision, historique et statuts;
- `data/work/<ID>/media-verification.json` — verdicts par plan, quatre frames échantillonnées, raisons, fournisseur/modèle réellement utilisés et crédits de média; tout verdict livrable doit être exactement `MATCH`;
- `data/projects/qc-admission-<ID>.json` si présent — critères d’admission des médias et résultat de finition;
- `output/<nom>.mp4`, `output/<nom>.srt`, `output/<nom>.credits.json`, `output/<nom>.credits.txt` et le fichier de métadonnées associé;
- les frames conservées sous `data/work/<ID>/vision-frames/` si l’évidence image est activée;
- le journal de sortie de la commande/du serveur et la version de `npm test` utilisée.

Ne pas publier les clés ou `.env`. Les médias/téléchargements peuvent être soumis à des licences, droits d’auteur et conditions d’utilisation distincts; conserver les crédits ne remplace pas l’autorisation de réutilisation.

Vérifier dans `sourceCoverage` et à l’écran, sans confondre les métriques : articles retenus, tentatives de téléchargement, pages téléchargées, corps substantiels extraits, éditeurs distincts et faits réellement recoupés. Si une seule source substantielle est présente (y compris une source primaire/officielle), le rapport doit le dire et ne doit pas déclarer de recoupement indépendant. Plusieurs corps extraits ne prouvent pas à eux seuls la véracité des faits.

Vérifier les nombres avant livraison : `timeline.planCounts` rapporte le script initial, la segmentation sémantique, l’expansion de séquences, les coupes de durée et les plans finaux. Les bandeaux, cartons, callouts et mots de sous-titres restent des overlays, jamais des plans vidéo additionnels.

## 4. Contrôle humain et décision

Visionner intégralement le MP4 et écouter l’audio. Comparer chaque plan aux quatre frames et au verdict enregistré; contrôler aussi les plages source, l’auteur, la licence, la page source, le sous-titre et le crédit associé. Confirmer que le QC final est `pass` et que le rapport n’indique ni mode fixture/offline ni repli silencieux.

Le pilote ne peut être déclaré concluant que si le MP4 dure 60–90 secondes, que tous les rapports attendus existent et concordent avec le fichier, et qu’aucun problème de script, de source, de droits, de vision, de synchronisation, d’audio ou de QC ne reste ouvert. À défaut, consigner le blocage exact et demander une décision avant toute nouvelle production.
