// Lieferanten-Profile für den Abgleich (Phase C): Wie wird eine Herstellerdatei gelesen, wie werden
// Artikel gefunden und welche Spalte kommt in welches WinMAX-Feld. Reine Funktionen ohne WinMAX-Zugriff (testbar).
//
// Regeln je Feld: "ueberschreiben" (Wert aus der Datei setzen, wenn er sich unterscheidet), "nur_wenn_leer" (nur
// setzen, wenn das WinMAX-Feld leer ist), "nur_hinweis" (nicht schreiben, nur als Vorschlag melden), "leeren" (Feld
// ausdrücklich leeren – nur für das Aufrücken der Ausführungen). Leere Werte in der Datei leeren sonst nie ein Feld.
//
// Die Dateien sind ungeprüfte Eingaben: Zellwerte werden auf MAX_ZELLE Zeichen gekappt, Bezeichnungen vor der
// Bereinigung auf MAX_BEZ_EINGABE. Alle regulären Ausdrücke hier laufen linear (kein "\s*" neben "\s*", Zahlenfolgen
// nur ab ihrem Anfang, Endzeichen per Schleife statt /[…]+$/) – lange, gezielt gebaute Zellen bremsen nichts aus.
const { erwarteteWarengruppe } = require('./artikelRegeln');

const MAX_ZELLE = 2000; // Zellwerte aus Dateien höchstens so lang
const MAX_NR = 100; // Artikelnummern höchstens so lang
const MAX_BEZ_EINGABE = 300; // Bezeichnung/Programm vor den Regex-Bereinigungen kürzen
const MAX_ZAHL = 40; // längere Texte sind keine Zahl
const MAX_EK_ABWEICHUNG = 0.05; // mehr als 5 % Preislisten-Zeilen mit EK in anderer Spalte = Datei passt nicht
const EK_UNPLAUSIBEL = 1e7; // EK mit acht und mehr Stellen vor dem Komma = Zolltarif-, EAN- oder Artikelnummer
const MAX_EK = 100000; // EK darüber ist auffällig hoch …
const MAX_EK_HOCH_ANTEIL = 0.05; // … bei mehr als 5 % der Zeilen passt die Datei nicht
// Überschrift über der erkannten EK-Spalte, die sicher keinen Einkaufspreis bezeichnet (Masterdatei, Logistikdaten)
const EK_KOPF_FALSCH = /zoll|tarif|\bean|gtin|cbm|volumen|gewicht|\bkg\b/i;
const MAX_NAMEN = 30; // so viele nicht übernommene Artikelnummern nennt ein Hinweis höchstens

// Pflichtspalten der Masterdatei (Schreibweise wie in der Kopfzeile der Sit-Masterdatei; Groß-/Kleinschreibung und
// Leerraum egal). Fehlt eine, wird die Datei abgelehnt – eine umbenannte Spalte würde sonst still leere Werte liefern
// und z. B. Ausführungen aufrücken lassen.
const MASTER_PFLICHTSPALTEN = Object.freeze(['Artikelnr.', 'EAN', 'Programm', 'Artikel', 'Material', 'Farbe', 'Breite Aufbaumaß', 'Tiefe Aufbaumaß', 'Höhe Aufbaumaß']);
// Weitere ausgewertete Spalten: fehlen sie, bleiben nur die zugehörigen Felder unabgeglichen (Hinweis, keine Ablehnung)
const MASTER_WEITERE_SPALTEN = Object.freeze(['Beschreibung 2', 'Anzahl Colli', 'Ges. cbm', 'Ges. Gewicht', 'Herstellungsland', 'Zolltarifnummer']);
const AUSFUEHRUNGEN = ['A1_AUS1', 'A1_AUS2', 'A1_AUS3'];
// Typische Masterdatei-Überschriften (Begriffe, die in einer EK-Preisliste nicht vorkommen), je Begriff ein Muster
// auf der vergleichbar gemachten Überschrift (normKopf, höchstens 200 Zeichen; die Muster laufen linear)
const MASTER_TYPISCH = Object.freeze([
  /^farbe$/, /^material$/, /^breite aufbauma(ß|ss)$/, /^höhe aufbauma(ß|ss)$/, /^tiefe aufbauma(ß|ss)$/,
  /zolltarif/, /\bcbm\b/, /gewicht/, /^anzahl colli$/, /^herstellungsland$/,
]);
const MIN_MASTER_BEGRIFFE = 3; // so viele davon in der Kopfzeile = Masterdatei

// Zellwert als getrimmter String, höchstens max Zeichen
function zelle(c, max = MAX_ZELLE) {
  return String(c === null || c === undefined ? '' : c).trim().slice(0, max);
}

