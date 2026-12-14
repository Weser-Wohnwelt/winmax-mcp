// Pflegeregeln für Artikelstammdaten (allgemein + Hausregeln aus regeln.json)
// und eine regelbasierte Prüfung einzelner Artikel. Die Prüfung ändert nichts, sie liefert Befunde und Vorschläge.

const FELDER = {
  A1_BEZEICHNUNG: 'Bezeichnung (nur Artikelart)',
  A1_MODELL: 'Modell Kunde (unser Verkaufsname)',
  A1_INTMODELL: 'Modell Lieferant (Herstellername)',
  A1_AUS1: 'Ausführung 1 – Farbe',
  A1_AUS2: 'Ausführung 2 – Art / Form / Merkmal',
  A1_AUS3: 'Ausführung 3 – Maße',
  A1_ZEIT: 'Lieferzeit in Tagen',
  A1_BARCODE: 'EAN',
  A1_LIEFART: 'Lieferantenartikelnummer',
  A1_VKP1: 'VKP 1 – Abhol-/Verkaufspreis',
  A1_VKP2: 'VKP 2 – Listenpreis / UVP',
};

// --- Hausregeln (regeln.json) ---
// Warengruppen, Preistexte und eigene Zusatzregeln sind je Möbelhaus verschieden und stehen deshalb in einer
// JSON-Datei: REGELN_DATEI (Pfad) oder regeln.json im Projektordner; fehlt beides, gilt regeln.beispiel.json.
// Fehlt ein Abschnitt (z. B. "warengruppen"), entfällt die zugehörige Prüfung.
const fs = require('fs');
const path = require('path');

function ladeRegeln() {
  const kandidaten = [process.env.REGELN_DATEI, path.join(process.cwd(), 'regeln.json'), path.join(__dirname, 'regeln.json'), path.join(__dirname, 'regeln.beispiel.json')].filter(Boolean);
  for (const datei of kandidaten) {
    if (fs.existsSync(datei)) return { datei, ...JSON.parse(fs.readFileSync(datei, 'utf8')) };
  }
  return { datei: null };
}
const HAUS = ladeRegeln();
const WG = HAUS.warengruppen || {};
const WGR_UNGUELTIG = new Set((WG.ungueltig || []).map(String));
const WGR_NAMEN = WG.namen || {};
// Artikelart (Teil der Bezeichnung, klein geschrieben) -> Warengruppe. Der längste passende Begriff gilt
// ("Couchtisch" vor "Tisch", "Schuhschrank" vor "Schrank").
const WGR_ZUORDNUNG = WG.zuordnung || {};
const FACHSORTIMENT_AB = Number(WG.fachsortiment_ab) || 0;
const FACHSORTIMENT_ERLAUBT = new Set((WG.fachsortiment_erlaubt_fuer_moebelbegriffe || []).map(String));
const PREISTEXTE = HAUS.preistexte || {};
const FIRMA = String(process.env.FIRMA_NAME || HAUS.firmenname || '').trim();
// Schreibvarianten angleichen: Kleinschreibung, ae/oe/ue -> ä/ö/ü
function normWort(s) {
  return String(s || '').toLowerCase().replace(/ae/g, 'ä').replace(/oe/g, 'ö').replace(/ue/g, 'ü');
}
const WGR_BEGRIFFE = Object.keys(WGR_ZUORDNUNG)
  .map((k) => ({ k, n: normWort(k).replace(/-/g, '') }))
  .sort((a, b) => b.n.length - a.n.length);
const grundwortTreffer = (wort) => WGR_BEGRIFFE.find((x) => wort.endsWith(x.n));

// Erwartete Warengruppe zu einer Bezeichnung: { wgr, begriff } oder null (Artikelart unbekannt).
// Es zählt das Grundwort (Wortende): "Bettlaken" ist kein Bett, "Kleiderschrank" ist ein Schrank. Das am weitesten
// rechts stehende Wort mit Treffer gewinnt ("Tisch 140x70 cm", "Sideboard Riverboat"); bei Bindestrich-Wörtern
// zuerst das ganze Wort ("Badezimmer-Unterschrank"), dann die Teile von rechts ("Wandregal-Set").
const VERBINDUNG = new Set(['mit', 'inkl', 'inklusive', 'incl', 'und', 'plus', 'ohne', 'samt', 'für', '&', '+']);
function erwarteteWarengruppe(bezeichnung) {
  // Nur bis zum ersten Verbindungswort ("Relaxsessel mit Hocker" ist ein Sessel, kein Hocker)
  const roh = normWort(bezeichnung).split(/\s+/);
  const ende = roh.findIndex((w, i) => i > 0 && VERBINDUNG.has(w.replace(/[.,;:]+$/, '')));
  const woerter = (ende > 0 ? roh.slice(0, ende) : roh).map((w) => w.replace(/[^a-zäöüß-]/g, '')).filter((w) => w.replace(/-/g, ''));
  for (let i = woerter.length - 1; i >= 0; i--) {
    const w = woerter[i];
    let t = grundwortTreffer(w.replace(/-/g, ''));
    if (!t && w.includes('-')) {
      const teile = w.split('-').filter(Boolean);
      for (let j = teile.length - 1; j >= 0 && !t; j--) t = grundwortTreffer(teile[j]);
    }
    if (t) return { wgr: WGR_ZUORDNUNG[t.k], begriff: t.k };
  }
  return null;
}

