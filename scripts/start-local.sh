#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ est requis. Installez une version LTS puis relancez npm start." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 18 )); then
  echo "Node.js 18+ requis (détecté : $(node --version))." >&2
  exit 1
fi

if ! node -e "require('express'); require('bcryptjs')" >/dev/null 2>&1; then
  echo "Dépendances Node absentes ou incomplètes. Installez-les une fois avec :" >&2
  echo "  npm ci --ignore-scripts" >&2
  exit 1
fi

printf '\nAfroSpeak Studio — démarrage local-first\n'
printf '  Répertoire : %s\n' "$ROOT"
printf '  Données    : %s/data (projets, comptes, cache)\n' "$ROOT"
for bin in ffmpeg ffprobe tesseract; do
  if command -v "$bin" >/dev/null 2>&1; then
    printf '  ✓ %-10s %s\n' "$bin" "$(command -v "$bin")"
  else
    printf '  ! %-10s absent — la production/QC média réel sera bloqué\n' "$bin"
  fi
done
if command -v ollama >/dev/null 2>&1; then
  printf '  ✓ Ollama CLI %s\n' "$(command -v ollama)"
elif node -e "fetch('http://127.0.0.1:11434/api/tags',{signal:AbortSignal.timeout(1800)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  printf '  ✓ Ollama API répond sur 127.0.0.1:11434 (CLI absent du PATH)\n'
else
  printf '  ! Ollama     CLI et API locale absents — inférence locale indisponible\n'
fi

# Local mode is deliberately safe by default: JSON + files on this computer,
# LLM cloud disabled, and no paid TTS calls. Public media downloads and the
# free Edge/Google voice adapters still require internet when selected.
export AFROSPEAK_LOCAL_MODE=1
# Local desktop use is single-owner: preserve ownership/admin checks internally,
# but avoid making the owner create or enter a login for their own loopback app.
export SINGLE_USER=1
export AFROSPEAK_HOST="${AFROSPEAK_HOST:-127.0.0.1}"
export PORT="${PORT:-7860}"
# The desktop profile is deliberately locked to the two requested free LLM
# providers, even if another provider key is present in .env or config.json.
# Cloud calls remain opt-in per launch via AFROSPEAK_ALLOW_CLOUD=1.
export AFROSPEAK_FREE_LLM_ONLY=1
export AFROSPEAK_LLM_PROVIDERS=openrouter,groq
printf '  ✓ Connexion  mode propriétaire local (aucun écran de login)\n'
case "$AFROSPEAK_HOST" in
  127.0.0.1|localhost|::1) ;;
  *) echo "  ⚠ Écoute réseau activée sur $AFROSPEAK_HOST : ne pas exposer sans authentification et pare-feu." ;;
esac
if [[ "${AFROSPEAK_ALLOW_CLOUD:-0}" == "1" ]]; then
  echo "  ! LLM distant activé : seuls OpenRouter/Groq et leurs modèles marqués gratuits sont autorisés."
  echo "    Le texte du projet est envoyé au fournisseur choisi; quotas et conditions peuvent évoluer."
else
  export AFROSPEAK_ALLOW_CLOUD=0
  echo "  ✓ LLM distant bloqué; opt-in : AFROSPEAK_ALLOW_CLOUD=1 npm start"
  echo "    (après configuration des clés, seuls OpenRouter/Groq gratuits sont autorisés)."
fi
if [[ "${AFROSPEAK_ALLOW_PAID:-0}" == "1" ]]; then
  echo "  ! TTS payant explicitement autorisé (ElevenLabs/OpenAI)."
else
  export AFROSPEAK_ALLOW_PAID=0
  echo "  ✓ TTS payant bloqué par défaut."
fi
if [[ "${VISION_ALLOW_CLOUD:-0}" == "1" ]]; then
  echo "  ! Vision cloud activée explicitement; vérifiez les tarifs et plafonds du fournisseur."
else
  export VISION_ALLOW_CLOUD=0
  echo "  ✓ Vision cloud bloquée par défaut."
fi
printf '  Démarrage du serveur — Ctrl+C pour arrêter.\n\n'
exec node server.js
