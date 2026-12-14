# WinMAX MCP Server

Ein [MCP-Server](https://modelcontextprotocol.io) für die Möbel-Warenwirtschaft **WinMAX** (Clasen). Er verbindet
Claude (oder einen anderen MCP-fähigen KI-Assistenten) mit WinMAX, damit Mitarbeitende im Chat Artikel nachschlagen,
Stammdaten pflegen, Bilder zuordnen und Auftragsstatus oder Bestände abfragen können.

Entstanden im Einsatz bei einem Möbelhaus und für andere Möbelhändler mit WinMAX freigegeben.

> **Hinweis:** Dies ist kein Produkt der Clasen GmbH und wird von ihr weder unterstützt noch geprüft. „WinMAX“ ist
> eine Marke ihres Inhabers. Der Server nutzt ausschließlich die offizielle WinMAX-API und die XcalibuR-Schnittstelle,
> die Ihr WinMAX bereitstellt – keinen direkten Datenbankzugriff. Klären Sie vor dem Einsatz mit Clasen, ob die API
> in Ihrer Lizenz freigeschaltet ist und welche Benutzer Sie dafür anlegen dürfen.

## Was der Server kann

| Bereich | Werkzeuge | Weg |
|---|---|---|
| Artikel lesen und suchen | `artikel_lesen`, `artikel_suchen`, `get_article`, `list_articles`, `feldkatalog`, `wertelisten`, `lieferanten_liste`, `warengruppen_liste` | API / XcalibuR |
| Artikel pflegen | `artikel_aendern_vorschau` → `artikel_aendern`, `artikel_anlegen_vorschau` → `artikel_anlegen`, `artikel_teile_anlegen_vorschau` → `artikel_teile_anlegen`, `kalkulation_vorschlag` | XcalibuR |
| Pflegeregeln prüfen | `artikel_regeln`, `artikel_pruefen` | – |
| Bilder | `artikel_bilder`, `artikel_bild_aendern_vorschau` → `artikel_bild_aendern`, `bilder_upload_anfordern`, `bilder_liste`, `bilder_stapel_vorschau`, `bilder_loeschen` | XcalibuR (Dokumentenablage) |
| Lieferanten-Abgleich | `datei_upload_anfordern`, `datei_info`, `abgleich_vorschau` | XcalibuR |
| Sicherheitsnetz | `protokoll_lesen`, `ruecknahme_vorschau` → `ruecknahme` | – |
| Aufträge und Bestand | `get_order_status`, `get_order_info`, `get_article_stock` | API |

**Jede Änderung läuft in zwei Schritten:** Die Vorschau zeigt, was sich ändert, und liefert einen Code. Erst das
ausführende Werkzeug mit diesem Code schreibt nach WinMAX. Jede Änderung landet im Änderungsprotokoll und lässt
sich über `ruecknahme` zurücknehmen (außer Neuanlagen und angehängten Teilen).

**Zwei Arten von Logins:** Lese-Logins sehen nur die lesenden Werkzeuge. Logins mit `"write": true` sehen alle.
Ohne `WINMAX_WRITE_USER` kann der Server gar nicht schreiben.

## Pflegeregeln und Hausregeln

Der Server gibt der KI verbindliche Pflegeregeln für Artikelstammdaten mit (Bezeichnung = nur Artikelart, Farbe in
Ausführung 1, Maße in Ausführung 3, Lieferzeit in Tagen, EAN-Prüfziffer, Rabatte nacheinander …) und prüft Artikel
danach.

Was in jedem Haus anders ist, steht in einer JSON-Datei: Warengruppen und die Zuordnung Artikelart → Warengruppe,
Preistexte, eigene Zusatzregeln. Vorlage ist [`src/regeln.beispiel.json`](src/regeln.beispiel.json). Kopieren Sie
sie als `regeln.json` in den Projektordner und passen Sie sie an. Fehlt ein Abschnitt, entfällt die zugehörige
Prüfung. Unter `zusatzregeln_markdown` können Sie beliebige eigene Regeln als Markdown ergänzen.

## Voraussetzungen

- WinMAX mit freigeschalteter **WinMAX-API** inkl. **XcalibuR** (bei Clasen erfragen) und je einem WinMAX-Benutzer
  zum Lesen und zum Schreiben
- Ein Linux-Server im eigenen Netz, der die WinMAX-API erreicht (meist `http://linserver`, Port 80), mit
  **Node.js 20 oder neuer**. Die WinMAX-API gehört nicht ungeschützt ins Internet: Der MCP-Server läuft im
  selben Netz und spricht sie intern an.
- Eine öffentliche HTTPS-Adresse (Reverse-Proxy, z. B. nginx mit Let's-Encrypt-Zertifikat), damit claude.ai den
  Server erreicht
- Für Bilder: das Paket `fonts-dejavu-core` (Beschriftung der Kontrollbilder)

## Installation

```bash
git clone https://github.com/Weser-Wohnwelt/winmax-mcp.git /opt/winmax-mcp
cd /opt/winmax-mcp
npm ci --omit=dev        # bzw. npm install
cp .env.example .env     # ausfüllen
cp src/regeln.beispiel.json regeln.json   # anpassen
npm test                 # Selbsttest ohne WinMAX-Verbindung
npm start
```

Der Server lauscht nur auf `127.0.0.1:PORT`. Davor gehört ein Reverse-Proxy mit HTTPS. Vorlagen liegen in
[`deploy/`](deploy):

- `nginx-site.conf`: Site mit Sicherheits-Headern und Bremse für die Anmeldung
- `nginx-conf.d-haertung.conf`: nach `/etc/nginx/conf.d/`
- `winmax-mcp.service.d-haertung.conf`: systemd-Härtung (eigener Benutzer, nur `data/` beschreibbar)

Beispiel für den systemd-Dienst `/etc/systemd/system/winmax-mcp.service`:

```ini
[Unit]
Description=WinMAX MCP Server
After=network-online.target

[Service]
WorkingDirectory=/opt/winmax-mcp
ExecStart=/usr/bin/node src/server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

## In Claude verbinden

In claude.ai unter **Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen** die Adresse
`https://<PUBLIC_URL>/mcp` eintragen. Claude öffnet die Anmeldeseite des Servers. Nach der Anmeldung stehen die
Werkzeuge im Chat bereit. In einer Organisation kann ein Admin den Connector für alle einrichten.

## Microsoft-Anmeldung (optional)

Statt der Passwörter aus `AUTH_USERS_JSON` kann die Anmeldung über Microsoft 365 / Entra ID laufen (OpenID Connect
mit PKCE, MFA übernimmt Microsoft):

1. In Entra ID eine App-Registrierung anlegen, Umleitungs-URI `https://<PUBLIC_URL>/sso/callback` (Web).
2. Zwei App-Rollen anlegen: `winmax.schreiben` und `winmax.lesen`, und sie den Benutzern zuweisen.
3. Einen geheimen Clientschlüssel erstellen.
4. `SSO_TENANT_ID`, `SSO_CLIENT_ID` und `SSO_CLIENT_SECRET` in die `.env` eintragen, oder
   `deploy/sso-einrichten.sh <Mandanten-ID>` verwenden (fragt den Schlüssel verdeckt ab).

Mit aktiver Microsoft-Anmeldung ist das Passwort-Formular aus. `NOTZUGANG=1` schaltet es als Notzugang zusätzlich ein.

## Hilfsskripte

- `node skripte/erkunden.js`: liest die Nachschlagelisten Ihrer WinMAX-API (nur lesend), gut für den ersten Test der Verbindung
- `node skripte/mcp-lesetest.js <artikelnr> <suchbegriff>`: probiert die lesenden Werkzeuge an einem echten Artikel aus
- `node skripte/werkzeug.js <werkzeug> '<json>'`: ruft ein Werkzeug direkt auf (zum Testen ohne Claude)

## Sicherheit

- Zugangsdaten nur in der `.env` (Rechte `640`, Besitzer root, Gruppe des Dienstes).
- Den Server nicht ohne HTTPS und Reverse-Proxy ins Internet stellen.
- Für die Artikelpflege einen eigenen WinMAX-Benutzer verwenden. Dann sind alle Änderungen im WinMAX-Protokoll als
  „(XcalibuR)“ mit diesem Benutzer erkennbar.
- Sicherheitslücken bitte nicht als öffentliches Issue melden, sondern über die Funktion „Report a vulnerability“
  im Reiter *Security* dieses Repositorys.

## Mitmachen

Issues und Pull Requests sind willkommen, besonders Lieferanten-Profile für weitere Herstellerformate
(`src/profile.js`) und Erfahrungen mit anderen WinMAX-Versionen. Vor einem Pull Request bitte `npm test` ausführen.
Testdaten müssen erfunden sein: keine echten Artikel, Preise, Kunden oder Zugangsdaten.

## Lizenz

[GNU Affero General Public License v3.0](LICENSE). Wer den Server verändert und anderen als Dienst anbietet, muss
den geänderten Quelltext ebenfalls zur Verfügung stellen.