const REGELN_TEXT = `# Pflegeregeln Artikelstammdaten${FIRMA ? ` (${FIRMA})` : ''}

Saubere Stammdaten sind Voraussetzung für Bestellungen, Preisauszeichnung und Onlineshop. Jeder Eintrag muss eindeutig, logisch und vollständig sein.
**Wenn ein Feld nicht eindeutig befüllt werden kann, wird es geklärt – nicht geraten.** (Im Zweifel den Benutzer fragen.)

## Feldzuordnung WinMAX
| Begriff | Feld |
|---|---|
${Object.entries(FELDER).map(([f, b]) => `| ${b} | ${f} |`).join('\n')}

Weitere Felder der WinMAX-Maske "Artikelstamm": Statistik Modell = A1_STATMODELL, Verb.-Art.-Nr. = A1_VBNR, Kulanztage = A1_KULANZTAGE, MwSt = A1_MWST, Warengruppe = A1_WGRNR, Lieferant = A1_LIEFNR.
**Achtung A1_WEBSPERRE:** Trotz des Namens bedeutet "1" = **Artikel im Webshop anzeigen**, "0" = nicht anzeigen (Maske "Artikel in Webshop anzeigen: ja/nein"). Nur auf ausdrücklichen Wunsch ändern.
**A1_BST = Kennzeichen/Warenherkunft** (kein Bestand!): 1 Bestellen, 2 Lager, 3 Ohne Meldung, 9 Auslauf, Z Zentral, C Container, L Löschen, S Sperren/Inaktiv, O ohne Bestand, R ohne Rechnungsdruck, E Ohne Einkaufspreis. Steuert Bestellung und Verkauf – nur auf ausdrücklichen Wunsch ändern.
**A1_TPR1–A1_TPR4** = Preistext zu VKP 1–4${Object.keys(PREISTEXTE).length ? `: ${Object.entries(PREISTEXTE).map(([k, v]) => `${k} ${v}`).join(', ')}` : ' (Codes mit wertelisten nachschlagen)'}.

## Feldkatalog WinMAX-Maske P10/03 "Artikelstamm"
- **Artikel:** Lieferant A1_LIEFNR · Warengruppe A1_WGRNR · Bezeichnung A1_BEZEICHNUNG · Modell Kunde A1_MODELL · Statistik Modell A1_STATMODELL · Modell Lieferant A1_INTMODELL · Ausführung-1/2/3 A1_AUS1/A1_AUS2/A1_AUS3 · EAN-Code A1_BARCODE · Lieferzeit A1_ZEIT · Kulanztage A1_KULANZTAGE · MwSt A1_MWST · Lief.-Art-Nr A1_LIEFART · Verb.-Art.-Nr. A1_VBNR · Artikel in Webshop anzeigen A1_WEBSPERRE · Ausf. Menge A1_MENGE
- **Artikel, Textreiter unten:** Zusatz Informationen A1_BEMA · Webshop A1_WEBBESCH · Interne Zusatzbemerkung A1_INTZUSATZBEM · Lieferant A1_BEML · Energielabel A1_BEM_ENERGIELABEL · Zusatzbemerkung für Etikett A1_BEMETIKOBEN · Zusatzbemerkung 2 für Etikett A1_BEMETIKUNTEN
- **Konditionen / Kennzeichen:** Brutto-EK-Preis A1_BEKP · Rab-1…9 A1_RAB1…9 · Netto-EKP A1_NEKP · Netto-Netto-EKP A1_NNEKP · Skonto A1_SKTO · Skt-Tage A1_STG · Konditions-Datum A1_PRDT · Preistext A1_TPR1…4 · KAA-1…4 A1_KAA1…4 · VKP-1…4 A1_VKP1…4 · Textfeld unter den Preisen A1_BEMI · Provision: Verk % A1_VPROV, Prämie € A1_VPROVWERT, Fahrer % A1_FPROV, Zusatzprov % A1_ZPROV, Planungsprovision % A1_PLANUNGSPROV, Bonusprovision % A1_BONUSPROV · Artikel für Provision sperren A1_PROV_SPERRE · Kennzeichen/Warenherkunft A1_BST
- **Eigenschaften → Zusatz Eigenschaften:** Fläche A1_FLAECHE · Mengeneinheit A1_EINHEIT · Gewicht A1_GEWICHT · Verpack.-Einheit A1_VPE · Kolli A1_COLLY · Volumen A1_VOLUMEN · Mindestbestand A1_MINDESBESTAND · Bestellmenge A1_BESTELLMENGE · **Bestellwert A1_MINDESTWERT** · Frachtfreigrenzen A1_FRACHT · Artikel-Merker A1_ARTME · Nebenkosten A1_NEBENKOSTEN · Waren-Nr. A1_WARENNUMMER · Ursprungsland A1_URSPRUNGSLAND · ECO-Mobilier A1_ECO_MOBILIE · Montagezeit (min) A1_MONTAGE · Montagehinweis A1_MONTAGEHINWEIS · Schalter: EK Bestandsführung A1_EKBESTAND, Unikat A1_UNIKAT, Konv.Strafe sperren A1_SPERRE_KONVSTRAFE, Statistik/Umsatz sperren A1_UMSATZSPERRE, Werbe Artikel A1_WERBEARTIKEL
- **Eigenschaften → Preisauszeichnung** (Maße gelten nur für die Preisauszeichnung): Breite A1_BREITE · Höhe A1_HOEHE · Tiefe A1_TIEFE · Sitzhöhe A1_SITZHOEHE · Sitztiefe A1_SITZTIEFE · Durchmesser A1_DURCHMESSER
- In der Maske nicht sichtbar: A1_VTG, A1_HSP1…4, A1_FREMDEKP, A1_EXKLUSIV_BEM.

**Teile (mehrteilige Artikel):** Teile-Me. A2_KZ 0 = Standard (vollständiges Produkt), 1 = Zusatz (Upgrade/Zubehör wie Beleuchtung, Motor). Kopf-Brutto-EK und Kopf-VKP = Summe (Teilwert × Menge) der Standardteile, sofern die Teile diesen Preis führen; sonst eigener Kopfpreis (häufig VKP 3/4). Rabatte/Skonto nur am Kopf, gelten für alle Teile. In WinMAX (Reiter Teile) zeigt "Kopf" = Standardteile, "Summe" = alle Teile inkl. Zusatz (Preis der Vollausstattung). Teilbezeichnung A2_MODELL, Ausführung A2_AUSF.

**Einkaufspreise und Rabatte:** Rabatte werden nacheinander abgezogen, nicht addiert: 10 % und 5 % heißt erst 10 % vom Brutto-EK, dann 5 % vom Ergebnis (100 → 90 → 85,50). Netto-EKP = Brutto-EK × (1 − Rab-1) × (1 − Rab-2) × …; Netto-Netto-EKP = Netto-EKP × (1 − Skonto). Hersteller geben Rabatte in den Preislisten genau so an (z. B. "10 % und 5 %") → in Rab-1 und Rab-2 eintragen, nicht zusammenzählen. Netto-EKP und Netto-Netto-EKP rechnet der Connector bei Änderungen an Brutto-EK, Rabatten oder Skonto selbst (Vorschau zeigt sie als "berechnet") – nicht von Hand angeben. Meldet die Vorschau, dass der bisherige Netto-EKP nicht zur Formel passt (Zusatzrabatt des Lieferanten oder veraltet), beim Benutzer nachfragen.

## 1. Bezeichnung (A1_BEZEICHNUNG)
Nur die Artikelart / Produktgattung, z. B. "Sofa", "Teller", "Tasse", "Esstisch", "Kleiderschrank".
Keine Farbe, kein Modell, keine Maße, keine Merkmale (falsch: "Sofa Blau 2-Sitzer", "Teller Sylt 25 cm").

## 2. Modelle
- **Modell Kunde (A1_MODELL):** Name aus Kundensicht, wie in Ausstellung/Verkauf kommuniziert (z. B. Michael, Sabrina, Sandra). Normalerweise ein eigener Name, der sich vom Herstellernamen unterscheidet. **Gleicher Name wie Modell Lieferant ist erlaubt, wenn der Benutzer das möchte** – dann nicht beanstanden und nicht nachfragen.
- **Modell Lieferant (A1_INTMODELL):** Original-Modellname des Herstellers (z. B. Mikkel, Mats, Sabse, Sylt).
- Beide Felder korrekt pflegen. Ist kein Modellname verfügbar, bleiben **beide** leer (z. B. Salesfever).

## 3. Ausführungen
- **Ausführung 1 – Farbe (A1_AUS1):** nur die Farbdefinition, z. B. "Blau", "Beige", "Hochglanz weiß", "Leder Torro Braun".
- **Ausführung 2 – Art/Form/Merkmal (A1_AUS2):** z. B. "Rund", "Eckig", "Kaltschaum", "Samtweich", "Holzfuß". Keine Maße, keine Farbe.
- **Ausführung 3 – Maße (A1_AUS3):** ausschließlich Größenangaben, z. B. "200x90x75 cm", "18x10x25,6 cm", "25 cm Durchmesser".
  Immer mit Maßeinheit, Reihenfolge Breite x Höhe x Tiefe, Komma bei Dezimalstellen, keine Abkürzungen oder Zusätze wie "ca." oder "B/H/T:".
- **Aufrücken:** Die Ausführungen werden lückenlos von vorn gefüllt – keine leere Ausführung vor einer gefüllten. Gibt es kein Merkmal, rücken die Maße nach Ausführung 2 auf; gibt es auch keine Farbe, rückt alles weiter nach vorn (z. B. nur Maße → Ausführung 1). Die Maße stehen immer in der letzten gefüllten Ausführung, dort gelten die Schreibregeln für Maße.
- **Ausstattung:** Angaben wie "2 Schubladen", "1 Tür", "3 Böden, auf Rollen" sind ein Merkmal. Ist Ausführung 2 frei, dürfen sie dort stehen. Sind alle drei Ausführungen mit Farbe, Material/Merkmal und Maßen belegt, gehören sie in die Zusatzinformation (A1_BEMA) – anhängen, vorhandenen Text nicht überschreiben.

## 4. Liefer- und Identifikationsdaten
- **Lieferzeit (A1_ZEIT):** immer in Tagen, nur eine Zahl (15, 30, 46) – nicht "4 Wochen", "ca. 2–3 Wochen", "sofort".
- **EAN (A1_BARCODE):** offizielle EAN, keine Leerzeichen, keine Ergänzungen.
- **Lieferantenartikelnummer (A1_LIEFART):** eindeutige Artikelnummer des Herstellers, technische Referenz zur Bestellung. Darf **nur** hier stehen, nicht im Namen oder anderen Feldern, keine Vermischung mit internen Nummern.

## 5. Preise
- **VKP 1 (A1_VKP1):** unser Abhol- und tatsächlicher Verkaufspreis.
- **VKP 2 (A1_VKP2):** Listenpreis bzw. UVP des Herstellers (Vergleichs-/Streichpreis).
- Keine Texte wie "ca.", keine Währungsangabe, Zahlen sauber pflegen.

${Object.keys(WGR_ZUORDNUNG).length ? `## 6. Warengruppe (A1_WGRNR) – Hausregel
${FACHSORTIMENT_AB ? `- **Möbel unter ${FACHSORTIMENT_AB}, Fachsortiment ab ${FACHSORTIMENT_AB}.** Ab ${FACHSORTIMENT_AB} nur kleine Artikel aus dem Fachsortiment (Kissen, Kerzen, Deko …). Möbel nie in eine Fachsortiments-Gruppe, auch kleine Möbel nicht.\n` : ''}${(WG.zusatzregeln || []).map((r) => `- ${r}\n`).join('')}${WGR_UNGUELTIG.size ? `- Diese Gruppen nie verwenden: ${[...WGR_UNGUELTIG].join(', ')}.\n` : ''}- **Unbekannte Artikelart: nicht raten, sondern den Benutzer fragen.**
- Die Warengruppe bestehender Artikel umzustellen verschiebt die Umsatzstatistik je Warengruppe – in der Vorschau immer erwähnen.
- Zuordnung Artikelart → Warengruppe (der Connector prüft danach): Es zählt das Grundwort (Wortende, "Bettlaken" ist kein Bett) des letzten passenden Worts vor einem Verbindungswort wie "mit", "inkl.", "und" ("Relaxsessel mit Hocker" = Sessel):
${Object.entries(WGR_NAMEN).map(([wgr, name]) => {
  const arten = Object.entries(WGR_ZUORDNUNG).filter(([, w]) => w === wgr).map(([k]) => k);
  return arten.length ? `  - ${wgr} ${name}: ${arten.join(', ')}` : null;
}).filter(Boolean).join('\n')}

