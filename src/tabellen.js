'use strict';
// Tabellenleser für Lieferantendateien (Herstellerstammdaten, Preislisten) als CSV oder XLSX.
//
// Die Dateien laden Benutzer hoch, die Bytes sind also ungeprüfte Eingaben aus dem Internet. Deshalb:
// - keine npm-Abhängigkeit: eigener kleiner ZIP-Leser (Entpacken über Node-zlib) und einfacher XML-Scanner,
// - harte Grenzen gegen ZIP-Bomben und Speicherüberlauf (siehe GRENZEN),
// - keine Entity-Erweiterung, DOCTYPE wird abgelehnt,
// - nur Verfahren mit linearer Laufzeit (keine Regex mit Rückverfolgung über lange Eingaben),
// - verständliche deutsche Fehlermeldungen (Klasse TabellenFehler, erbt von Error).
//
// Ergebnis: { typ: 'csv' | 'xlsx', blaetter: [{ name, zeilen: string[][] }], hinweise?: string[] }
// - hinweise gibt es nur, wenn beim Lesen etwas nachgebessert wurde (z. B. Kodierung der CSV-Datei).
// - Jede Zelle ist ein String. Spaltenpositionen bleiben erhalten, Lücken werden mit '' aufgefüllt.
// - Zellwerte sind eigenständige Kopien: Das Ergebnis wird stundenlang vorgehalten und darf den
//   entpackten XML- bzw. CSV-Text nicht mit im Speicher halten (siehe eigeneKopie).
// - Komplett leere Zeilen am Ende fallen weg; Leerzeilen mittendrin bleiben als [] erhalten.
// - CSV-Zeilen behalten alle Felder (auch leere am Zeilenende). XLSX-Zeilen enden mit der letzten
//   gefüllten Zelle, weil Excel formatierte Leerzellen mitspeichert, die keine Spalten erzeugen sollen.
// - Zellinhalte werden nicht getrimmt; nur ein UTF-8-BOM am Dateianfang entfällt.
// - XLSX: Zahlen bleiben wie gespeichert (nur Gleitkomma-Artefakte werden bereinigt), Datumswerte
//   werden nicht umgerechnet, Formeln/Formate/verbundene Zellen werden ignoriert.
const zlib = require('zlib');
const { isUtf8 } = require('buffer');

// Standardgrenzen (Schutz vor ZIP-Bomben und zu großen Tabellen)
const GRENZEN = Object.freeze({
  gesamtEntpackt: 100 * 1024 * 1024, // Summe aller entpackten ZIP-Einträge (bei CSV: Dateigröße)
  proEintrag: 40 * 1024 * 1024, // ein einzelner entpackter ZIP-Eintrag
  zellen: 500000, // Zellen über alle Blätter, inkl. Lückenzellen; jede Leerzeile zählt als 1
  blaetter: 50, // Tabellenblätter je Arbeitsmappe
  tagLaenge: 65536, // Zeichen je XML-Start-Tag von < bis > (Excel: meist einige hundert, lange sqref-Bereiche mehr)
});

const MAX_ZEILE = 1048576; // Excel: Zeilen 1..1048576
const MAX_SPALTE = 16384; // Excel: Spalten A..XFD
const TRENNER = [';', ',', '\t', '|']; // Reihenfolge = Vorrang bei Gleichstand

class TabellenFehler extends Error {
  constructor(text) {
    super(text);
    this.name = 'TabellenFehler';
  }
}
const fehler = (text) => new TabellenFehler(text);

// ---------------------------------------------------------------------------------------------
// Kleine Hilfen für Meldungen

// 1234567 -> "1.234.567" (Schleife statt Lookahead-Regex, die bei langen Ziffernfolgen quadratisch wäre)
function tausender(n) {
  const s = String(n);
  if (!/^\d+$/.test(s)) return s;
  let r = '';
  for (let i = 0; i < s.length; i++) r += (i > 0 && (s.length - i) % 3 === 0 ? '.' : '') + s[i];
  return r;
}
function groesse(bytes) {
  if (bytes >= 1024 * 1024) return `${String(+(bytes / 1048576).toFixed(1)).replace('.', ',')} MB`;
  return `${tausender(bytes)} Bytes`;
}
// Werte aus der Datei nur gekürzt in Meldungen übernehmen
const kurz = (s, n = 80) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));