// Spaltenüberschrift vergleichbar machen: Unicode-NFC, Leerraum (auch geschützte Leerzeichen) einfach, klein
function normKopf(s) {
  return zelle(s, 200).normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

// 0 -> "A", 25 -> "Z", 26 -> "AA" (für Meldungen)
function spaltenBuchstabe(index) {
  let s = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// Zeichen am Ende entfernen, solange sie Leerraum oder in "zeichen" enthalten sind. Schleife statt /[…]+$/: der
// Ausdruck prüft jede Startstelle einer langen Folge solcher Zeichen bis zum Ende und wird so quadratisch.
function schneideEnde(s, zeichen) {
  let e = s.length;
  while (e > 0 && (zeichen.includes(s[e - 1]) || /\s/.test(s[e - 1]))) e--;
  return s.slice(0, e);
}

// Artikelnummer des Herstellers vergleichbar machen: Groß, ohne Leerzeichen, führende Nullen je Zifferngruppe weg
// ("09114-98" = "9114-98", in WinMAX teils ohne führende Null gepflegt)
function schluessel(nr) {
  return String(nr === null || nr === undefined ? '' : nr).trim().toUpperCase().replace(/\s+/g, '').replace(/\d+/g, (z) => z.replace(/^0+(?=\d)/, ''));
}

// "140,00" / "140.00" / "140" -> Zahl oder null
function zahl(v) {
  const roh = String(v === null || v === undefined ? '' : v).trim();
  if (!roh || roh.length > MAX_ZAHL) return null;
  const s = roh.replace(/\s/g, '');
  const t = /^-?\d{1,3}(\.\d{3})+,\d+$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

// Zahl im deutschen Format ohne überflüssige Nachkommastellen ("140", "64,5")
function deZahl(n) {
  return String(Math.round(n * 100) / 100).replace('.', ',');
}

// Zahl für WinMAX-Zahlenfelder (Punkt als Dezimaltrenner)
function wmZahl(n) {
  return String(Math.round(n * 100000) / 100000);
}

// "RIVERBOAT" -> "Riverboat", "THIS & THAT" -> "This & That"
function titel(s) {
  return String(s || '').trim().toLowerCase().replace(/(^|[\s&/-])([a-zäöüß])/g, (m, a, b) => a + b.toUpperCase());
}

// Bezeichnung nach den Pflegeregeln: nur die Artikelart (ohne "#", Maße, "3-teilig"). Eingabe vorher gekürzt.
function bereinigeBezeichnung(s) {
  return bereinigeText(String(s || '').slice(0, MAX_BEZ_EINGABE));
}
// Die Bereinigung selbst (linear auch ohne Kürzung): Leerraum vor jedem Schritt auf ein Leerzeichen bringen, dann
// genügt " ?" statt "\s*" (keine zwei "\s*" nebeneinander); Zahlen nur ab dem Anfang einer Ziffernfolge ((?<!\d), \b).
const einLeer = (s) => s.replace(/\s+/g, ' ');
function bereinigeText(s) {
  let t = einLeer(String(s || '').replace(/#/g, ''));
  t = einLeer(t.replace(/,? ?(?<!\d)\d+ ?-? ?teilig/gi, ''));
  t = einLeer(t.replace(/\b\d+(?:[.,]\d+)? ?[x×] ?\d+(?:[.,]\d+)?(?: ?[x×] ?\d+(?:[.,]\d+)?)? ?(?:cm|mm)?/gi, ''));
  t = einLeer(t.replace(/\b\d+(?:[.,]\d+)? ?(?:cm|mm)\b/gi, ''));
  return schneideEnde(t, ',;-').trim();
}

// Ausführungen fassen 50 Zeichen. Längere Texte: bis zum ersten Komma, sonst an der letzten Wortgrenze; der volle
// Text kommt zusätzlich in die Zusatzinformation (Vorschlag).
const MAX_AUS = 50;
function kuerze(text) {
  const t = String(text || '').trim();
  if (t.length <= MAX_AUS) return { kurz: t, gekuerzt: false };
  const erster = t.split(',')[0].trim();
  if (erster && erster.length <= MAX_AUS) return { kurz: erster, gekuerzt: true };
  // Die beiden Ausdrücke laufen nur auf höchstens 51 Zeichen
  const schnitt = schneideEnde(t.slice(0, MAX_AUS + 1).replace(/\s+\S*$/, ''), ',;+&-');
  const ohneFuell = schnitt.replace(/\s+(und|mit|oder|bzw\.?|sowie|in|aus)$/i, '');
  return { kurz: ohneFuell || schnitt || t.slice(0, MAX_AUS), gekuerzt: true };
}

// Programmnamen, die in Wahrheit Kategorien sind (Sit: "Stuhl", "Tisch", "Garten" …) – dann kein Modellname
function istKategorie(programm) {
  const p = String(programm || '').trim().slice(0, MAX_BEZ_EINGABE);
  return !p || !!erwarteteWarengruppe(p) || /^(garten|zubehör|zubehoer|outdoor)$/i.test(p);
}

// --- Leser für die Dateiarten ---

// Masterdatei: Kopfzeile mit "Artikelnr." und "EAN"; Spalten über die Überschrift (Groß-/Kleinschreibung und
// Leerraum egal, die Schlüsselspalte auch als "Artikel-Nr."). Zusätzlich im Ergebnis: spalte(name) -> Index oder -1,
// mehrfach (Überschriften, die mehrfach vorkommen – es gilt die erste), lang (Spalte -> Anzahl gekappter Zellen).
function leseMasterdatei(tabelle) {
  const istNr = (c) => /^artikel-?nr\.?$/i.test(String(c ?? '').trim());
  for (const blatt of tabelle.blaetter) {
    const kopfIndex = blatt.zeilen.findIndex((z) => z.some(istNr) && z.some((c) => /^ean$/i.test(String(c ?? '').trim())));
    if (kopfIndex < 0) continue;
    const kopf = blatt.zeilen[kopfIndex].map((c) => zelle(c));
    const nrSpalte = kopf.findIndex(istNr);
    const index = new Map();
    const mehrfach = [];
    kopf.forEach((k, j) => {
      const n = normKopf(k);
      if (!n) return;
      if (!index.has(n)) index.set(n, j);
      else if (!mehrfach.includes(k)) mehrfach.push(k);
    });
    if (!index.has(normKopf('Artikelnr.'))) index.set(normKopf('Artikelnr.'), nrSpalte);
    const cache = new Map();
    const spalte = (name) => {
      if (!cache.has(name)) cache.set(name, index.has(normKopf(name)) ? index.get(normKopf(name)) : -1);
      return cache.get(name);
    };
    const lang = {};
    const zeilen = [];
    for (let i = kopfIndex + 1; i < blatt.zeilen.length; i++) {
      const z = blatt.zeilen[i];
      const nr = zelle(z[nrSpalte], MAX_NR);
      if (!nr) continue;
      z.forEach((c, j) => {
        if (typeof c === 'string' && c.length > MAX_ZELLE && c.trim().length > MAX_ZELLE) {
          const name = kopf[j] || `Spalte ${spaltenBuchstabe(j)}`;
          lang[name] = (lang[name] || 0) + 1;
        }
      });
      const wert = (name) => {
        const s = spalte(name);
        return s < 0 ? '' : zelle(z[s]);
      };
      zeilen.push({ zeile: i + 1, nr, wert });
    }
    return { blatt: blatt.name, kopf, zeilen, spalte, mehrfach, lang };
  }
  return null;
}

// Welche der Spalten fehlen in der gelesenen Masterdatei? (Namen wie übergeben)
function fehlendeSpalten(master, namen) {
  return namen.filter((n) => master.spalte(n) < 0);
}

// Wie viele typische Masterdatei-Begriffe (MASTER_TYPISCH) kommen in dieser Zeile als Überschrift vor?
function masterBegriffe(zeile) {
  const k = (zeile || []).slice(0, 1000).map(normKopf).filter(Boolean);
  return MASTER_TYPISCH.filter((re) => k.some((c) => re.test(c))).length;
}

// Hat die Tabelle eine Kopfzeile mit typischen Masterdatei-Überschriften (mindestens zwei Begriffe in einer der ersten
// 100 Zeilen eines Blatts)? Dann ist sie keine Preisliste, auch wenn die Schlüsselspalte anders heißt.
function hatMasterKopf(tabelle) {
  return tabelle.blaetter.some((b) => b.zeilen.slice(0, 100).some((z) => masterBegriffe(z) >= 2));
}

// Preisliste: Zeilen mit Artikelnummer (erste gefüllte Zelle) und EK (letzte Zahl der Zeile); Titelzeilen fallen weg.
// Die EK-Spalte ist die Spalte, in der die meisten Artikelzeilen ihre letzte Zahl haben. Zeilen mit der letzten Zahl
// in einer anderen Spalte (verrutscht, Zusatzspalte …) werden nicht übernommen, sondern in "abweichend" gezählt;
// Zeilen mit Artikelnummer, aber ohne lesbare Zahl ebenfalls nicht (in "ohneEk").
// Ergebnis: { blatt, zeilen: [{ zeile, nr, ek, texte }], ekSpalte (Index), kandidaten, abweichend: [Zeilennummern],
//   ohneEk: [Zeilennummern], uebersprungen: [{ zeile, nr, grund: 'spalte' | 'ohne_ek' }] (beide Arten nach Zeile),
//   ekKopf: Überschrift über der EK-Spalte ('' ohne Kopfzeile), ekKopfZeile (Zeilennummer, 0 ohne Kopfzeile) }
function lesePreisliste(tabelle, nummernMuster = /^(\d{4,6}-\d{2}|\d{5,10})$/) {
  for (const blatt of tabelle.blaetter) {
    const kandidaten = [];
    const ohneZahl = [];
    blatt.zeilen.forEach((z, i) => {
      const zellen = z.map((c) => zelle(c));
      const erste = zellen.findIndex((c) => c !== '');
      if (erste < 0 || !nummernMuster.test(zellen[erste])) return;
      let ekIndex = -1;
      for (let j = zellen.length - 1; j > erste; j--) if (zahl(zellen[j]) !== null) { ekIndex = j; break; }
      if (ekIndex < 0) { ohneZahl.push({ zeile: i + 1, nr: zellen[erste].slice(0, MAX_NR), grund: 'ohne_ek' }); return; }
      kandidaten.push({ zeile: i + 1, zellen, erste, ekIndex });
    });
    if (!kandidaten.length) continue;
    const anzahl = new Map();
    for (const k of kandidaten) anzahl.set(k.ekIndex, (anzahl.get(k.ekIndex) || 0) + 1);
    const ekSpalte = [...anzahl].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    const zeilen = [];
    const abweichend = [];
    const uebersprungen = [...ohneZahl];
    for (const k of kandidaten) {
      if (k.ekIndex !== ekSpalte) {
        abweichend.push(k.zeile);
        uebersprungen.push({ zeile: k.zeile, nr: k.zellen[k.erste].slice(0, MAX_NR), grund: 'spalte' });
        continue;
      }
      const texte = k.zellen.slice(k.erste + 1, ekSpalte).filter(Boolean);
      zeilen.push({ zeile: k.zeile, nr: k.zellen[k.erste], ek: zahl(k.zellen[ekSpalte]), texte });
    }
    uebersprungen.sort((a, b) => a.zeile - b.zeile);
    // Kopfzeile: von der ersten Artikelzeile aufwärts die erste Zeile mit Text (keine Zahl wie "8.27") in der EK-Spalte
    let ekKopf = '';
    let ekKopfZeile = 0;
    for (let i = kandidaten[0].zeile - 2; i >= 0; i--) {
      const c = zelle((blatt.zeilen[i] || [])[ekSpalte], 200);
      if (c && zahl(c) === null) { ekKopf = c; ekKopfZeile = i + 1; break; }
    }
    return {
      blatt: blatt.name, zeilen, ekSpalte, kandidaten: kandidaten.length, abweichend,
      ohneEk: ohneZahl.map((x) => x.zeile), uebersprungen, ekKopf, ekKopfZeile,
    };
  }
  return null;
}

// WinMAX-Tabelle (für Hersteller mit ganz anderem Format, von Claude per Code umgewandelt):
// Kopfzeile mit WinMAX-Feldnamen, Schlüsselspalte A1_LIEFART. Die Werte gehen 1:1 in die Felder und werden deshalb
// nicht gekappt (hier läuft kein Ausdruck über die Werte).
function leseWinmaxTabelle(tabelle) {
  for (const blatt of tabelle.blaetter) {
    const kopfIndex = blatt.zeilen.findIndex((z) => z.some((c) => String(c ?? '').trim().toUpperCase() === 'A1_LIEFART'));
    if (kopfIndex < 0) continue;
    const kopf = blatt.zeilen[kopfIndex].map((c) => String(c ?? '').trim().toUpperCase());
    const nrSpalte = kopf.indexOf('A1_LIEFART');
    const zeilen = [];
    for (let i = kopfIndex + 1; i < blatt.zeilen.length; i++) {
      const z = blatt.zeilen[i];
      const nr = zelle(z[nrSpalte], MAX_NR);
      if (!nr) continue;
      const felder = {};
      kopf.forEach((k, j) => { if (/^A1_[A-Z0-9_]+$/.test(k) && k !== 'A1_LIEFART') felder[k] = String(z[j] ?? '').trim(); });
      zeilen.push({ zeile: i + 1, nr, felder });
    }
    return { blatt: blatt.name, kopf, zeilen };
  }
  return null;
}

// --- Profile ---

const PROFILE = {
  'sit-familie': {
    name: 'Sit Möbel / Möbilia / SalesFever: Masterdatei (CSV/XLSX) und EK-Preisliste',
    freigegeben: false, // Feldzuordnung noch nicht in der Praxis freigegeben – Vorschau genau ansehen
    // Bisherige Ausstattung (z. B. "2 Schubladen"), die Farbe/Material/Maße verdrängen, bleibt erhalten:
    // freie Ausführung oder Zusatzinformation
    ausstattungInZusatz: true,
    dateien: { stammdaten: 'Masterdatei mit Kopfzeile "Artikelnr.;EAN;Programm;Artikel;…"', preisliste: 'EK-Preisliste (Artikelnr, [Programm], Artikel, EK)' },
    pflichtspalten: MASTER_PFLICHTSPALTEN,
    weitereSpalten: MASTER_WEITERE_SPALTEN,
    // Werte je Artikel aus den gelesenen Dateien bestimmen: { FELD: { wert, regel, quelle } }
    felder({ stamm, preis }) {
      const f = {};
      const setze = (feld, wert, regel, quelle) => {
        if (wert === null || wert === undefined || String(wert).trim() === '') return;
        f[feld] = { wert: String(wert), regel, quelle };
      };
      if (preis && preis.ek !== null) setze('A1_BEKP', wmZahl(preis.ek), 'ueberschreiben', 'Preisliste: EK');
      if (stamm) {
        const w = stamm.wert;
        setze('A1_BARCODE', w('EAN'), 'ueberschreiben', 'EAN');
        const b = zahl(w('Breite Aufbaumaß'));
        const h = zahl(w('Höhe Aufbaumaß'));
        const t = zahl(w('Tiefe Aufbaumaß'));
        // Ausführungen lückenlos (Pflegeregel Aufrücken): Farbe, Material, Maße – was fehlt, rückt nach vorn.
        // Ein fehlender Teil gilt als "unbekannt", nicht als "leer": Geleert wird eine Ausführung nur, wenn ein späterer
        // Teil über sie hinweg nach vorn gerückt ist (bis zur ursprünglichen Stelle des am weitesten gerückten Teils).
        // Fehlen z. B. nur die Maße (B/H/T leer oder 0), bleibt Ausführung 3 unangetastet; fehlt alles, alle drei.
        // Zu lange Texte gekürzt, der volle Text geht in die Zusatzinformation.
        const langtexte = [];
        const passend = (text, name) => {
          const k = kuerze(text);
          if (k.gekuerzt) langtexte.push(`${name}: ${String(text).trim()}`);
          return k.kurz;
        };
        const teile = [
          { wert: passend(w('Farbe'), 'Farbe'), name: 'Farbe' },
          { wert: passend(w('Material'), 'Material'), name: 'Material' },
          { wert: b && h && t ? `${deZahl(b)}x${deZahl(h)}x${deZahl(t)} cm` : '', name: 'Aufbaumaße B x H x T' },
        ].map((x, ursprung) => ({ ...x, ursprung })).filter((x) => x.wert);
        const leerenBis = teile.reduce((m, x) => Math.max(m, x.ursprung), -1);
        AUSFUEHRUNGEN.forEach((feld, i) => {
          const x = teile[i];
          if (x) setze(feld, x.wert, 'ueberschreiben', x.ursprung === i ? x.name : `${x.name} (aufgerückt)`);
          else if (i <= leerenBis) f[feld] = { wert: '', regel: 'leeren', quelle: 'Aufrücken: Ausführung bleibt leer' };
        });
        if (b) setze('A1_BREITE', wmZahl(b), 'ueberschreiben', 'Breite Aufbaumaß');
        if (h) setze('A1_HOEHE', wmZahl(h), 'ueberschreiben', 'Höhe Aufbaumaß');
        if (t) setze('A1_TIEFE', wmZahl(t), 'ueberschreiben', 'Tiefe Aufbaumaß');
        const gew = zahl(w('Ges. Gewicht'));
        if (gew) setze('A1_GEWICHT', wmZahl(gew), 'ueberschreiben', 'Ges. Gewicht');
        const cbm = zahl(w('Ges. cbm'));
        if (cbm) setze('A1_VOLUMEN', wmZahl(cbm), 'ueberschreiben', 'Ges. cbm');
        const colli = zahl(w('Anzahl Colli'));
        if (colli) setze('A1_COLLY', String(Math.round(colli)), 'ueberschreiben', 'Anzahl Colli');
        setze('A1_URSPRUNGSLAND', w('Herstellungsland'), 'ueberschreiben', 'Herstellungsland');
        // "[,.]0+$" läuft linear: jede Startstelle braucht ein Komma/einen Punkt, die Nullen dahinter gehören nur ihr
        const zoll = w('Zolltarifnummer').replace(/[,.]0+$/, '').replace(/\D/g, '');
        setze('A1_WARENNUMMER', zoll, 'ueberschreiben', 'Zolltarifnummer');
        const zusatz = [...langtexte, w('Beschreibung 2')].filter(Boolean).join(' · ');
        setze('A1_BEMA', zusatz, 'nur_wenn_leer', langtexte.length ? 'Beschreibung 2 + volle Texte zu langer Ausführungen' : 'Beschreibung 2');
        // Modellnamen nur in leere Felder (gepflegte Namen wie "TOM TAILOR" bleiben)
        const programm = w('Programm');
        if (!istKategorie(programm)) {
          setze('A1_MODELL', titel(programm), 'nur_wenn_leer', 'Programm');
          setze('A1_INTMODELL', titel(programm), 'nur_wenn_leer', 'Programm');
        }
        const bez = bereinigeBezeichnung(w('Artikel'));
        setze('A1_BEZEICHNUNG', bez, 'nur_hinweis', 'Artikel (bereinigt)');
        const wg = erwarteteWarengruppe(bez);
        if (wg) setze('A1_WGRNR', wg.wgr, 'ueberschreiben', `Warengruppen-Regel ("${wg.begriff}")`);
      } else if (preis && preis.texte.length) {
        const bez = bereinigeBezeichnung(preis.texte[preis.texte.length - 1]);
        setze('A1_BEZEICHNUNG', bez, 'nur_hinweis', 'Preisliste: Artikel (bereinigt)');
      }
      return f;
    },
  },
  'winmax-tabelle': {
    name: 'WinMAX-Tabelle: Kopfzeile mit WinMAX-Feldnamen (A1_…), Schlüssel A1_LIEFART – für Hersteller mit eigenem Format, von Claude per Code aus der Originaldatei erzeugt',
    freigegeben: true,
    // Die Werte kommen 1:1 aus der Tabelle des Benutzers (nicht über wmZahl o. Ä.): Zahlen können noch in deutscher
    // Schreibweise stehen ("140,00") und müssen vom Aufrufer für WinMAX normalisiert werden.
    rohwerte: true,
    dateien: { stammdaten: 'WinMAX-Tabelle (CSV/XLSX) mit Spalte A1_LIEFART und weiteren A1_-Feldern' },
    felder({ wmtab }) {
      const f = {};
      for (const [feld, wert] of Object.entries((wmtab && wmtab.felder) || {})) {
        if (String(wert).trim() !== '') f[feld] = { wert: String(wert).trim(), regel: 'ueberschreiben', quelle: `Spalte ${feld}` };
      }
      return f;
    },
  },
};

const anf = (liste) => liste.map((n) => `"${n}"`).join(', ');
const prozent = (anteil) => String(Math.round(anteil * 1000) / 10).replace('.', ',');
const zeilenListe = (nummern, max = 5) => `${nummern.slice(0, max).join(', ')}${nummern.length > max ? ' …' : ''}`;
// "01100-10 (Zeile 42), …" – höchstens MAX_NAMEN Artikel, dahinter die Anzahl der übrigen
const artikelListe = (liste) => `${liste.slice(0, MAX_NAMEN).map((x) => `${x.nr} (Zeile ${x.zeile})`).join(', ')}`
  + `${liste.length > MAX_NAMEN ? ` und ${liste.length - MAX_NAMEN} weitere` : ''}`;
const ekBeispiele = (liste) => `${liste.slice(0, 5).map((z) => `Zeile ${z.zeile}: ${z.ek}`).join(', ')}${liste.length > 5 ? ' …' : ''}`;

// Masterdatei prüfen: Pflichtspalten vorhanden und nicht durchgehend leer, ausgewertete Spalten nicht doppelt
function pruefeMasterdatei(t, profil, probleme, hinweise) {
  const pflicht = profil.pflichtspalten || MASTER_PFLICHTSPALTEN;
  const weitere = profil.weitereSpalten || MASTER_WEITERE_SPALTEN;
  const fehlend = fehlendeSpalten(t, pflicht);
  if (fehlend.length) {
    probleme.push(`In der Masterdatei (Blatt "${t.blatt}") ${fehlend.length === 1 ? 'fehlt die Pflichtspalte' : 'fehlen die Pflichtspalten'} ${anf(fehlend)}. `
      + `Erwartet werden die Überschriften ${anf(pflicht)} – bitte die Originaldatei des Herstellers ohne umbenannte oder gelöschte Spalten hochladen.`);
  }
  // Eine vorhandene, aber in allen Artikelzeilen leere Pflichtspalte zählt wie eine fehlende: sonst gälte z. B. jede
  // Farbe als fehlend, Material und Maße rückten bei allen Artikeln auf und gepflegte Farben würden verdrängt.
  if (t.zeilen.length) {
    const leer = pflicht.filter((n) => t.spalte(n) >= 0 && !t.zeilen.some((z) => z.wert(n) !== ''));
    if (leer.length) {
      probleme.push(`In der Masterdatei (Blatt "${t.blatt}") ${leer.length === 1 ? 'ist die Pflichtspalte' : 'sind die Pflichtspalten'} ${anf(leer)} `
        + `${t.zeilen.length === 1 ? 'in der einzigen Artikelzeile' : `in allen ${t.zeilen.length} Artikelzeilen`} leer – das zählt wie eine fehlende Spalte, sonst würden gepflegte Werte in WinMAX überschrieben. `
        + 'Bitte die vollständige Originaldatei des Herstellers hochladen.');
    }
  }
  const genutzt = new Set([...pflicht, ...weitere].map(normKopf));
  const doppelt = t.mehrfach.filter((k) => genutzt.has(normKopf(k)));
  if (doppelt.length) probleme.push(`In der Masterdatei ${doppelt.length === 1 ? 'kommt die Spalte' : 'kommen die Spalten'} ${anf(doppelt)} mehrfach vor – nicht eindeutig, welche gilt.`);
  const fehlendWeitere = fehlendeSpalten(t, weitere);
  if (fehlendWeitere.length) hinweise.push(`Masterdatei ohne ${anf(fehlendWeitere)} – die zugehörigen Felder werden nicht abgeglichen.`);
  const lang = Object.entries(t.lang).filter(([name]) => genutzt.has(normKopf(name)));
  if (lang.length) hinweise.push(`Masterdatei: Zellen länger als ${MAX_ZELLE} Zeichen wurden gekürzt (${lang.map(([name, n]) => `"${name}" ${n}×`).join(', ')}).`);
}

// Preisliste prüfen und lesen; liefert die Zeilen oder null (Problem eingetragen)
function pruefePreisliste(tabelle, probleme, hinweise) {
  // Masterdatei = Kopfzeile mit "Artikelnr." und "EAN" UND typischen Masterdatei-Spalten. Eine Preisliste, die nur
  // zusätzlich eine EAN-Spalte (oder ein EAN-Blatt) hat, wird als Preisliste gelesen.
  const m = leseMasterdatei(tabelle);
  if (m && masterBegriffe(m.kopf) >= MIN_MASTER_BEGRIFFE) {
    probleme.push('Preisliste: Das ist eine Masterdatei, keine Preisliste (Kopfzeile mit "Artikelnr.", "EAN" und Spalten wie "Farbe", "Material", "Aufbaumaß"). '
      + 'Bitte die EK-Preisliste angeben; die Masterdatei gehört zu "stammdaten".');
    return null;
  }
  const t = lesePreisliste(tabelle);
  if (!t) {
    probleme.push('In der Preisliste keine Zeilen mit Artikelnummer und EK gefunden.');
    return null;
  }
  const spalte = spaltenBuchstabe(t.ekSpalte);
  if (EK_KOPF_FALSCH.test(t.ekKopf)) {
    probleme.push(`Preisliste: Als EK wurde Spalte ${spalte} erkannt, die Überschrift darüber ist aber "${t.ekKopf.slice(0, 60)}" (Zeile ${t.ekKopfZeile}) – `
      + 'das ist kein Einkaufspreis. Die Datei wird nicht verwendet. Eine Masterdatei gehört zu "stammdaten"; als "preisliste" bitte die EK-Preisliste angeben.');
    return null;
  }
  const anteil = t.abweichend.length / t.kandidaten;
  if (anteil > MAX_EK_ABWEICHUNG) {
    probleme.push(`Preisliste: Der EK steht nicht einheitlich in einer Spalte – bei ${t.abweichend.length} von ${t.kandidaten} Artikelzeilen (${prozent(anteil)} %) `
      + `ist die letzte Zahl nicht in Spalte ${spalte} (z. B. Zeile ${zeilenListe(t.abweichend)}). Mehr als ${prozent(MAX_EK_ABWEICHUNG)} % – die Datei wird nicht verwendet. `
      + 'Bitte prüfen, ob Spalten verrutscht sind oder zusätzliche Zahlenspalten (z. B. UVP, VE) enthalten sind.');
    return null;
  }
  // Plausibilität der EK-Werte: acht und mehr Stellen sind Zolltarif-, EAN- oder Artikelnummern, kein Preis
  const riesig = t.zeilen.filter((z) => Math.abs(z.ek) >= EK_UNPLAUSIBEL);
  if (riesig.length) {
    probleme.push(`Preisliste: In Spalte ${spalte} (als EK erkannt) ${riesig.length === 1 ? 'steht ein Wert' : `stehen ${riesig.length} Werte`} mit acht oder mehr Stellen `
      + `(${ekBeispiele(riesig)}) – das sind keine Einkaufspreise, sondern vermutlich Zolltarif-, EAN- oder Artikelnummern. Die Datei wird nicht verwendet; `
      + 'bitte prüfen, ob die richtige Datei bzw. das richtige Blatt angegeben ist.');
    return null;
  }
  const hoch = t.zeilen.filter((z) => z.ek > MAX_EK);
  if (hoch.length / t.zeilen.length > MAX_EK_HOCH_ANTEIL) {
    probleme.push(`Preisliste: Bei ${hoch.length} von ${t.zeilen.length} Artikelzeilen (${prozent(hoch.length / t.zeilen.length)} %) liegt der EK in Spalte ${spalte} `
      + `über 100.000 (${ekBeispiele(hoch)}) – unplausibel, die Datei wird nicht verwendet. Bitte prüfen, ob die richtige Spalte bzw. Datei angegeben ist.`);
    return null;
  }
  const spaltenFehl = t.uebersprungen.filter((x) => x.grund === 'spalte');
  if (spaltenFehl.length) {
    hinweise.push(`Preisliste: ${spaltenFehl.length} Zeile${spaltenFehl.length === 1 ? '' : 'n'} nicht übernommen, weil der EK nicht in Spalte ${spalte} steht: `
      + `${artikelListe(spaltenFehl)} – bitte von Hand prüfen (aus diesen Zeilen wird kein EK übernommen).`);
  }
  const ohneEk = t.uebersprungen.filter((x) => x.grund === 'ohne_ek');
  if (ohneEk.length) {
    hinweise.push(`Preisliste: ${ohneEk.length} Zeile${ohneEk.length === 1 ? '' : 'n'} mit Artikelnummer, aber ohne lesbaren EK nicht übernommen: `
      + `${artikelListe(ohneEk)} – bitte von Hand prüfen (aus diesen Zeilen wird kein EK übernommen).`);
  }
  return t;
}

// Dateien lesen und je Artikelnummer zusammenführen: Map schluessel -> { nr, stamm?, preis?, wmtab? }.
// probleme (nicht leer = Dateien ablehnen), hinweise (nur anzeigen, z. B. übersprungene Preislisten-Zeilen),
// ohneWert (immer vorhanden, ggf. leer): Schlüssel (schluessel()) der Preislisten-Zeilen mit Artikelnummer, die nicht
// übernommen wurden (kein lesbarer EK, EK in anderer Spalte) – diese Artikel sind nicht "nur in WinMAX".
function sammleDatensaetze(profilName, { stammdaten, preisliste }) {
  const datensaetze = new Map();
  const doppelt = [];
  const probleme = [];
  const hinweise = [];
  const ohneWert = new Set();
  const profil = PROFILE[profilName] || {};
  const merke = (nr, art, daten) => {
    const k = schluessel(nr);
    const e = datensaetze.get(k) || { nr };
    if (e[art]) doppelt.push(`${nr} (${art}, Zeile ${daten.zeile})`);
    else e[art] = daten;
    datensaetze.set(k, e);
  };
  if (profilName === 'winmax-tabelle') {
    const t = stammdaten && leseWinmaxTabelle(stammdaten);
    if (!t) probleme.push('In der WinMAX-Tabelle fehlt die Kopfzeile mit der Spalte A1_LIEFART.');
    else for (const z of t.zeilen) merke(z.nr, 'wmtab', z);
  } else {
    if (stammdaten) {
      const t = leseMasterdatei(stammdaten);
      if (!t) {
        // "Offenbar eine Preisliste" nur ohne typische Masterdatei-Überschriften – eine Masterdatei mit anders benannter
        // Schlüsselspalte soll nicht zu "preisliste" geschickt werden
        const masterKopf = hatMasterKopf(stammdaten);
        const zusatz = masterKopf
          ? ' Die Datei hat Masterdatei-Spalten (z. B. "Farbe", "Material") – bitte die Originaldatei des Herstellers mit den Überschriften "Artikelnr." und "EAN" hochladen.'
          : (lesePreisliste(stammdaten) ? ' Das ist offenbar eine Preisliste – sie gehört zu "preisliste".' : '');
        probleme.push(`In der Stammdaten-Datei keine Kopfzeile mit "Artikelnr." und "EAN" gefunden.${zusatz}`);
      } else {
        pruefeMasterdatei(t, profil, probleme, hinweise);
        for (const z of t.zeilen) merke(z.nr, 'stamm', z);
      }
    }
    if (preisliste) {
      const t = pruefePreisliste(preisliste, probleme, hinweise);
      if (t) {
        for (const z of t.zeilen) merke(z.nr, 'preis', z);
        for (const x of t.uebersprungen) ohneWert.add(schluessel(x.nr));
      }
    }
  }
  return { datensaetze, doppelt, probleme, hinweise, ohneWert: [...ohneWert] };
}

module.exports = {
  PROFILE, schluessel, sammleDatensaetze, MASTER_PFLICHTSPALTEN, MASTER_WEITERE_SPALTEN,
  _test: {
    zahl, deZahl, wmZahl, titel, bereinigeBezeichnung, istKategorie, kuerze, leseMasterdatei, lesePreisliste, leseWinmaxTabelle,
    bereinigeText, schneideEnde, zelle, normKopf, fehlendeSpalten, spaltenBuchstabe, MAX_ZELLE, MAX_BEZ_EINGABE, MAX_EK_ABWEICHUNG,
    masterBegriffe, hatMasterKopf, EK_UNPLAUSIBEL, MAX_EK, MAX_NAMEN,
  },
};
