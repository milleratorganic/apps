# Notvorrat – PWA-Prototyp

## Öffnen
Service Worker und Installation brauchen `http(s)`, nicht `file://`.
- Lokal: im Ordner `python3 -m http.server 8000` → http://localhost:8000
- Smartphone: Ordner auf einen beliebigen statischen HTTPS-Host legen (z. B. GitHub Pages) und die URL öffnen.

## Installieren
- iPhone (Safari): Teilen → „Zum Home-Bildschirm“.
- Android (Chrome): Menü → „App installieren“.
Nach dem ersten Laden läuft die App vollständig offline (Flugmodus).

## Export / Import
- Mehr → Einstellungen → „Export (JSON-Datei)“ bzw. „Export teilen“.
- „Import / Wiederherstellen“: Datei wird geprüft (Version, Prüfsumme, Einträge), danach Vorschau.
  - Zusammenführen: Journale werden vereinigt; lokal Gelöschtes bleibt gelöscht.
  - Wiederherstellen: ersetzt lokale Daten, Gerät erhält neue Geräte-ID; lokale Löschungen bleiben standardmäßig erhalten.
- Daten liegen nur in IndexedDB dieses Browsers. Regelmäßig exportieren.

## Tests
- Browser: `tests.html` (Fachlogik + IndexedDB-Atomarität)
- Node: `node tests.js` (Fachlogik)