function spaltenName(index) {
  let s = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// Eigenständige Kopie eines Strings, der im Ergebnis gespeichert wird. V8 legt Teilstrings ab 13 Zeichen
// (slice, substring, Regex-Treffer) nur als Verweis auf den ganzen Ausgangstext an (SlicedString); ein
// einziger gespeicherter Zellwert hielte so das komplette entpackte XML bzw. den CSV-Text im Speicher,
// solange die Datei vorgehalten wird (Stunden). ' ' + s ergibt einen verketteten String, den slice()
// zwingend in einen neuen flachen String umkopiert; das Teilstück verweist dann nur noch auf diese Kopie
// (ein Zeichen länger). Kürzere Strings kopiert V8 ohnehin. Abgesichert durch einen Speichertest.
const eigeneKopie = (s) => (s.length < 13 ? s : (` ${s}`).slice(1));

const kaputtXlsx = (detail) => fehler(`Die Excel-Datei ist beschädigt oder unvollständig${detail ? ` (${detail})` : ''}. `
  + 'Bitte die Datei in Excel öffnen, neu speichern und erneut hochladen.');
const zuVieleZellen = (g) => fehler(`Die Tabelle ist zu groß: mehr als ${tausender(g.zellen)} Zellen `
  + '(leere Zellen bis zur letzten gefüllten Spalte und Leerzeilen zählen mit). '
  + 'Bitte nur die benötigten Zeilen und Spalten hochladen oder die Datei aufteilen.');
const verschluesselt = () => fehler('Die Excel-Datei ist verschlüsselt bzw. kennwortgeschützt. '
  + 'Bitte ohne Kennwort speichern und erneut hochladen.');

// ---------------------------------------------------------------------------------------------
// Einstieg

// leseTabelle(buffer, dateiname = '') -> { typ: 'csv' | 'xlsx', blaetter: [{ name, zeilen }], hinweise?: string[] }
function leseTabelle(buffer, dateiname = '') {
  return lese(buffer, dateiname, GRENZEN);
}

// Wie leseTabelle, aber mit überschreibbaren Grenzen (für Tests)
function lese(buffer, dateiname = '', grenzen = {}) {
  const g = { ...GRENZEN, ...grenzen };
  let buf;
  if (Buffer.isBuffer(buffer)) buf = buffer;
  else if (buffer instanceof Uint8Array) buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  else if (buffer instanceof ArrayBuffer) buf = Buffer.from(buffer);
  else throw fehler('Es wurden keine Dateidaten übergeben.');
  if (buf.length === 0) throw fehler('Die Datei ist leer.');
  try {
    const hinweise = [];
    const ergebnis = istZip(buf)
      ? { typ: 'xlsx', blaetter: leseXlsx(buf, g) }
      : { typ: 'csv', blaetter: [{ name: 'CSV', zeilen: leseCsv(buf, String(dateiname || ''), g, hinweise) }] };
    if (hinweise.length) ergebnis.hinweise = hinweise;
    return ergebnis;
  } catch (e) {
    if (e instanceof TabellenFehler) throw e;
    // Unerwartete Fehler (z. B. Lesezugriff hinter dem Pufferende) verständlich weiterreichen
    throw fehler(`Die Datei konnte nicht gelesen werden, sie ist vermutlich beschädigt (${kurz(e && e.message, 200)}).`);
  }
}

const istZip = (buf) => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

// ---------------------------------------------------------------------------------------------
// CSV

function leseCsv(buf, dateiname, g, hinweise = null) {
  if (buf.length > g.gesamtEntpackt) throw fehler(`Die CSV-Datei ist zu groß (mehr als ${groesse(g.gesamtEntpackt)}).`);
  const { text, ersatz, hinweis } = dekodiere(buf, dateiname);
  if (/^\s*<(?:!doctype|html|\?xml|table|workbook)/i.test(text.slice(0, 300))) {
    throw fehler('Die Datei ist eine HTML- oder XML-Datei und keine Tabelle im Format CSV oder XLSX. '
      + 'Bitte in Excel öffnen und als .xlsx oder CSV speichern.');
  }
  // Excel-Hinweiszeile „sep=;“ am Anfang legt den Trenner fest und ist selbst keine Datenzeile
  const sep = /^sep=([^"\r\n])(?:\r\n|\n|\r|$)/i.exec(text);
  const zeilen = sep ? parseCsv(text, sep[1], sep[0].length, g) : parseCsv(text, erkenneTrenner(text), 0, g);
  if (hinweise) {
    if (hinweis) hinweise.push(hinweis);
    // erst nach dem Parsen: Zeilennummern = Datensätze wie in datei_info (siehe ersatzHinweis)
    if (ersatz) hinweise.push(ersatzHinweis(ersatz, zeilen));
  }
  return zeilen;
}

// Bytes -> { text, ersatz (Anzahl eingesetzter U+FFFD), hinweis (Satz zur Kodierung oder null) }.
// UTF-16 nur mit BOM (Excel „Unicode-Text“). Sonst:
// - mit UTF-8-BOM immer UTF-8; ungültige Bytes werden zu U+FFFD,
// - ohne BOM: gültiges UTF-8 als UTF-8. Sonst entscheidet das Verhältnis von ungültigen Bytes (fehler) zu
//   plausiblen UTF-8-Zeichen (plausibel, siehe istPlausibel): fehler >= plausibel -> Windows-1252 (Excel
//   „CSV (Trennzeichen-getrennt)“), sonst UTF-8 mit U+FFFD für die ungültigen Bytes. Gültige, aber
//   unplausible Folgen zählen nicht: In Windows-1252 ergibt z. B. "ß“" (DF 93) zufällig gültiges UTF-8 (U+07D3),
//   das darf eine reine 1252-Datei nicht kippen. Wird eine Datei mit plausiblen UTF-8-Zeichen trotzdem als
//   Windows-1252 gelesen (gemischte Datei), sagt der Hinweis das ausdrücklich (dort steht dann Mojibake).
function dekodiere(buf, dateiname = '') {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const rest = Buffer.from(buf.subarray(2));
    if (rest.length % 2) throw fehler('Die Textdatei (UTF-16) ist unvollständig.');
    if (buf[0] === 0xfe) rest.swap16(); // Big Endian -> Little Endian
    return { text: rest.toString('utf16le'), ersatz: 0, hinweis: null };
  }
  pruefeTextformat(buf, dateiname);
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const daten = bom ? buf.subarray(3) : buf;
  if (istUtf8(daten)) return { text: utf8Decoder().decode(daten), ersatz: 0, hinweis: null };
  const p = pruefeUtf8(daten, 0);
  if (!bom && p.fehler >= p.plausibel) {
    const hinweis = p.plausibel
      ? `Gemischte Kodierung: ${tausender(p.plausibel)} ${p.plausibel === 1 ? 'Zeichen sah' : 'Zeichen sahen'} nach UTF-8 aus `
        + `und ${p.plausibel === 1 ? 'wurde' : 'wurden'} als Windows-1252 gelesen (z. B. „Ã¼“ statt „ü“) – `
        + 'Datei bitte als „CSV UTF-8“ speichern und neu hochladen.'
      : 'Datei als Windows-1252 gelesen (kein gültiges UTF-8).';
    return { text: windows1252().decode(daten), ersatz: 0, hinweis };
  }
  return { text: utf8Decoder().decode(daten), ersatz: p.fehler, hinweis: null };
}

// Bytes -> Text wie dekodiere; der Kodierungshinweis kommt als Satz in hinweise (Array, optional).
// Den Ersatzzeichen-Hinweis bildet leseCsv erst nach dem Parsen (Zeilennummern = Datensätze).
function dekodiereText(buf, dateiname = '', hinweise = null) {
  const d = dekodiere(buf, dateiname);
  if (hinweise && d.hinweis) hinweise.push(d.hinweis);
  return d.text;
}

// nicht fatal: ungültige Bytes werden nach WHATWG-Regel zu je einem U+FFFD; ein weiteres BOM bleibt Text
let utf8 = null;
const utf8Decoder = () => utf8 || (utf8 = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }));

