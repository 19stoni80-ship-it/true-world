# Hinweise für Claude

- Die Startseite (Spielvorstellung, Knopf „Spielen“) ist `site/index.html`, Bilder dazu in `site/img/`. Das Spiel selbst ist eine einzige Datei: `site/spiel.html`, dazu die Weltkarte `site/map.json`. Live unter https://trueworld.tonisteiner.com (nach der Einrichtung laut README).
- Jeder Push auf `main`, der `site/`, `Dockerfile`, `compose.yml` oder den Workflow ändert, löst über GitHub Actions automatisch den Deploy auf den Server (194.164.203.140, /opt/apps/true-world) aus.
- **Regel:** Nach einem Spiel-Update immer zuerst Thomas fragen, ob es auf Git gepusht werden soll. Nur bei „Ja“ committen und pushen. Danach den Actions-Lauf und die Live-Seite prüfen.
- Keine Schlüssel, Passwörter oder `.env`-Dateien ins Repository.
- Server-Regeln: nur dieser Server; keine Firewall-/SSH-/Benutzer-Änderungen ohne Rückfrage; vor dem Löschen von Containern, Volumes oder Daten fragen. Der Server betreibt auch „Die Erben 1980“ (Container `die-erben`) – nicht anfassen.
