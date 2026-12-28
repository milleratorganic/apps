# Schlagkartei

Einfache Offline-Web-App (PWA) zur Ackerschlag-Dokumentation für das iPhone.

- Schläge auf bayerischem Luftbild (DOP20, WMS) einzeichnen oder als iBALIS-Shapefile (ZIP) importieren
- GPS-gestützte Schlagauswahl beim Erfassen
- Maßnahmen mit mehreren Betriebsmitteln, Sammelbuchung für alle Schläge einer Kultur
- Betriebsmittellager: Zugänge, automatische Ausbuchung, Inventur, Bioland-Status und Nachweis-PDF je Mittel
- Rechnungen fotografieren/hochladen: Texterkennung (Tesseract.js, offline) schlägt Positionen vor, nach Prüfung eingebucht
- Ökokontrolle: Gesamt-PDF mit Schlagverzeichnis, Bioland-Konformität, Lagerbilanz, Lagerbuch, Rechnungen, Schlagkartei und Anhängen
- Pacht/Jahrespacht mit Pachtende und Erinnerung, Unterverpachtung je Jahr mit Kultur, inaktive Schläge mit Historie, Fruchtfolge
- Kartei mit Filtern, CSV- und PDF-Export
- Datensicherung/Wiederherstellung als JSON
- Optional: Abgleich zwischen PC und iPhone über das eigene OneDrive (Microsoft Graph, nur App-Ordner „Apps/Schlagkartei“, Anmeldung per OAuth/PKCE ohne Server); neueste Änderung gewinnt, Löschungen werden übertragen
- Alle Daten liegen lokal im Browser (IndexedDB) und, falls verbunden, im eigenen OneDrive; keine eigenen Server

Adresse: https://milleratorganic.github.io/apps/schlagkartei/

Installation: Seite in Safari öffnen → Teilen → „Zum Home-Bildschirm“.

Luftbild: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, CC BY 4.0.
Bibliotheken: Leaflet, Leaflet-Geoman, shpjs, proj4js, fflate, jsPDF, jsPDF-AutoTable (Open Source, Lizenzen in den Dateien unter `vendor/`).