function istUtf8(daten) {
  if (typeof isUtf8 === 'function') return isUtf8(daten); // nativ, schnell (Node >= 18.14)
  return pruefeUtf8(daten).fehler === 0;
}

// Plausible Zeichen deutscher bzw. europäischer Texte (Beleg für UTF-8): Latin-1-Zeichen ab U+00A0 und
// Latin Extended-A, kombinierende Akzente, allgemeine Satzzeichen („“–…), € und ™. Nicht dabei: C1-Steuer-
// zeichen U+0080–U+009F und alles, was Windows-1252-Paare wie "ß“" (DF 93 -> U+07D3) zufällig ergeben.
const istPlausibel = (cp) => (cp >= 0xa0 && cp <= 0x17f) || (cp >= 0x300 && cp <= 0x36f)
  || (cp >= 0x2000 && cp <= 0x206f) || cp === 0x20ac || cp === 0x2122;

// Prüft Bytes als UTF-8 nach dem WHATWG-Dekodieralgorithmus (zählt also genau die Ersatzzeichen, die
// TextDecoder einsetzt) in einem Durchlauf. Ergebnis: { fehler, mehrbyte (gültige Mehrbytefolgen),
// plausibel (davon plausible Zeichen, siehe istPlausibel), zeilen (die ersten maxZeilen Textzeilen der
// Rohdaten mit Fehlern), zeilenAnzahl (alle Textzeilen mit Fehlern) }. Zeilenenden: LF, CRLF oder CR allein.
// Die Textzeilen dienen nur der Diagnose; der Hinweis für Benutzer nummeriert nach Datensätzen (ersatzHinweis).
function pruefeUtf8(b, maxZeilen = 10) {
  const n = b.length;
  let fehlerAnzahl = 0;
  let mehrbyte = 0;
  let plausibel = 0;
  let cp = 0; // Codepunkt der laufenden Mehrbytefolge
  let zeile = 1;
  let letzte = 0;
  let zeilenAnzahl = 0;
  const zeilen = [];
  const melde = () => {
    fehlerAnzahl++;
    if (zeile !== letzte) {
      letzte = zeile;
      zeilenAnzahl++;
      if (zeilen.length < maxZeilen) zeilen.push(zeile);
    }
  };
  let noetig = 0; // noch erwartete Folgebytes
  let unten = 0x80;
  let oben = 0xbf;
  for (let i = 0; i < n; i++) {
    const x = b[i];
    if (noetig) {
      if (x >= unten && x <= oben) {
        unten = 0x80;
        oben = 0xbf;
        cp = (cp << 6) | (x & 0x3f);
        if (--noetig === 0) {
          mehrbyte++;
          if (istPlausibel(cp)) plausibel++;
        }
        continue;
      }
      // Folge abgebrochen: ein Ersatzzeichen, dann dieses Byte neu bewerten (gehört noch zur selben Zeile)
      noetig = 0;
      unten = 0x80;
      oben = 0xbf;
      melde();
    }
    if (x < 0x80) {
      if (x === 0x0a || (x === 0x0d && b[i + 1] !== 0x0a)) zeile++;
    } else if (x >= 0xc2 && x <= 0xdf) {
      cp = x & 0x1f;
      noetig = 1;
    } else if (x >= 0xe0 && x <= 0xef) {
      if (x === 0xe0) unten = 0xa0; else if (x === 0xed) oben = 0x9f; // keine überlangen Formen, keine Surrogate
      cp = x & 0x0f;
      noetig = 2;
    } else if (x >= 0xf0 && x <= 0xf4) {
      if (x === 0xf0) unten = 0x90; else if (x === 0xf4) oben = 0x8f; // keine überlangen Formen, max. U+10FFFF
      cp = x & 0x07;
      noetig = 3;
    } else melde(); // 0x80–0xC1, 0xF5–0xFF: nie gültiges Startbyte
  }
  if (noetig) melde(); // abgeschnittene Folge am Dateiende
  return { fehler: fehlerAnzahl, mehrbyte, plausibel, zeilen, zeilenAnzahl };
}

// Hinweis zu eingesetzten Ersatzzeichen (anzahl = eingesetzte U+FFFD) mit den betroffenen Zeilen. Zeilennummer
// = Datensatz der geparsten Tabelle ab 1, wie datei_info und die Profilmeldungen zählen: Eine sep=-Zeile ist
// kein Datensatz, ein Feld mit Zeilenumbrüchen bleibt ein Datensatz. Betroffen = Zeile mit U+FFFD in einer
// Zelle (ein schon in der Datei gültig kodiertes U+FFFD zählt dabei mit). Höchstens maxZeilen Nummern.
function ersatzHinweis(anzahl, zeilen, maxZeilen = 10) {
  const betroffen = [];
  let weitere = 0;
  for (let i = 0; i < zeilen.length; i++) {
    if (!zeilen[i].some((c) => c.includes('\uFFFD'))) continue;
    if (betroffen.length < maxZeilen) betroffen.push(i + 1); else weitere++;
  }
  const wo = betroffen.length
    ? ` in ${betroffen.length + weitere === 1 ? 'Zeile' : 'Zeilen'} ${betroffen.join(', ')}${weitere ? ` und ${tausender(weitere)} weiteren` : ''}`
    : ''; // Ersatzzeichen nur in der sep=-Zeile
  return `${tausender(anzahl)} ${anzahl === 1 ? 'ungültiges Zeichen' : 'ungültige Zeichen'} (UTF-8) durch „\uFFFD“ ersetzt${wo}.`;
}

let w1252 = null;
function windows1252() {
  if (!w1252) {
    try {
      w1252 = new TextDecoder('windows-1252');
    } catch {
      throw fehler('Die Datei ist nicht UTF-8-kodiert, und diese Node.js-Installation kann Windows-1252 nicht lesen. '
        + 'Bitte die Datei als „CSV UTF-8“ speichern.');
    }
  }
  return w1252;
}

