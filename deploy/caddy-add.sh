#!/usr/bin/env bash
# Fügt der Caddy-Konfiguration einen Block für die Spiel-Domain hinzu (nur einmal),
# prüft die Konfiguration und lädt Caddy neu. Bei Fehlern wird die Sicherung zurückgespielt.
set -e
DOMAIN="${1:-trueworld.tonisteiner.com}"
F=/opt/caddy/conf/Caddyfile
if grep -q "^${DOMAIN}" "$F"; then
  echo "Caddy-Eintrag für ${DOMAIN} ist schon vorhanden."
  exit 0
fi
BAK="$F.bak-$(date +%Y%m%d-%H%M%S)"
cp "$F" "$BAK"
printf '\n%s {\n\tencode gzip\n\treverse_proxy true-world:80\n}\n' "$DOMAIN" >> "$F"
if docker exec caddy caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  docker exec caddy caddy reload --config /etc/caddy/Caddyfile
  echo "Caddy neu geladen (Sicherung: $BAK)."
else
  cp "$BAK" "$F"
  echo "FEHLER: neue Caddy-Konfiguration ungültig – Sicherung wiederhergestellt, nichts geändert." >&2
  exit 1
fi
