# Démarrage local-first sur Ubuntu

## Ce que fait `npm start`

`npm start` lance `scripts/start-local.sh`, puis le serveur Express du dépôt. Par défaut :

- le navigateur accède à `http://localhost:7860`;
- le serveur écoute uniquement sur `127.0.0.1` (pas sur le réseau local);
- le profil local active le mode propriétaire unique : aucun login à saisir dans le navigateur, tandis que le modèle de propriétaire/permissions reste en place pour préserver l’isolation des projets;
- comptes/projets et fichiers sont stockés dans `data/` et `output/` sur cette machine;
- les rendus exécutés par AfroSpeak sont des processus locaux, notamment FFmpeg;
- les appels LLM distants sont bloqués par défaut; pour une session autorisée, `AFROSPEAK_ALLOW_CLOUD=1 npm start` n’autorise dans ce profil que les fournisseurs OpenRouter et Groq, avec leurs entrées marquées gratuites. Le texte envoyé quitte alors l’ordinateur; les quotas et conditions des paliers gratuits peuvent évoluer;
- les TTS OpenAI/ElevenLabs et la vision cloud restent bloqués par défaut et exigent des opt-in distincts;
- le script n’installe aucune dépendance et ne télécharge aucun modèle. Il vérifie les outils et affiche les manques sans masquer un démarrage incomplet.

Le serveur local peut être lancé sans moteur d’IA, mais **cela ne signifie pas qu’une production vidéo complète est prête**. Les capacités réelles dépendent des composants diagnostiqués ci-dessous.

## Installation minimale contrôlée

Depuis la racine du dépôt, avec Node.js 18+ :

```bash
npm ci --ignore-scripts
npm start
```

`--ignore-scripts` évite les téléchargements implicites de navigateurs/binaires pendant l’installation npm. Ouvrir `http://localhost:7860`; arrêter le serveur avec `Ctrl+C`.

Pour produire et contrôler un MP4, installer les dépendances système depuis les dépôts Ubuntu (commande séparée et volontaire) :

```bash
sudo apt update
sudo apt install ffmpeg tesseract-ocr tesseract-ocr-fra tesseract-ocr-eng
```

Ces paquets peuvent varier selon la version d’Ubuntu. Après installation, vérifier les exécutables :

```bash
ffmpeg -version
ffprobe -version
tesseract --list-langs
npm run doctor
```

Aucun composant volumineux n’est installé par `npm start`. Vérifier l’espace disque avant d’ajouter des modèles locaux; le serveur utilise les ressources CPU/GPU/RAM et le disque de l’ordinateur.

Les clés LLM peuvent être saisies dans **Réglages → Configuration** (OpenRouter et Groq) ou ajoutées dans un `.env` local non partagé à la racine (`OPENROUTER_API_KEY=…`, `GROQ_API_KEY=…`). Le profil desktop n’autorise que ces deux fournisseurs et leurs modèles marqués gratuits; l’opt-in ci-dessus reste nécessaire avant tout appel distant. Ne jamais coller une clé dans le terminal partagé ou dans un ticket.

## Diagnostic et modèles locaux

```bash
npm run doctor
```

Le diagnostic vérifie les exécutables et la disponibilité des fournisseurs. Un nom de moteur, une clé enregistrée ou un processus Ollama ne prouvent pas qu’une génération est réussie : seule une requête d’inférence réelle suivie d’une validation le démontre.

Pour l’inférence locale, installer Ollama séparément depuis sa documentation officielle, le démarrer puis installer **un seul modèle adapté au matériel** après avoir vérifié sa taille et sa licence. Contrôles locaux sans requête cloud :

```bash
ollama list
curl --fail http://127.0.0.1:11434/api/tags
```

La vision exige un modèle qui expose réellement la capacité image; un modèle texte seul ne convient pas. Si le matériel ne peut pas faire tourner un tel modèle, la production stricte doit rester bloquée plutôt que d’inventer une vérification.

## Réseau, coûts et confidentialité

- Les recherches de médias réels et certaines voix gratuites nécessitent Internet. Le montage vidéo reste effectué localement; les sources média téléchargées sont écrites dans le cache local.
- `AFROSPEAK_LOCAL_MODE=1` force la base JSON et le stockage sur disque, même si des URL Neon/S3 existent dans `.env`.
- Pour autoriser une inférence LLM distante après examen du modèle et des tarifs : `AFROSPEAK_ALLOW_CLOUD=1 npm start`. Cette autorisation peut exposer le texte du projet à un tiers et peut entraîner des coûts; le drapeau ne certifie pas que le modèle est gratuit.
- ElevenLabs/OpenAI TTS restent bloqués par défaut dans ce profil. Leur usage exige `AFROSPEAK_ALLOW_PAID=1` ainsi que l’autorisation et la configuration applicables.
- La vision cloud reste désactivée sauf `VISION_ALLOW_CLOUD=1`; vérifier aussi les garde-fous de coûts du fournisseur. Ne jamais placer une clé dans une commande, un fichier suivi par Git ou un rapport partagé.
- Ne pas exposer le serveur au LAN. L’override `AFROSPEAK_HOST=0.0.0.0` est réservé à un usage conscient et exige un contrôle d’accès adapté.

Les médias, projets et sessions locales se trouvent sous `data/`; les masters sont exportés dans `output/`. Sauvegarder ces répertoires avant toute migration ou réinstallation.

## Portée actuelle

Le lancement local et l’hébergement de l’interface ne garantissent pas encore qu’un ordinateur donné dispose de toute la chaîne documentaire. Avant de qualifier un rendu, il faut disposer de FFmpeg/FFprobe, du contrôle OCR, d’une voix qui produit un signal réel, d’un raisonneur adapté, d’un moteur vision fonctionnel et de sources accessibles/licenciées. Le rapport de production doit distinguer ces étapes et conserver leurs erreurs. Un QC sauté, simulé ou inconnu n’est jamais un PASS.