// Erkennbare Nicht-Text-Formate mit hilfreicher Meldung ablehnen, statt sie als CSV zu deuten
function pruefeTextformat(buf, dateiname) {
  const beginnt = (bytes) => buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);
  if (beginnt([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    throw fehler('Die Datei ist im alten Excel-Format (.xls) gespeichert oder kennwortgeschützt. '
      + 'Bitte in Excel ohne Kennwort als „Excel-Arbeitsmappe (.xlsx)“ oder als CSV speichern und erneut hochladen.');
  }
  if (beginnt([0x25, 0x50, 0x44, 0x46, 0x2d])) {
    throw fehler('Die Datei ist ein PDF und keine Tabelle. Bitte die Liste als Excel-Datei (.xlsx) oder CSV anfordern.');
  }
  const endung = /\.(xlsx|xlsm|xltx|xltm)$/i.exec(dateiname);
  if (endung) {
    throw fehler(`Die Datei hat die Endung .${endung[1].toLowerCase()}, ist aber keine gültige Excel-Datei `
      + '(beschädigt oder falsch benannt).');
  }
  if (buf.includes(0)) {
    throw fehler('Die Datei enthält Binärdaten und ist weder eine CSV-Datei noch eine Excel-Arbeitsmappe (.xlsx).');
  }
}

// Trenner aus der ersten nicht-leeren logischen Zeile: häufigstes Zeichen außerhalb von Anführungszeichen
function erkenneTrenner(text, start = 0) {
  const n = text.length;
  let i = start;
  while (i < n) {
    const anzahl = [0, 0, 0, 0];
    let inQuote = false;
    let leer = true;
    for (; i < n; i++) {
      const c = text[i];
      if (c === '"') { inQuote = !inQuote; leer = false; continue; }
      if (!inQuote && (c === '\n' || c === '\r')) break;
      if (c !== ' ') leer = false;
      if (!inQuote) {
        const k = TRENNER.indexOf(c);
        if (k !== -1) anzahl[k]++;
      }
    }
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2; else i += 1;
    if (leer) continue;
    let beste = 0;
    for (let k = 1; k < TRENNER.length; k++) if (anzahl[k] > anzahl[beste]) beste = k;
    return TRENNER[beste]; // alles 0 -> ';'
  }
  return ';';
}

function zeilenNummer(text, pos) {
  let nr = 1;
  for (let p = text.indexOf('\n'); p !== -1 && p < pos; p = text.indexOf('\n', p + 1)) nr++;
  return nr;
}

// CSV nach RFC 4180: Felder in "..." mit "" als Anführungszeichen, Trenner und Zeilenumbrüche im Feld,
// Zeilenende CRLF, LF oder CR. Nachsichtig: Text nach dem schließenden " wird angehängt, " mitten im
// ungequoteten Feld bleibt stehen. Ein nicht geschlossenes " ist ein Fehler (sonst verschluckt es den Rest).
function parseCsv(text, trenner, start = 0, g = GRENZEN) {
  const zeilen = [];
  const n = text.length;
  const T = trenner.charCodeAt(0);
  let zeile = [];
  let zellen = 0;
  let i = start;
  if (i >= n) return zeilen;
  const feldEnde = (k) => {
    while (k < n) {
      const c = text.charCodeAt(k);
      if (c === T || c === 10 || c === 13) break;
      k++;
    }
    return k;
  };
  for (;;) {
    let wert;
    if (text.charCodeAt(i) === 34) {
      let teile = '';
      let j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q === -1) {
          throw fehler(`Die CSV-Datei ist fehlerhaft: Ein Anführungszeichen in Zeile ${zeilenNummer(text, i)} wird nicht geschlossen.`);
        }
        teile += text.slice(j, q);
        if (text.charCodeAt(q + 1) === 34) { teile += '"'; j = q + 2; } else { j = q + 1; break; }
      }
      const k = feldEnde(j);
      wert = k > j ? teile + text.slice(j, k) : teile;
      i = k;
    } else {
      const k = feldEnde(i);
      wert = text.slice(i, k);
      i = k;
    }
    zeile.push(eigeneKopie(wert));
    if (++zellen > g.zellen) throw zuVieleZellen(g);
    const c = i < n ? text.charCodeAt(i) : -1;
    if (c === T) { i++; continue; }
    // Zeilenende oder Textende
    if (c === 13 && text.charCodeAt(i + 1) === 10) i += 2; else i++;
    zeilen.push(zeile.length === 1 && zeile[0] === '' ? [] : zeile);
    zeile = [];
    if (i >= n) break;
  }
  while (zeilen.length && zeilen[zeilen.length - 1].every((z) => z === '')) zeilen.pop();
  return zeilen;
}

// ---------------------------------------------------------------------------------------------
// ZIP (nur was XLSX braucht: Methode 0 und 8, kein ZIP64, keine Verschlüsselung, ein Datenträger)