` : ''}## Feldkatalog, Wertelisten und Kalkulation direkt aus WinMAX
- Die Vorschauen prüfen jede Änderung gegen den Feldkatalog von WinMAX: änderbar (z. B. Lieferant A1_LIEFNR nach dem Anlegen nicht), Pflichtfeld, maximale Zeichenzahl, Ganzzahl-Felder, gültige Codes.
- Gültige Codes nie raten, sondern mit **wertelisten** nachschlagen: Preistexte (A1_TPR1–4, zweistellig z. B. "03"), MwSt-Schlüssel (A1_MWST), Preisschild-Layouts (A1_LAYOUT), Artikelkennzeichen (A1_BST), Teilemerker (A2_KZ), Montagearten, Warengruppen, Lieferanten. Feldnamen zu Begriffen des Benutzers mit **feldkatalog** finden.
- **Artikelkennzeichen A1_BST:** 1 Bestellen, 2 Lager, 3 ohne Meldung, 9 Auslauf, Z Zentral, C Container, L Löschen, S Sperren, O ohne Bestand, R ohne Rechnungsdruck, E ohne Einkaufspreis. Artikel werden nie gelöscht – Löschen, Sperren und Auslauf laufen über dieses Kennzeichen.
- **Neuanlage:** Leere Felder füllt der Connector wie WinMAX mit den Vorgaben des Lieferanten (Rabatte, Skonto, Skontotage, Lieferzeit, Kulanztage, Provision) – in der Vorschau als Quelle "Lieferant" markiert. Für leere VKP gibt es einen VK-Vorschlag aus den Kalkulationsfaktoren (KAA) des Lieferanten; gesetzt wird er nur, wenn der Benutzer ihn übernimmt.
- **kalkulation_vorschlag** rechnet aus Brutto-EK mit Lieferanten- bzw. Artikelkonditionen Netto-EKP, NNetto-EKP und VKP 1–4 vor (VKP = NNetto-EKP × KAA / 100). Bei Preisänderungen weist die Vorschau auf Abweichungen über 5 % von der Lieferanten-KAA hin – nur ein Hinweis, der Preis bleibt Entscheidung des Benutzers.
- Filialabweichungen (abweichende Preise je Filiale) und Zusatzeigenschaften (AE_*) pflegt der Connector nicht.

## Bilder (Dokumentenablage)
- **Werkzeuge:** artikel_bilder (Bilder eines Artikels ansehen), artikel_bild_aendern_vorschau (ein Artikel: hochladen, Rolle setzen/entfernen, löschen), bilder_upload_anfordern (Link, über den der Benutzer seine Bilddateien selbst hochlädt), bilder_liste (hochgeladene Bilder mit bild_id, Dateinamen und Hinweisen), bilder_stapel_vorschau (hochgeladene Bilder an viele Artikel hängen), bilder_loeschen (nicht mehr benötigte hochgeladene Bilder vom Connector entfernen – ändert nichts in WinMAX). Ausgeführt wird jede Bildvorschau mit artikel_bild_aendern.
- Ablage je Artikel unter Dokumente/Artikel/<Nr>/; Bilder für Webshop und Bildvorschau im Ordner **WebShop**.
- Die Rolle steht im Dateinamen (wie Rechtsklick in der WinMAX-Dokumentenablage): **Hauptbild_…** = Bildvorschau in WinMAX und Hauptbild im Webshop (nur Ordner WebShop), **Preisschildbild_…**, **Energielabel_…**. Mehrere Rollen werden vorangestellt (Preisschildbild_Hauptbild_…). Je Artikel genau ein Bild pro Rolle.
- Nur JPG/PNG, möglichst mindestens 800 px, Produktbild des richtigen Artikels (Farbe/Ausführung prüfen). Herkunft und Nutzungsrecht des Bildes klärt der Benutzer (z. B. Herstellerbilder für Händler).
- **Herkunft:** Bilder kommen per https-URL (direkt die Bilddatei), aus einem anderen WinMAX-Artikel oder als **Originaldatei des Benutzers über bilder_upload_anfordern** (einzeln danach mit artikel_bild_aendern_vorschau, Quelle vonUpload = bild_id). Bilddateien nie abtippen, umwandeln, verkleinern oder neu kodieren – der Benutzer lädt das unveränderte Original selbst über den Link hoch. Bilder, die nur in den Chat gezogen werden, kann der Connector nicht empfangen – dann bilder_upload_anfordern anbieten.
- **Aufbereitung für WinMAX:** Der Connector komprimiert jedes neue Bild selbst, bevor er es nach WinMAX schreibt (damit WinMAX nicht vollläuft): längere Kante höchstens 2000 px (nie vergrößert), JPEG-Qualität 85; PNG mit Transparenz bleibt PNG (nur verkleinert, verlustfrei), PNG ohne Transparenz wird JPG; EXIF-Drehung und CMYK/fremde Farbprofile werden korrigiert. Bilder innerhalb der Grenzen bleiben unverändert. Deshalb immer die **Originale** hochladen bzw. angeben (bis 10 MB) – nie selbst bzw. lokal umwandeln oder verkleinern. Die Vorschau zeigt je Bild "Original … → WinMAX …".
- **Viele Artikel:** bilder_upload_anfordern → bilder_liste → bilder_stapel_vorschau → artikel_bild_aendern. Höchstens 20 Artikel je Code; bei mehr Artikeln nach der Ausführung mit den nächsten 20 weiter. Jedes Bild ausdrücklich einer WinMAX-Artikelnummer zuordnen (EAN bzw. Lieferanten-Artikelnummer vorher mit artikel_suchen auflösen, nie raten); maßgeblich ist die bild_id, nicht der Dateiname. Unklare Zuordnungen weglassen und beim Benutzer nachfragen. Hat ein Artikel die Rolle schon (z. B. ein Hauptbild), verliert das bisherige Bild nur die Rolle (im Stapel wird nie gelöscht).
- **Kontrollbild:** Vor der Ausführung prüfen, ob jedes Bild zu Artikelnummer, Bezeichnung und Ausführung 1 (Farbe) auf seiner Kachel passt – gerade bei Farbvarianten.

## Grundregeln
Keine Mischinformationen in einem Feld · keine Doppelpflege derselben Information · keine Fantasie-Abkürzungen · einheitliche Schreibweise · Vollständigkeit ist Pflicht.

## Arbeitsweise mit diesem Connector
- **Gleichzeitig in WinMAX geöffnet?** Ist ein Artikel in WinMAX zum Bearbeiten geöffnet, sperrt WinMAX ihn: Die Schnittstelle wartet, nach 60 s bricht der Connector ab (normal < 1 s). Außerdem überschreibt die Maske beim Speichern/Schließen Änderungen mit ihrem alten Stand (Kopfpreise können dabei auf 0 fallen). Deshalb: Bei Zeitüberschreitung den Benutzer fragen, ob der Artikel in WinMAX offen ist, und um Schließen mit "Abbrechen" (nicht speichern) bitten. Danach neu lesen bzw. neue Vorschau – NICHT blind wiederholen (beim Anhängen von Teilen sonst Dubletten).
- Vor jeder Änderung/Neuanlage die Felder gegen diese Regeln prüfen (artikel_pruefen) und regelkonforme Werte vorschlagen.
- Änderungen immer erst über die Vorschau (artikel_aendern_vorschau, artikel_anlegen_vorschau, artikel_teile_anlegen_vorschau, artikel_bild_aendern_vorschau, bilder_stapel_vorschau, ruecknahme_vorschau) zeigen. **Freigabe:** Danach direkt das ausführende Werkzeug mit dem Code aufrufen – claude.ai fragt den Benutzer vor jedem Schreibwerkzeug um Erlaubnis, diese Rückfrage ist seine Bestätigung. Nicht zusätzlich im Chat fragen. Nur wenn die Vorschau Fehler, offene Rückfragen oder Entscheidungen enthält oder der Benutzer nur eine Vorschau wollte, erst klären.
- Werte, die sich nicht eindeutig aus vorhandenen Daten ergeben (z. B. Kundenmodellname, EAN, Lieferzeit), nicht erfinden, sondern beim Benutzer erfragen.
${HAUS.zusatzregeln_markdown ? `\n## Hausregeln\n${HAUS.zusatzregeln_markdown}\n` : ''}`;

