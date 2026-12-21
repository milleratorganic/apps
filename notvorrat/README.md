# Vorratsfuchs – PWA-Prototyp (v0.2.2)

## Öffnen
https://milleratorganic.github.io/schlagkartei/notvorrat/
Lokal: im Ordner `python3 -m http.server 8000` → http://localhost:8000 (Kamera braucht https oder localhost).

## Installieren
iPhone (Safari): Teilen → „Zum Home-Bildschirm“. Android (Chrome): Menü → „App installieren“.
Nach dem ersten Laden mit Internet läuft alles offline, auch die Texterkennung.

## Einlagern
- **Scannen & einlagern:** Strichcode scannen (Live-Kamera, Foto oder Nummer). Bekannter Artikel → nur Menge. Unbekannt → Daten von Open Food Facts (nur der Strichcode wird gesendet), sonst Name / Standardwert / Etikettfoto.
- **Kassenbon:** Foto des Bons → Positionen werden erkannt, bekannte zugeordnet, unbekannte abgefragt (zuordnen, neu anlegen, ignorieren). Zuordnungen werden gemerkt.
- **Standardwerte:** Beim Tippen des Namens Vorschläge aus dem Bundeslebensmittelschlüssel 4.0 (kcal je 100 g). Mit „Inhalt je Einheit“ wird kcal je Einheit berechnet. Alle Werte änderbar; die Quelle wird angezeigt.
- **Nährwerttabelle fotografieren:** kcal je 100 g/ml wird per Texterkennung übernommen (bitte prüfen).

## Export / Import
Mehr → Einstellungen. Import mit Prüfung (Version, Prüfsumme) und Vorschau; Zusammenführen oder Wiederherstellen (neue Geräte-ID).

## Tests
Browser: `tests.html` · Node: `node tests.js`

## Quellen
Max Rubner-Institut (2025): Bundeslebensmittelschlüssel (BLS), Version 4.0. Karlsruhe. DOI 10.25826/Data20251217-134202-0.
Produktdaten: Open Food Facts (ODbL). Texterkennung: Tesseract.js (Apache 2.0).