function oeffneZip(buf) {
  const n = buf.length;
  if (n < 22) throw kaputtXlsx('ZIP-Verzeichnis fehlt');
  // Ende des Zentralverzeichnisses rückwärts suchen (Kommentar höchstens 64 KB)
  const untergrenze = Math.max(0, n - 22 - 0xffff);
  let eocd = -1;
  for (let p = n - 22; p >= untergrenze; p--) {
    if (buf[p] === 0x50 && buf.readUInt32LE(p) === 0x06054b50 && p + 22 + buf.readUInt16LE(p + 20) <= n) { eocd = p; break; }
  }
  if (eocd === -1) throw kaputtXlsx('ZIP-Verzeichnis fehlt');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const anzahlHier = buf.readUInt16LE(eocd + 8);
  const anzahl = buf.readUInt16LE(eocd + 10);
  const cdGroesse = buf.readUInt32LE(eocd + 12);
  const cdStart = buf.readUInt32LE(eocd + 16);
  if (anzahl === 0xffff || anzahlHier === 0xffff || cdGroesse === 0xffffffff || cdStart === 0xffffffff
    || (eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50)) {
    throw fehler('Die Excel-Datei verwendet das ZIP64-Format (sehr große Datei). Das wird nicht unterstützt; '
      + 'bitte eine kleinere Datei oder CSV hochladen.');
  }
  if (disk !== 0 || cdDisk !== 0 || anzahlHier !== anzahl) {
    throw fehler('Die Datei ist ein mehrteiliges ZIP-Archiv; das wird nicht unterstützt.');
  }
  const cdEnde = cdStart + cdGroesse;
  if (cdEnde > eocd) throw kaputtXlsx('ZIP-Verzeichnis abgeschnitten');
  const eintraege = new Map();
  let p = cdStart;
  for (let k = 0; k < anzahl; k++) {
    if (p + 46 > cdEnde || buf.readUInt32LE(p) !== 0x02014b50) throw kaputtXlsx('ZIP-Verzeichnis fehlerhaft');
    const flags = buf.readUInt16LE(p + 8);
    const methode = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const gepackt = buf.readUInt32LE(p + 20);
    const entpackt = buf.readUInt32LE(p + 24);
    const nameLaenge = buf.readUInt16LE(p + 28);
    const ende = p + 46 + nameLaenge + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const startDisk = buf.readUInt16LE(p + 34);
    const lokal = buf.readUInt32LE(p + 42);
    if (ende > cdEnde) throw kaputtXlsx('ZIP-Verzeichnis fehlerhaft');
    if (gepackt === 0xffffffff || entpackt === 0xffffffff || lokal === 0xffffffff || startDisk === 0xffff) {
      throw fehler('Die Excel-Datei verwendet das ZIP64-Format (sehr große Datei). Das wird nicht unterstützt.');
    }
    if (flags & 1) throw verschluesselt();
    const name = buf.toString('utf8', p + 46, p + 46 + nameLaenge);
    if (eintraege.has(name)) throw kaputtXlsx(`Eintrag „${kurz(name)}“ ist doppelt vorhanden`);
    eintraege.set(name, { name, flags, methode, crc, gepackt, entpackt, lokal });
    p = ende;
  }
  return { buf, eintraege, cdStart, entpackt: 0 };
}

// Einen Eintrag entpacken; nur xl/* und [Content_Types].xml, mit Größen- und Prüfsummenkontrolle
function entpacke(zip, e, g) {
  if (!(e.name.startsWith('xl/') || e.name === '[Content_Types].xml')) {
    throw fehler(`Die Excel-Datei verweist auf „${kurz(e.name)}“ außerhalb des Excel-Bereichs; das wird nicht gelesen.`);
  }
  const { buf } = zip;
  const rest = g.gesamtEntpackt - zip.entpackt;
  const max = Math.min(g.proEintrag, rest);
  const zuGross = () => fehler(max === g.proEintrag && g.proEintrag < rest
    ? `Ein Bestandteil der Excel-Datei („${kurz(e.name)}“) ist entpackt größer als ${groesse(g.proEintrag)}. `
      + 'Das wird zum Schutz vor ZIP-Bomben nicht gelesen; bitte die Datei aufteilen oder als CSV speichern.'
    : `Die Excel-Datei ist entpackt größer als ${groesse(g.gesamtEntpackt)}. `
      + 'Das wird zum Schutz vor ZIP-Bomben nicht gelesen; bitte die Datei aufteilen oder als CSV speichern.');
  if (e.entpackt > max) throw zuGross();
  const p = e.lokal;
  if (p + 30 > zip.cdStart || buf.readUInt32LE(p) !== 0x04034b50) throw kaputtXlsx(`Eintrag „${kurz(e.name)}“ nicht gefunden`);
  if (buf.readUInt16LE(p + 6) & 1) throw verschluesselt();
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const ende = start + e.gepackt;
  if (ende > zip.cdStart) throw kaputtXlsx(`Eintrag „${kurz(e.name)}“ ist abgeschnitten`);
  const roh = buf.subarray(start, ende);
  let daten;
  if (e.methode === 0) {
    if (e.gepackt !== e.entpackt) throw kaputtXlsx(`Größe von „${kurz(e.name)}“ stimmt nicht`);
    daten = roh;
  } else if (e.methode === 8) {
    try {
      daten = zlib.inflateRawSync(roh, { maxOutputLength: Math.max(1, max) });
    } catch (err) {
      if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError)) throw zuGross();
      throw kaputtXlsx(`„${kurz(e.name)}“ lässt sich nicht entpacken`);
    }
  } else {
    throw fehler(`Die Excel-Datei verwendet ein nicht unterstütztes Komprimierungsverfahren (Nr. ${e.methode}).`);
  }
  if (daten.length > max) throw zuGross();
  if (daten.length !== e.entpackt) throw kaputtXlsx(`Größe von „${kurz(e.name)}“ stimmt nicht`);
  if (typeof zlib.crc32 === 'function' && (zlib.crc32(daten) >>> 0) !== e.crc) {
    throw kaputtXlsx(`Prüfsumme von „${kurz(e.name)}“ stimmt nicht`);
  }
  zip.entpackt += daten.length;
  return daten;
}

// ---------------------------------------------------------------------------------------------
// XML (bewusst einfach: die OOXML-Strukturen sind flach und bekannt)

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function dekodiereEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e];
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

// OOXML-Escapes in Texten: _x000D_ = CR usw.; _x005F_ maskiert einen Unterstrich (ein Durchlauf genügt)
function entferneXEscapes(s) {
  if (s.indexOf('_x') === -1) return s;
  return s.replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}

// Bytes eines XML-Eintrags -> Text, Zeilenenden wie ein XML-Parser auf LF normalisieren
function xmlText(daten) {
  let s;
  if (daten.length >= 2 && daten[0] === 0xff && daten[1] === 0xfe) s = daten.toString('utf16le', 2);
  else s = daten.toString('utf8', daten.length >= 3 && daten[0] === 0xef && daten[1] === 0xbb && daten[2] === 0xbf ? 3 : 0);
  return s.indexOf('\r') === -1 ? s : s.replace(/\r\n?/g, '\n');
}

const lokalName = (name) => name.slice(name.indexOf(':') + 1); // Präfix weg: x:c -> c
const istLeerraum = (c) => c === 32 || c === 9 || c === 10 || c === 13;