// Farben/Dekore (Wortgrenzen, klein geschrieben)
const FARBEN = [
  'weiß', 'weiss', 'schwarz', 'grau', 'anthrazit', 'beige', 'braun', 'blau', 'grün', 'gruen', 'rot', 'gelb', 'orange', 'rosa',
  'pink', 'lila', 'violett', 'creme', 'cremeweiß', 'sand', 'taupe', 'natur', 'silber', 'gold', 'chrom', 'messing', 'kupfer',
  'eiche', 'buche', 'kernbuche', 'nussbaum', 'walnuss', 'kiefer', 'ahorn', 'esche', 'wenge', 'akazie', 'teak', 'hochglanz',
  'goldeiche', 'sonoma', 'artisan', 'petrol', 'mint', 'oliv', 'bordeaux', 'cognac', 'ecru', 'kaschmir',
];
const FARBE_RE = new RegExp(`(^|[^a-zäöüß])(${FARBEN.join('|')})(?=$|[^a-zäöüß])`, 'i');
const MASS_RE = /\d+([.,]\d+)?\s*(x|×)\s*\d+|\d+([.,]\d+)?\s*(cm|mm|m)\b|ø|durchmesser/i;

function text(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

function zahl(v) {
  const s = text(v);
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

function deZahl(n) {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100).replace('.', ',');
}

// GTIN/EAN-Prüfziffer (8, 12, 13, 14 Stellen)
function eanGueltig(s) {
  if (!/^\d+$/.test(s) || ![8, 12, 13, 14].includes(s.length)) return false;
  const ziffern = s.split('').map(Number);
  const pruef = ziffern.pop();
  let summe = 0;
  ziffern.reverse().forEach((z, i) => { summe += z * (i % 2 === 0 ? 3 : 1); });
  return (10 - (summe % 10)) % 10 === pruef;
}

// "B/H/T: ca.134x200x55cm" -> "134x200x55 cm" (nur Form, keine Umsortierung)
function aus3Vorschlag(s) {
  let r = s
    .replace(/\b(ca\.?|circa|etwa)\s*/gi, '')
    .replace(/^\s*(b\s*\/\s*h\s*\/\s*t|b\s*x\s*h\s*x\s*t|bxhxt|maße|masse)\s*:?\s*/i, '')
    .replace(/\s*[x×]\s*/gi, 'x')
    .replace(/(\d)\.(\d)/g, '$1,$2')
    .replace(/(\d)\s*(cm|mm)\b/gi, '$1 $2')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (/\d$/.test(r) && /\d+x\d+/.test(r)) r += ' cm';
  return r;
}

// Liefert Befunde eines Artikels: { feld, art: 'Verstoß'|'Hinweis', regel, wert, vorschlag? }
function pruefeArtikel(a) {
  const b = [];
  // id: Regel ohne Werte (Zahlen, Zitate), damit eine geänderte Zahl im Text nicht als neuer/behobener Befund zählt
  const add = (feld, art, regel, vorschlag) => b.push({
    feld, art, regel, wert: text(a[feld]), id: `${feld}|${regel.replace(/"[^"]*"/g, '""').replace(/\(([^)]*\d[^)]*)\)/g, '()').replace(/\d+([.,]\d+)?/g, '#')}`,
    ...(vorschlag !== undefined ? { vorschlag } : {}),
  });

  const bez = text(a.A1_BEZEICHNUNG);
  const modell = text(a.A1_MODELL);
  const intmodell = text(a.A1_INTMODELL);
  const aus1 = text(a.A1_AUS1);
  const aus2 = text(a.A1_AUS2);
  const aus3 = text(a.A1_AUS3);
  const liefart = text(a.A1_LIEFART);

  // 1. Bezeichnung
  if (!bez) add('A1_BEZEICHNUNG', 'Verstoß', 'Bezeichnung fehlt (Pflicht)');
  else {
    if (/\d/.test(bez)) add('A1_BEZEICHNUNG', 'Verstoß', 'Zahlen/Maße/Merkmale gehören nicht in die Bezeichnung (Merkmal → Ausführung 2, Maße → Ausführung 3)');
    const f = bez.match(FARBE_RE);
    if (f) add('A1_BEZEICHNUNG', 'Verstoß', `Farbe/Dekor "${f[2]}" gehört nicht in die Bezeichnung (→ Ausführung 1)`);
    for (const m of [modell, intmodell]) {
      if (m.length >= 3 && bez.toLowerCase().includes(m.toLowerCase())) add('A1_BEZEICHNUNG', 'Verstoß', `Modellname "${m}" gehört nicht in die Bezeichnung`);
    }
  }

  // 2. Modelle
  if (!!modell !== !!intmodell) add(modell ? 'A1_INTMODELL' : 'A1_MODELL', 'Verstoß', 'Modell Kunde und Modell Lieferant: entweder beide pflegen oder beide leer');
  // Modell Kunde = Modell Lieferant ist erlaubt, wenn der Benutzer das möchte – kein Befund

  // 3. Ausführungen – lückenlos von vorn (Aufrücken): Ohne Farbe rückt das Merkmal nach
  // Ausführung 1, ohne Merkmal rücken die Maße auf. Maße stehen immer in der letzten gefüllten Ausführung.
  const aus = [aus1, aus2, aus3];
  const AUS = ['A1_AUS1', 'A1_AUS2', 'A1_AUS3'];
  const NAME = ['Ausführung 1', 'Ausführung 2', 'Ausführung 3'];
  const luecke = aus.findIndex((w, i) => !w && aus.slice(i + 1).some(Boolean));
  if (luecke >= 0) {
    const gefuellt = aus.filter(Boolean);
    const vorschlag = AUS.map((f, i) => `${f}=${gefuellt[i] ? `"${gefuellt[i]}"` : 'leer'}`).join(', ');
    add(AUS[luecke], 'Verstoß', `${NAME[luecke]} ist leer, eine spätere Ausführung gefüllt – aufrücken (keine Lücken)`, vorschlag);
  }
  const letzte = aus.reduce((k, w, i) => (w ? i : k), -1);
  const massIndex = letzte >= 0 && MASS_RE.test(aus[letzte]) ? letzte : -1;
  const masse = massIndex >= 0 ? aus[massIndex] : '';
  const massFeld = massIndex >= 0 ? AUS[massIndex] : 'A1_AUS3';
  for (let i = 0; i < 3; i++) {
    if (aus[i] && i !== massIndex && MASS_RE.test(aus[i])) {
      add(AUS[i], 'Verstoß', `Maße gehören in die letzte gefüllte Ausführung (normal Ausführung 3), nicht in ${NAME[i]}`);
    }
  }
  if (aus2 && massIndex !== 1) {
    const f = aus2.match(FARBE_RE);
    if (f && aus1) add('A1_AUS2', 'Verstoß', `Farbe/Dekor "${f[2]}" gehört in Ausführung 1, nicht in Ausführung 2`);
  }
  if (masse) {
    const probleme = [];
    if (/\b(ca\.?|circa|etwa)/i.test(masse)) probleme.push('kein "ca."');
    if (/(b\s*\/\s*h\s*\/\s*t|bxhxt|:)/i.test(masse)) probleme.push('keine Zusätze wie "B/H/T:"');
    if (!/(cm|mm)\b|\bm\b/i.test(masse)) probleme.push('Maßeinheit fehlt');
    if (/\d\.\d/.test(masse)) probleme.push('Komma statt Punkt bei Dezimalstellen');
    if (/\d(cm|mm)\b/i.test(masse)) probleme.push('Leerzeichen vor der Einheit');
    if (FARBE_RE.test(masse)) probleme.push('Farbe gehört in Ausführung 1');
    if (probleme.length) {
      const v = aus3Vorschlag(masse);
      add(massFeld, 'Verstoß', `Schreibweise der Maße: ${probleme.join(', ')}`, v !== masse ? v : undefined);
    }
  }
  // Maße gegen die Felder Breite/Höhe/Tiefe
  const B = zahl(a.A1_BREITE); const H = zahl(a.A1_HOEHE); const T = zahl(a.A1_TIEFE);
  if (B && H && T) {
    const ausFeldern = `${deZahl(B)}x${deZahl(H)}x${deZahl(T)} cm`;
    if (!masse) {
      const frei = aus.findIndex((w) => !w);
      if (frei >= 0) add(AUS[frei], 'Hinweis', `Maße fehlen in den Ausführungen, Breite/Höhe/Tiefe sind gepflegt (gehören in ${NAME[frei]}, die erste freie)`, ausFeldern);
      else add('A1_AUS3', 'Hinweis', `Maße fehlen in den Ausführungen, Breite/Höhe/Tiefe sind gepflegt (${ausFeldern})`);
    } else {
      const zahlen = (masse.match(/\d+(?:[.,]\d+)?/g) || []).map((s) => Number(s.replace(',', '.')));
      if (zahlen.length === 3) {
        const passt = Math.abs(zahlen[0] - B) <= 1 && Math.abs(zahlen[1] - H) <= 1 && Math.abs(zahlen[2] - T) <= 1;
        if (!passt) add(massFeld, 'Hinweis', `Maße in ${NAME[massIndex]} passen nicht zu Breite/Höhe/Tiefe (${ausFeldern}) – Reihenfolge B x H x T prüfen, nicht raten`);
      }
    }
  }

  // 4. Lieferzeit, EAN, Lieferantenartikelnummer
  const zeit = text(a.A1_ZEIT);
  if (!zeit) add('A1_ZEIT', 'Hinweis', 'Lieferzeit in Tagen fehlt');
  else if (!/^\d+$/.test(zeit)) add('A1_ZEIT', 'Verstoß', 'Lieferzeit nur als Zahl in Tagen');

  const ean = text(a.A1_BARCODE);
  if (ean) {
    if (/\s/.test(ean)) add('A1_BARCODE', 'Verstoß', 'EAN ohne Leerzeichen', ean.replace(/\s+/g, ''));
    else if (!eanGueltig(ean)) add('A1_BARCODE', 'Verstoß', 'Keine gültige EAN (Länge oder Prüfziffer falsch)');
  }

  if (!liefart) add('A1_LIEFART', 'Verstoß', 'Lieferantenartikelnummer fehlt (technische Referenz zur Bestellung)');
  else if (liefart.length >= 4) {
    for (const f of ['A1_BEZEICHNUNG', 'A1_MODELL', 'A1_INTMODELL', 'A1_AUS1', 'A1_AUS2', 'A1_AUS3', 'A1_BEMETIKOBEN', 'A1_BEMETIKUNTEN', 'A1_WEBBESCH']) {
      if (text(a[f]).includes(liefart)) add(f, 'Verstoß', `Lieferantenartikelnummer ${liefart} darf nur in A1_LIEFART stehen`);
    }
  }

  // 5. Preise
  const vkp1 = zahl(a.A1_VKP1); const vkp2 = zahl(a.A1_VKP2);
  if (!vkp1) add('A1_VKP1', 'Verstoß', 'VKP 1 (Verkaufspreis) fehlt oder ist 0');
  if (vkp1 && vkp2 && vkp2 < vkp1) add('A1_VKP2', 'Hinweis', `VKP 2 (UVP ${deZahl(vkp2)}) ist kleiner als VKP 1 (${deZahl(vkp1)})`);

  // "ca." in Textfeldern
  for (const f of ['A1_BEZEICHNUNG', 'A1_AUS1', 'A1_AUS2']) {
    if (/\b(ca\.?|circa)\s/i.test(text(a[f]))) add(f, 'Verstoß', 'Keine Angaben wie "ca."');
  }

  // 6. Warengruppe
  const wgr = text(a.A1_WGRNR);
  if (wgr) {
    if (WGR_UNGUELTIG.has(wgr)) add('A1_WGRNR', 'Verstoß', `Warengruppe ${wgr} ist ungültig (Bezeichnung "Ungültig") – nie verwenden`);
    const erw = erwarteteWarengruppe(bez);
    if (erw && erw.wgr !== wgr) {
      const ziel = `${erw.wgr} ${WGR_NAMEN[erw.wgr]}`;
      if (FACHSORTIMENT_AB && Number(erw.wgr) < FACHSORTIMENT_AB && Number(wgr) >= FACHSORTIMENT_AB && !FACHSORTIMENT_ERLAUBT.has(wgr)) {
        add('A1_WGRNR', 'Verstoß', `Möbel ("${erw.begriff}") gehören nie in eine Fachsortiments-Gruppe ab ${FACHSORTIMENT_AB} – laut Warengruppen-Regel ${ziel}`, erw.wgr);
      } else {
        add('A1_WGRNR', 'Hinweis', `Artikelart "${erw.begriff}" gehört laut Warengruppen-Regel in ${ziel} (jetzt ${wgr}${WGR_NAMEN[wgr] ? ` ${WGR_NAMEN[wgr]}` : ''}) – Umstellen verschiebt die Umsatzstatistik, nur nach Rücksprache mit dem Benutzer`, erw.wgr);
      }
    }
  }
  return b;
}

module.exports = {
  REGELN_TEXT, FELDER, pruefeArtikel, erwarteteWarengruppe, WGR_UNGUELTIG, WGR_NAMEN, FARBE_RE, MASS_RE,
  _test: { eanGueltig, aus3Vorschlag, FARBE_RE, MASS_RE, WGR_ZUORDNUNG },
};
