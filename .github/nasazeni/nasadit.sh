#!/bin/bash
# Nasadí apps-script/Code.gs do Google Apps Script jako novou verzi stávajícího nasazení
# (adresa /exec se nemění). Spouští ho .github/workflows/nasadit-skript.yml.
# Potřebuje: CLASPRC_JSON (přihlášení clasp, GitHub secret), SCRIPT_ID.
set -euo pipefail

KOREN="$(cd "$(dirname "$0")/../.." && pwd)"
CLASP="${CLASP:-$KOREN/.github/nasazeni/node_modules/.bin/clasp}"
CEKANI="${CEKANI:-10}"
chyba() { echo "::error::$1"; exit 1; }

URL="$(grep -oE 'https://script\.google\.com/macros/s/[A-Za-z0-9_-]+/exec' "$KOREN/index.html" | head -n 1)"
NASAZENI="$(echo "$URL" | cut -d/ -f6)"
VERZE="$(grep -oE '^var VERSION = [0-9]+' "$KOREN/apps-script/Code.gs" | grep -oE '[0-9]+$')"
[ -n "$NASAZENI" ] && [ -n "$VERZE" ] || chyba "V index.html chybí adresa skriptu nebo v Code.gs číslo VERSION."

# pracovní složka mimo repozitář, přihlášení čitelné jen pro tento běh; na konci se smaže
umask 077
PRACE="$(mktemp -d)"
trap 'rm -rf "$PRACE"' EXIT
printf '%s' "$CLASPRC_JSON" > "$PRACE/prihlaseni.json"
jq -e . "$PRACE/prihlaseni.json" > /dev/null 2>&1 || chyba "Secret CLASPRC_JSON není celý obsah souboru .clasprc.json."
jq -r '.. | strings | select(length > 15) | "::add-mask::" + .' "$PRACE/prihlaseni.json"
export clasp_config_auth="$PRACE/prihlaseni.json"

mkdir "$PRACE/projekt"
cd "$PRACE/projekt"
printf '{"scriptId":"%s","rootDir":"."}' "$SCRIPT_ID" > .clasp.json
"$CLASP" pull

# bez nastavení webové aplikace v manifestu by se nasazením rozbila adresa /exec
jq -e '.webapp.executeAs == "USER_DEPLOYING" and .webapp.access == "ANYONE_ANONYMOUS"' appsscript.json > /dev/null \
  || chyba "Projekt v Googlu není nastavený jako webová aplikace pro kohokoli – nic se nezměnilo."

# v projektu se soubor může jmenovat Code i Kód; musí být právě jeden
SOUBORY="$(grep -lE '^function doPost' ./*.js || true)"
[ "$(printf '%s' "$SOUBORY" | grep -c .)" = 1 ] || chyba "V projektu není právě jeden soubor s funkcí doPost – nic se nezměnilo."
cp "$KOREN/apps-script/Code.gs" "$SOUBORY"

STARA="$("$CLASP" --json list-deployments | jq -r --arg id "$NASAZENI" '.[] | select(.deploymentId == $id) | .versionNumber // empty')"
[ -n "$STARA" ] || chyba "Nasazení z index.html v tomto projektu není – nic se nezměnilo."

"$CLASP" push --force
"$CLASP" update-deployment "$NASAZENI" -d "GitHub ${GITHUB_SHA:0:7}"

# ověření, že nová verze skutečně běží; jinak návrat k předchozí
for _ in 1 2 3 4 5 6; do
  ODPOVED="$(curl -sL --max-time 30 "$URL" || true)"
  if [ "$(echo "$ODPOVED" | jq -r 'select(.ok == true) | .version' 2> /dev/null)" = "$VERZE" ]; then
    echo "Hotovo: skript běží ve verzi $VERZE."
    exit 0
  fi
  sleep "$CEKANI"
done
"$CLASP" update-deployment "$NASAZENI" -V "$STARA" -d "Návrat k verzi $STARA"
chyba "Nová verze neodpovídá správně, vrácena předchozí ($STARA)."