// Attribute eines Start-Tags (Text nach dem Elementnamen): name="wert" oder name='wert', Leerraum um = erlaubt.
// Zeichenweise in einem Durchlauf mit linearer Laufzeit (die frühere Regex /([^\s=]+)\s*=\s*(?:"…"|'…')/g
// brauchte bei langen Tags quadratisch viel Zeit). Unbrauchbare Stücke werden wie von der Regex übersprungen.
// Linear auch bei offenen Anführungszeichen: scheitert die Suche nach " (bzw. '), folgt keins mehr, sie
// scheitert also höchstens einmal je Art.
function attribute(s) {
  const a = Object.create(null);
  const n = s.length;
  let i = 0;
  while (i < n) {
    while (i < n && istLeerraum(s.charCodeAt(i))) i++;
    const von = i;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 61 || istLeerraum(c)) break;
      i++;
    }
    if (i === von) { i++; continue; } // '=' ohne Namen (oder Ende)
    const name = s.slice(von, i);
    let k = i;
    while (k < n && istLeerraum(s.charCodeAt(k))) k++;
    if (s.charCodeAt(k) !== 61) { i = k; continue; } // Name ohne '=': überspringen
    k++;
    while (k < n && istLeerraum(s.charCodeAt(k))) k++;
    const q = s.charCodeAt(k);
    if (q !== 34 && q !== 39) { i = k; continue; } // Wert ohne Anführungszeichen: überspringen
    const e = s.indexOf(q === 34 ? '"' : "'", k + 1);
    if (e === -1) { i = k; continue; } // nicht geschlossen: ab dem Anführungszeichen weiterlesen (wie die Regex)
    a[name] = dekodiereEntities(s.slice(k + 1, e));
    i = e + 1;
  }
  return a;
}

// Läuft einmal durch das XML und meldet:
//   h.start(lokalerName, selbstschliessend, attrVon, attrBis)  – Attribute: attribute(xml.slice(attrVon, attrBis))
//   h.ende(lokalerName)                                         – auch direkt nach selbstschließenden Elementen
//   h.text(von, bis, cdata)                                     – Rohtext xml.slice(von, bis), ohne CDATA noch mit Entities
// Start-Tags über maxTag Zeichen (von < bis >) gelten als beschädigt: Excel schreibt nur kurze Tags.
function scanXml(xml, h, maxTag = GRENZEN.tagLaenge) {
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break; // Text nach dem Wurzelelement ist bedeutungslos
    if (lt > i) h.text(i, lt, false);
    const c1 = xml.charCodeAt(lt + 1);
    if (c1 === 33) { // <!
      if (xml.startsWith('<!--', lt)) {
        const e = xml.indexOf('-->', lt + 4);
        if (e === -1) throw kaputtXlsx('XML-Kommentar nicht geschlossen');
        i = e + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const e = xml.indexOf(']]>', lt + 9);
        if (e === -1) throw kaputtXlsx('CDATA-Abschnitt nicht geschlossen');
        h.text(lt + 9, e, true);
        i = e + 3;
        continue;
      }
      throw fehler('Die Excel-Datei enthält eine DOCTYPE-Angabe. So etwas schreibt Excel nicht; '
        + 'die Datei wird aus Sicherheitsgründen nicht gelesen.');
    }
    if (c1 === 63) { // <? ... ?>
      const e = xml.indexOf('?>', lt + 2);
      if (e === -1) throw kaputtXlsx('XML-Anweisung nicht geschlossen');
      i = e + 2;
      continue;
    }
    if (c1 === 47) { // </name>
      const e = xml.indexOf('>', lt + 2);
      if (e === -1) throw kaputtXlsx('XML-Element nicht geschlossen');
      h.ende(lokalName(xml.slice(lt + 2, e).trim()));
      i = e + 1;
      continue;
    }
    // Start-Tag: Ende suchen, '>' in Attributwerten überspringen; höchstens maxTag Zeichen einschließlich < und >
    const grenze = Math.min(n, lt + maxTag);
    let j = lt + 1;
    let quote = 0;
    for (; j < grenze; j++) {
      const c = xml.charCodeAt(j);
      if (quote) { if (c === quote) quote = 0; } else if (c === 34 || c === 39) quote = c; else if (c === 62) break;
    }
    if (j >= grenze) {
      if (grenze < n) throw kaputtXlsx(`ein XML-Element ist länger als ${tausender(maxTag)} Zeichen`);
      throw kaputtXlsx('XML-Element nicht geschlossen');
    }
    const selbst = xml.charCodeAt(j - 1) === 47;
    const tagEnde = selbst ? j - 1 : j;
    let k = lt + 1;
    while (k < tagEnde && !istLeerraum(xml.charCodeAt(k))) k++;
    const name = lokalName(xml.slice(lt + 1, k));
    h.start(name, selbst, k, tagEnde);
    if (selbst) h.ende(name);
    i = j + 1;
  }
}

// ---------------------------------------------------------------------------------------------
// XLSX-Bestandteile

// xl/workbook.xml -> [{ name, rid }] in Blattreihenfolge
function leseWorkbook(xml, g = GRENZEN) {
  const blaetter = [];
  let inSheets = false;
  scanXml(xml, {
    start(name, selbst, von, bis) {
      if (name === 'sheets') inSheets = !selbst;
      else if (inSheets && name === 'sheet') {
        const a = attribute(xml.slice(von, bis));
        blaetter.push({ name: a.name !== undefined ? eigeneKopie(a.name) : '', rid: relId(a) });
      }
    },
    ende(name) { if (name === 'sheets') inSheets = false; },
    text() {},
  }, g.tagLaenge);
  return blaetter;
}

// r:id – das Präfix des Beziehungs-Namensraums kann anders heißen
function relId(a) {
  if (a['r:id'] !== undefined) return a['r:id'];
  for (const k of Object.keys(a)) if (/:id$/.test(k)) return a[k];
  return undefined;
}

// xl/_rels/workbook.xml.rels -> Map Id -> { ziel, typ, extern }
function leseRels(xml, g = GRENZEN) {
  const rels = new Map();
  scanXml(xml, {
    start(name, selbst, von, bis) {
      if (name !== 'Relationship') return;
      const a = attribute(xml.slice(von, bis));
      if (a.Id !== undefined && !rels.has(a.Id)) {
        rels.set(a.Id, { ziel: a.Target || '', typ: a.Type || '', extern: a.TargetMode === 'External' });
      }
    },
    ende() {},
    text() {},
  }, g.tagLaenge);
  return rels;
}

// Ziel einer Beziehung relativ zu xl/ (oder absolut ab Paketwurzel) in einen ZIP-Namen umwandeln
function zielPfad(ziel, basis = 'xl/') {
  const t = String(ziel).replace(/\\/g, '/');
  const teile = t.startsWith('/') ? [] : basis.split('/').filter(Boolean);
  for (const s of t.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') teile.pop(); else teile.push(s);
  }
  return teile.join('/');
}

// xl/sharedStrings.xml -> Liste der Texte; Rich Text: alle <t> zusammen, Lautschrift <rPh> ignorieren.
// Die Texte sind eigenständige Kopien; Zellen verweisen dann alle auf dieselbe Kopie.
function leseSharedStrings(xml, g = GRENZEN) {
  const liste = [];
  let inSi = false;
  let rph = 0;
  let inT = false;
  let teile = [];
  scanXml(xml, {
    start(name, selbst) {
      if (name === 'si') { inSi = true; rph = 0; inT = false; teile = []; return; }
      if (!inSi) return;
      if (name === 'rPh') rph++;
      else if (name === 't' && rph === 0 && !selbst) inT = true;
    },
    ende(name) {
      if (name === 'si') {
        if (inSi) liste.push(eigeneKopie(entferneXEscapes(teile.join(''))));
        inSi = false;
        inT = false;
      } else if (name === 'rPh') { if (rph > 0) rph--; } else if (name === 't') inT = false;
    },
    text(von, bis, cdata) {
      if (inT) teile.push(cdata ? xml.slice(von, bis) : dekodiereEntities(xml.slice(von, bis)));
    },
  }, g.tagLaenge);
  return liste;
}

const REF_RE = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;
// "B3" -> { zeile: 2, spalte: 1 } (0-basiert)
function zellBezug(ref) {
  const m = REF_RE.exec(ref);
  if (!m) throw kaputtXlsx(`ungültiger Zellbezug „${kurz(ref, 20)}“`);
  let spalte = 0;
  for (const ch of m[1].toUpperCase()) spalte = spalte * 26 + (ch.charCodeAt(0) - 64);
  const zeile = Number(m[2]);
  if (spalte > MAX_SPALTE || zeile < 1 || zeile > MAX_ZEILE) throw kaputtXlsx(`Zellbezug „${ref}“ liegt außerhalb des Excel-Bereichs`);
  return { zeile: zeile - 1, spalte: spalte - 1 };
}

function zeilenIndex(r) {
  const z = /^\d{1,7}$/.test(r) ? Number(r) : 0;
  if (z < 1 || z > MAX_ZEILE) throw kaputtXlsx(`ungültige Zeilennummer „${kurz(r, 20)}“`);
  return z - 1;
}

// Zahl wie gespeichert; nur Gleitkomma-Artefakte (> 10 Nachkommastellen oder Exponent) bereinigen
function zahlText(s) {
  const nachkomma = /\.(\d+)/.exec(s);
  if (!/[eE]/.test(s) && !(nachkomma && nachkomma[1].length > 10)) return s;
  if (s.trim() === '') return s;
  const x = Number(s);
  if (!Number.isFinite(x)) return s;
  return Number(x.toPrecision(15)).toString();
}

function zellWert(typ, v, is, texte, ref) {
  switch (typ) {
    case 's': {
      if (v === null || v.trim() === '') return '';
      const idx = /^\s*\d+\s*$/.test(v) ? Number(v) : -1;
      if (idx < 0 || idx >= texte.length) throw kaputtXlsx(`Zelle ${ref} verweist auf einen fehlenden Text`);
      return texte[idx];
    }
    case 'inlineStr': return entferneXEscapes(is !== null ? is : (v !== null ? v : ''));
    case 'str': return v === null ? '' : entferneXEscapes(v);
    case 'b': return v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : (v === null ? '' : v);
    case 'e': return '';
    case 'n': return v !== null ? zahlText(v) : (is !== null ? entferneXEscapes(is) : '');
    default: return v !== null ? v : (is !== null ? entferneXEscapes(is) : ''); // z. B. t="d": unverändert
  }
}

// Ein Tabellenblatt -> Zeilen. zaehler.zellen zählt über alle Blätter (Grenze g.zellen).
// texte (sharedStrings) müssen schon eigenständige Kopien sein; alle übrigen Werte werden hier kopiert.
function leseBlatt(xml, texte, zaehler, g = GRENZEN) {
  const zeilen = new Map(); // Zeilenindex -> Zellen (nur Zeilen mit Inhalt)
  let maxZeile = -1;
  let inDaten = false;
  let zeile = -1; // aktuelle Zeile laut <row>
  let spalte = -1; // zuletzt gelesene Spalte (für <c> ohne r)
  let inZelle = false;
  let typ = 'n';
  let zZeile = 0;
  let zSpalte = 0;
  let v = null;
  let is = null;
  let inIs = false;
  let rph = 0;
  let sammeln = 0; // 1 = Text von <v>, 2 = Text von <t> in <is>

  const setze = (r, c, wert) => {
    if (wert === '') return;
    let z = zeilen.get(r);
    if (!z) { z = []; zeilen.set(r, z); }
    if (c >= z.length) {
      zaehler.zellen += c + 1 - z.length;
      if (zaehler.zellen > g.zellen) throw zuVieleZellen(g);
      while (z.length < c) z.push('');
      z.push(wert);
    } else z[c] = wert;
    if (r > maxZeile) maxZeile = r;
  };

  scanXml(xml, {
    start(name, selbst, von, bis) {
      if (!inDaten) { if (name === 'sheetData' && !selbst) inDaten = true; return; }
      if (name === 'row') {
        const a = attribute(xml.slice(von, bis));
        zeile = a.r !== undefined ? zeilenIndex(a.r) : zeile + 1;
        if (zeile >= MAX_ZEILE) throw kaputtXlsx('zu viele Zeilen');
        spalte = -1;
      } else if (name === 'c') {
        const a = attribute(xml.slice(von, bis));
        if (a.r !== undefined) {
          const ref = zellBezug(a.r);
          zZeile = ref.zeile;
          zSpalte = ref.spalte;
        } else {
          zZeile = zeile < 0 ? 0 : zeile;
          zSpalte = spalte + 1;
          if (zSpalte >= MAX_SPALTE) throw kaputtXlsx('zu viele Spalten');
        }
        spalte = zSpalte;
        typ = a.t !== undefined ? a.t : 'n';
        v = null;
        is = null;
        inIs = false;
        rph = 0;
        sammeln = 0;
        inZelle = !selbst;
        return;
      }
      if (!inZelle) return; // sonstige Elemente außerhalb einer Zelle sind uninteressant
      if (name === 'v' && !inIs) {
        v = '';
        sammeln = selbst ? 0 : 1;
      } else if (name === 'is') {
        is = '';
        inIs = !selbst;
      } else if (inIs && name === 'rPh') rph++;
      else if (inIs && name === 't' && rph === 0 && !selbst) sammeln = 2;
      // <f> (Formel) und alles andere: Text wird nicht gesammelt
    },
    ende(name) {
      if (!inDaten) return;
      if (name === 'sheetData') { inDaten = false; return; }
      if (name === 'c') {
        if (inZelle) {
          const wert = zellWert(typ, v, is, texte, `${spaltenName(zSpalte)}${zZeile + 1}`);
          setze(zZeile, zSpalte, typ === 's' ? wert : eigeneKopie(wert)); // geteilte Texte nicht je Zelle kopieren
        }
        inZelle = false;
        sammeln = 0;
        return;
      }
      if (!inZelle) return;
      if (name === 'v' || name === 't') sammeln = 0;
      else if (name === 'is') inIs = false;
      else if (name === 'rPh' && rph > 0) rph--;
    },
    text(von, bis, cdata) {
      if (!sammeln) return;
      const t = cdata ? xml.slice(von, bis) : dekodiereEntities(xml.slice(von, bis));
      if (sammeln === 1) v += t; else is += t;
    },
  }, g.tagLaenge);

  // Lückenzeilen zählen je 1 Zelle; erst prüfen, dann anlegen
  const anzahl = maxZeile + 1;
  zaehler.zellen += anzahl - zeilen.size;
  if (zaehler.zellen > g.zellen) throw zuVieleZellen(g);
  const ergebnis = new Array(anzahl);
  for (let r = 0; r < anzahl; r++) ergebnis[r] = zeilen.get(r) || [];
  return ergebnis;
}

function leseXlsx(buf, g) {
  const zip = oeffneZip(buf);
  const lies = (pfad) => {
    let eintrag = zip.eintraege.get(pfad);
    if (!eintrag) { // manche Programme schreiben andere Groß-/Kleinschreibung als in den Verknüpfungen
      const klein = pfad.toLowerCase();
      for (const [name, e] of zip.eintraege) if (name.toLowerCase() === klein) { eintrag = e; break; }
    }
    return eintrag ? xmlText(entpacke(zip, eintrag, g)) : null;
  };

  if (!zip.eintraege.has('xl/workbook.xml')) {
    if (zip.eintraege.has('xl/workbook.bin')) {
      throw fehler('Die Datei ist eine Excel-Binärarbeitsmappe (.xlsb). Bitte in Excel als .xlsx oder CSV speichern.');
    }
    throw fehler('Die ZIP-Datei ist keine Excel-Arbeitsmappe (.xlsx): xl/workbook.xml fehlt. '
      + 'Bitte eine .xlsx- oder CSV-Datei hochladen.');
  }
  const liste = leseWorkbook(lies('xl/workbook.xml'), g);
  if (liste.length === 0) throw kaputtXlsx('keine Tabellenblätter gefunden');
  if (liste.length > g.blaetter) {
    throw fehler(`Die Excel-Datei hat ${liste.length} Tabellenblätter; gelesen werden höchstens ${g.blaetter}. `
      + 'Bitte nur die benötigten Blätter hochladen.');
  }
  const relsXml = lies('xl/_rels/workbook.xml.rels');
  if (relsXml === null) throw kaputtXlsx('Verknüpfungen xl/_rels/workbook.xml.rels fehlen');
  const rels = leseRels(relsXml, g);

  let ssPfad = 'xl/sharedStrings.xml';
  for (const r of rels.values()) {
    if (!r.extern && /\/sharedStrings$/.test(r.typ)) { ssPfad = zielPfad(r.ziel); break; }
  }
  const ssXml = lies(ssPfad);
  const texte = ssXml === null ? [] : leseSharedStrings(ssXml, g);

  const zaehler = { zellen: 0 };
  const blaetter = [];
  for (const b of liste) {
    const rel = b.rid !== undefined ? rels.get(b.rid) : undefined;
    if (!rel) throw kaputtXlsx(`für das Tabellenblatt „${kurz(b.name)}“ fehlt die Verknüpfung${b.rid ? ` ${kurz(b.rid, 20)}` : ''}`);
    if (rel.extern) throw fehler(`Das Tabellenblatt „${kurz(b.name)}“ verweist auf eine externe Datei; das wird nicht gelesen.`);
    const pfad = zielPfad(rel.ziel);
    const xml = lies(pfad);
    if (xml === null) throw kaputtXlsx(`Tabellenblatt „${kurz(b.name)}“ fehlt in der Datei (${kurz(pfad)})`);
    blaetter.push({ name: b.name, zeilen: leseBlatt(xml, texte, zaehler, g) });
  }
  return blaetter;
}

module.exports = {
  leseTabelle,
  _test: {
    lese, GRENZEN, TabellenFehler, dekodiere, dekodiereText, erkenneTrenner, parseCsv, oeffneZip, entpacke, scanXml, attribute,
    dekodiereEntities, entferneXEscapes, zielPfad, leseWorkbook, leseRels, leseSharedStrings, leseBlatt,
    zellBezug, zahlText, spaltenName, pruefeUtf8, istPlausibel, eigeneKopie, tausender,
  },
};
