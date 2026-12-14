// Tests des Tabellenlesers für Lieferantendateien (CSV/XLSX, ohne WinMAX-Zugriff). Aufruf: node test/tabellen.test.js
// Echte Beispieldateien werden nur geprüft, wenn sie vorhanden sind (auf dem Server fehlen sie).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { leseTabelle, _test: t } = require('../src/tabellen');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.stack || e.message}`); process.exitCode = 1; }
}
const csv = (text, name) => leseTabelle(Buffer.from(text, 'utf8'), name).blaetter[0].zeilen;
const nurStrings = (blaetter) => blaetter.every((b) => b.zeilen.every((z) => Array.isArray(z) && z.every((c) => typeof c === 'string')));

// ---------------------------------------------------------------------------------------------
// CSV

check('CSV: BOM, CRLF, Semikolon', () => {
  const r = leseTabelle(Buffer.from('\uFEFFArtikelnr.;EAN\r\n01053-10;4055195010583\r\n', 'utf8'), 'x.csv');
  assert.deepStrictEqual(r, { typ: 'csv', blaetter: [{ name: 'CSV', zeilen: [['Artikelnr.', 'EAN'], ['01053-10', '4055195010583']] }] });
});
check('CSV: Anführungszeichen, "" und Trenner im Feld', () => {
  assert.deepStrictEqual(csv('a;"b;c";"d""e";""\n'), [['a', 'b;c', 'd"e', '']]);
});
check('CSV: Zeilenumbruch im Feld bleibt erhalten', () => {
  assert.deepStrictEqual(csv('x;"Zeile1\r\nZeile2"\r\ny;"a\nb"'), [['x', 'Zeile1\r\nZeile2'], ['y', 'a\nb']]);
});
check('CSV: Komma erkannt', () => assert.deepStrictEqual(csv('a,b,c\n1,2,3'), [['a', 'b', 'c'], ['1', '2', '3']]));
check('CSV: Semikolon trotz Dezimalkomma', () => {
  assert.deepStrictEqual(csv('Nr;Preis;Text\n1;"1,5";a,b\n'), [['Nr', 'Preis', 'Text'], ['1', '1,5', 'a,b']]);
});
check('CSV: Trenner in Anführungszeichen zählt nicht', () => {
  assert.strictEqual(t.erkenneTrenner('"a;b;c;d",e,f\n'), ',');
  assert.deepStrictEqual(csv('"a;b;c;d",e,f\n'), [['a;b;c;d', 'e', 'f']]);
});
check('CSV: Tab und Pipe', () => {
  assert.deepStrictEqual(csv('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
  assert.deepStrictEqual(csv('a|b|c\n'), [['a', 'b', 'c']]);
});
check('CSV: ohne Trenner Standard Semikolon', () => {
  assert.strictEqual(t.erkenneTrenner('abc\ndef'), ';');
  assert.strictEqual(t.erkenneTrenner(''), ';');
  assert.deepStrictEqual(csv('abc\ndef'), [['abc'], ['def']]);
});
check('CSV: Trennererkennung überspringt Leerzeilen am Anfang', () => {
  assert.deepStrictEqual(csv('\n\r\na,b\n1,2\n'), [[], [], ['a', 'b'], ['1', '2']]);
});
check('CSV: Windows-1252', () => {
  const buf = Buffer.from([0x4d, 0xf6, 0x62, 0x65, 0x6c, 0x3b, 0x80, 0x3b, 0x92, 0x3b, 0xdf, 0x0a]);
  const r = leseTabelle(buf);
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['Möbel', '€', '’', 'ß']]);
  assert.deepStrictEqual(r.hinweise, ['Datei als Windows-1252 gelesen (kein gültiges UTF-8).']);
});
check('CSV: UTF-8 ohne BOM mit Umlauten', () => {
  const r = leseTabelle(Buffer.from('Möbel;Größe\n', 'utf8'));
  assert.deepStrictEqual(r, { typ: 'csv', blaetter: [{ name: 'CSV', zeilen: [['Möbel', 'Größe']] }] }); // ohne hinweise
});
check('CSV: UTF-16 mit BOM (Excel Unicode-Text)', () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a\tö\r\n1\t2', 'utf16le')]);
  assert.deepStrictEqual(leseTabelle(le), { typ: 'csv', blaetter: [{ name: 'CSV', zeilen: [['a', 'ö'], ['1', '2']] }] });
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('x;ü', 'utf16le').swap16()]);
  assert.deepStrictEqual(leseTabelle(be).blaetter[0].zeilen, [['x', 'ü']]);
});
check('CSV: UTF-8-BOM mit einem ungültigen Byte bleibt UTF-8, Ersatzzeichen wird gemeldet', () => {
  const buf = Buffer.concat([Buffer.from('﻿Möbel;Größe\nTisch;', 'utf8'), Buffer.from([0xfc]), Buffer.from('x\nStuhl;Öl\n', 'utf8')]);
  const r = leseTabelle(buf);
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['Möbel', 'Größe'], ['Tisch', '\uFFFDx'], ['Stuhl', 'Öl']]);
  assert.deepStrictEqual(r.hinweise, ['1 ungültiges Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeile 2.']);
  // auch ganz ohne gültige Mehrbytefolge: mit BOM immer UTF-8 (Windows-1252-Text mit BOM -> Ersatzzeichen)
  const w = leseTabelle(Buffer.from([0xef, 0xbb, 0xbf, 0x4d, 0xf6, 0x62, 0x65, 0x6c]));
  assert.deepStrictEqual(w.blaetter[0].zeilen, [['M\uFFFDbel']]);
  assert.deepStrictEqual(w.hinweise, ['1 ungültiges Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeile 1.']);
});
check('CSV: gemischte Kodierung ohne BOM wird UTF-8, Zeilen der Ersatzzeichen gemeldet', () => {
  const teile = [Buffer.from('Nr;Text\n', 'utf8')];
  for (let z = 2; z <= 50; z++) {
    const kaputt = z === 12 ? [0xfc, 0x80] : z === 40 ? [0xff] : [];
    teile.push(Buffer.from(`${z};Größe`, 'utf8'), Buffer.from(kaputt), Buffer.from('\r\n'));
  }
  const r = leseTabelle(Buffer.concat(teile));
  const zeilen = r.blaetter[0].zeilen;
  assert.strictEqual(zeilen.length, 50);
  assert.deepStrictEqual(zeilen[1], ['2', 'Größe']);
  assert.deepStrictEqual(zeilen[11], ['12', 'Größe\uFFFD\uFFFD']);
  assert.deepStrictEqual(zeilen[39], ['40', 'Größe\uFFFD']);
  assert.deepStrictEqual(r.hinweise, ['3 ungültige Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeilen 12, 40.']);
});
check('CSV: ohne gültige UTF-8-Folge Windows-1252, auch bei abgeschnittenem Byte am Ende', () => {
  const r = leseTabelle(Buffer.concat([Buffer.from('a;b\nc;d'), Buffer.from([0xc3])]));
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['a', 'b'], ['c', 'dÃ']]);
  assert.deepStrictEqual(r.hinweise, ['Datei als Windows-1252 gelesen (kein gültiges UTF-8).']);
});
check('CSV: Windows-1252 mit zufällig gültiger UTF-8-Folge bleibt Windows-1252', () => {
  // "Maße“" = DF 93 ist gültiges UTF-8 (U+07D3); die Umlaute davor/danach sind es nicht
  const buf = Buffer.from([0x4d, 0x61, 0xdf, 0x93, 0x3b, 0x4d, 0xf6, 0x62, 0x65, 0x6c, 0x3b, 0x47, 0x72, 0xf6, 0xdf, 0x65, 0x0a]);
  const r = leseTabelle(buf);
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['Maß“', 'Möbel', 'Größe']]);
  assert.deepStrictEqual(r.hinweise, ['Datei als Windows-1252 gelesen (kein gültiges UTF-8).']);
});
// Text -> Windows-1252-Bytes (Umkehrung des TextDecoders; nur Zeichen, die es in 1252 gibt)
const W1252 = new Map(Array.from({ length: 128 }, (_, k) => [new TextDecoder('windows-1252').decode(Buffer.from([0x80 + k])), 0x80 + k]));
const cp1252 = (text) => Buffer.from([...text].map((c) => (c.charCodeAt(0) < 0x80 ? c.charCodeAt(0) : W1252.get(c))));
check('CSV: Windows-1252 mit „ß“ bei Gleichstand ungültig/gültig bleibt Windows-1252', () => {
  // „ (84) ist ungültig, ß“ (DF 93) gültiges, aber unplausibles UTF-8 (U+07D3) -> zählt nicht für UTF-8
  const buf = cp1252('Nr;Bezeichnung\r\n1;Sofa „Groß“\r\n2;Bett „Weiß“\r\n');
  assert.deepStrictEqual([t.pruefeUtf8(buf).fehler, t.pruefeUtf8(buf).mehrbyte, t.pruefeUtf8(buf).plausibel], [2, 2, 0]);
  const r = leseTabelle(buf);
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['Nr', 'Bezeichnung'], ['1', 'Sofa „Groß“'], ['2', 'Bett „Weiß“']]);
  assert.deepStrictEqual(r.hinweise, ['Datei als Windows-1252 gelesen (kein gültiges UTF-8).']);
  const einzeln = leseTabelle(cp1252('1;Hocker „Fuß“'));
  assert.deepStrictEqual(einzeln.blaetter[0].zeilen, [['1', 'Hocker „Fuß“']]);
  assert.deepStrictEqual(einzeln.hinweise, ['Datei als Windows-1252 gelesen (kein gültiges UTF-8).']);
  // mit BOM bleibt es UTF-8 (Ersatzzeichen), wie bisher
  const mitBom = leseTabelle(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), cp1252('1;Hocker „Fuß“')]));
  assert.deepStrictEqual(mitBom.blaetter[0].zeilen, [['1', 'Hocker \uFFFDFu\u07D3']]);
});
check('CSV: gemischte Kodierung als Windows-1252 gelesen bekommt eigenen Hinweis', () => {
  const zeilen = [Buffer.from('Nr;Farbe\r\n')];
  for (let z = 1; z <= 3; z++) zeilen.push(Buffer.from(`${z};Grün\r\n`, 'utf8'));
  for (let z = 4; z <= 8; z++) zeilen.push(cp1252(`${z};Weiß\r\n`));
  const r = leseTabelle(Buffer.concat(zeilen));
  assert.deepStrictEqual(r.blaetter[0].zeilen[1], ['1', 'GrÃ¼n']);
  assert.deepStrictEqual(r.blaetter[0].zeilen[8], ['8', 'Weiß']);
  assert.deepStrictEqual(r.hinweise, ['Gemischte Kodierung: 3 Zeichen sahen nach UTF-8 aus und wurden als Windows-1252 gelesen '
    + '(z. B. „Ã¼“ statt „ü“) – Datei bitte als „CSV UTF-8“ speichern und neu hochladen.']);
  // Gleichstand mit plausiblem Zeichen: Windows-1252, Einzahl im Hinweis
  const eins = leseTabelle(Buffer.concat([Buffer.from('Nr;Farbe\n1;Grün\n', 'utf8'), cp1252('2;Weiß\n')]));
  assert.deepStrictEqual(eins.blaetter[0].zeilen, [['Nr', 'Farbe'], ['1', 'GrÃ¼n'], ['2', 'Weiß']]);
  assert.deepStrictEqual(eins.hinweise, ['Gemischte Kodierung: 1 Zeichen sah nach UTF-8 aus und wurde als Windows-1252 gelesen '
    + '(z. B. „Ã¼“ statt „ü“) – Datei bitte als „CSV UTF-8“ speichern und neu hochladen.']);
  // ein plausibles Zeichen mehr als ungültige Bytes: UTF-8 mit Ersatzzeichen
  const mehr = leseTabelle(Buffer.concat([Buffer.from('Nr;Farbe\n1;Grün\n2;Öl\n', 'utf8'), cp1252('3;Weiß\n')]));
  assert.deepStrictEqual(mehr.blaetter[0].zeilen, [['Nr', 'Farbe'], ['1', 'Grün'], ['2', 'Öl'], ['3', 'Wei\uFFFD']]);
  assert.deepStrictEqual(mehr.hinweise, ['1 ungültiges Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeile 4.']);
});
check('CSV: Zeilen im Ersatzzeichen-Hinweis sind Datensätze (sep=-Zeile, Umbruch im Feld)', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const mitSep = leseTabelle(Buffer.concat([bom, Buffer.from('sep=;\r\nNr;Text\r\n1;ok\r\n2;Gr'), Buffer.from([0xf6]), Buffer.from('sse\r\n3;ok')]));
  assert.deepStrictEqual(mitSep.blaetter[0].zeilen[2], ['2', 'Gr\uFFFDsse']);
  assert.deepStrictEqual(mitSep.hinweise, ['1 ungültiges Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeile 3.']);
  const umbruch = leseTabelle(Buffer.concat([bom, Buffer.from('Nr;Text\r\n1;"A\r\nB\r\nC"\r\n2;Gr'), Buffer.from([0xf6]),
    Buffer.from('sse;"x'), Buffer.from([0xff]), Buffer.from('\r\ny"\r\n3;'), Buffer.from([0xfc]), Buffer.from('\r\n')]));
  assert.deepStrictEqual(umbruch.blaetter[0].zeilen.slice(2), [['2', 'Gr\uFFFDsse', 'x\uFFFD\r\ny'], ['3', '\uFFFD']]);
  assert.deepStrictEqual(umbruch.hinweise, ['3 ungültige Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeilen 3, 4.']);
  // Ersatzzeichen nur in der sep=-Zeile (dort Trenner): keine Zeilenangabe
  const nurSep = leseTabelle(Buffer.concat([bom, Buffer.from('sep='), Buffer.from([0xff]), Buffer.from('\na;b\n')]));
  assert.deepStrictEqual(nurSep.blaetter[0].zeilen, [['a;b']]);
  assert.deepStrictEqual(nurSep.hinweise, ['1 ungültiges Zeichen (UTF-8) durch „\uFFFD“ ersetzt.']);
});
check('CSV: viele Zeilen mit Ersatzzeichen werden gekürzt gemeldet', () => {
  const teile = [Buffer.from([0xef, 0xbb, 0xbf])];
  for (let z = 1; z <= 15; z++) teile.push(Buffer.from(`${z};x`), Buffer.from([0xff]), Buffer.from('\n'));
  assert.deepStrictEqual(leseTabelle(Buffer.concat(teile)).hinweise,
    ['15 ungültige Zeichen (UTF-8) durch „\uFFFD“ ersetzt in Zeilen 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 und 5 weiteren.']);
});
check('UTF-8-Prüfung: Zeilenenden LF, CRLF, CR und abgeschnittene Folge am Ende', () => {
  assert.deepStrictEqual(t.pruefeUtf8(Buffer.from([0x61, 0x0d, 0xff, 0x0d, 0x0a, 0xff, 0x0a, 0xc3, 0xa4, 0xc3])),
    { fehler: 3, mehrbyte: 1, plausibel: 1, zeilen: [2, 3, 4], zeilenAnzahl: 3 });
  assert.deepStrictEqual(t.pruefeUtf8(Buffer.alloc(0)), { fehler: 0, mehrbyte: 0, plausibel: 0, zeilen: [], zeilenAnzahl: 0 });
});
// unabhängige Nachbildung der Plausibilitätsregel für die Prüfungen unten
const plausibelErwartet = (cp) => (cp >= 0xa0 && cp <= 0x17f) || (cp >= 0x300 && cp <= 0x36f)
  || (cp >= 0x2000 && cp <= 0x206f) || cp === 0x20ac || cp === 0x2122;
check('UTF-8-Prüfung: nur plausible Zeichen zählen als Beleg für UTF-8 (Bereichsgrenzen)', () => {
  const ja = [0xa0, 0xe4, 0xff, 0x100, 0x152, 0x17f, 0x300, 0x36f, 0x2000, 0x201e, 0x206f, 0x20ac, 0x2122];
  const nein = [0x80, 0x9f, 0x180, 0x2ff, 0x370, 0x7d3, 0x5d3, 0x713, 0x1fff, 0x2070, 0x20ab, 0x20ad, 0x2121, 0x2123, 0x4e2d, 0xfffd, 0x1f600];
  for (const cp of [...ja, ...nein]) {
    const p = t.pruefeUtf8(Buffer.from(String.fromCodePoint(cp), 'utf8'));
    assert.deepStrictEqual([p.fehler, p.mehrbyte, p.plausibel], [0, 1, ja.includes(cp) ? 1 : 0], cp.toString(16));
    assert.strictEqual(t.istPlausibel(cp), ja.includes(cp), cp.toString(16));
  }
});
check('UTF-8-Prüfung zählt genau wie TextDecoder (Zufallsbytes)', () => {
  // ohne 0xBD: so kann U+FFFD nur als Ersatzzeichen entstehen (gültig kodiert wäre es EF BF BD)
  const bytes = [0x0a, 0x0d, 0x41, 0x3b, 0x80, 0x81, 0x82, 0x84, 0x8f, 0x90, 0x9c, 0x9f, 0xa0, 0xa2, 0xa4, 0xac, 0xb6, 0xbb,
    0xbf, 0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xcc, 0xcd, 0xdf, 0xe0, 0xe1, 0xe2, 0xec, 0xed, 0xee, 0xef, 0xf0, 0xf1,
    0xf3, 0xf4, 0xf5, 0xff];
  const dec = new TextDecoder('utf-8', { ignoreBOM: true });
  for (let k = 0; k < 5000; k++) {
    const b = Buffer.from(Array.from({ length: crypto.randomInt(30) }, () => bytes[crypto.randomInt(bytes.length)]));
    const zeichen = [...dec.decode(b)];
    const zeilen = [];
    dec.decode(b).split(/\r\n|\r|\n/).forEach((z, i) => { if (z.includes('\uFFFD')) zeilen.push(i + 1); });
    const p = t.pruefeUtf8(b, 1000);
    assert.deepStrictEqual(p, {
      fehler: zeichen.filter((c) => c === '\uFFFD').length,
      mehrbyte: zeichen.filter((c) => c !== '\uFFFD' && c.codePointAt(0) > 0x7f).length,
      plausibel: zeichen.filter((c) => c !== '\uFFFD' && plausibelErwartet(c.codePointAt(0))).length,
      zeilen,
      zeilenAnzahl: zeilen.length,
    }, b.toString('hex'));
    assert.strictEqual(p.fehler === 0, require('buffer').isUtf8(b), b.toString('hex'));
  }
});
check('CSV: leere Zeilen am Ende weg, mittendrin bleiben', () => {
  assert.deepStrictEqual(csv('a;b\n\nc;d\n\n;\n\r\n;;;\n'), [['a', 'b'], [], ['c', 'd']]);
});
check('CSV: kein Trimmen, leeres Feld am Zeilenende bleibt', () => {
  assert.deepStrictEqual(csv(' a ; b ;\n'), [[' a ', ' b ', '']]);
});
check('CSV: nur CR als Zeilenende', () => assert.deepStrictEqual(csv('a;b\rc;d'), [['a', 'b'], ['c', 'd']]));
check('CSV: nachsichtig bei Text nach Anführungszeichen und " im Feld', () => {
  assert.deepStrictEqual(csv('a;"b"c;d"e\n'), [['a', 'bc', 'd"e']]);
});
check('CSV: sep=-Zeile legt Trenner fest', () => assert.deepStrictEqual(csv('sep=,\na;b,c\n'), [['a;b', 'c']]));
check('CSV: nur BOM ergibt leere Tabelle', () => assert.deepStrictEqual(csv('\uFEFF'), []));
check('CSV: offenes Anführungszeichen ist Fehler', () => {
  assert.throws(() => csv('a;b\nc;"offen\nd;e\n'), /Anführungszeichen in Zeile 2/);
});
check('CSV: Zellgrenze', () => {
  assert.throws(() => t.lese(Buffer.from('a;b;c\n1;2;3\n'), '', { zellen: 5 }), /mehr als 5 Zellen/);
  assert.strictEqual(t.lese(Buffer.from('a;b;c\n1;2;3\n'), '', { zellen: 6 }).blaetter[0].zeilen.length, 2);
});
check('Fehler: leer, kein Buffer, .xls, PDF, Binär, HTML, falsche Endung', () => {
  assert.throws(() => leseTabelle(Buffer.alloc(0)), /leer/);
  assert.throws(() => leseTabelle('a;b'), /keine Dateidaten/);
  assert.throws(() => leseTabelle(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])), /\.xls/);
  assert.throws(() => leseTabelle(Buffer.from('%PDF-1.7\n...')), /PDF/);
  assert.throws(() => leseTabelle(Buffer.from([0x41, 0x00, 0x42])), /Binärdaten/);
  assert.throws(() => leseTabelle(Buffer.from('<!DOCTYPE html><html><table>')), /HTML/);
  assert.throws(() => leseTabelle(Buffer.from('a;b'), 'Preisliste.xlsx'), /Endung \.xlsx/);
  assert.throws(() => leseTabelle(Buffer.alloc(0)), t.TabellenFehler);
});
check('Uint8Array wird angenommen', () => {
  const u8 = new Uint8Array(Buffer.from('xx;a;b'));
  assert.deepStrictEqual(leseTabelle(u8.subarray(3)).blaetter[0].zeilen, [['a', 'b']]);
});

// ---------------------------------------------------------------------------------------------
// Hilfsfunktionen

check('Zahlen: Gleitkomma-Artefakte bereinigt, sonst wie gespeichert', () => {
  assert.strictEqual(t.zahlText('114.45000000000002'), '114.45');
  assert.strictEqual(t.zahlText('63.180000000000007'), '63.18');
  assert.strictEqual(t.zahlText('1.0E-2'), '0.01');
  assert.strictEqual(t.zahlText('1.5E+3'), '1500');
  assert.strictEqual(t.zahlText('134'), '134');
  assert.strictEqual(t.zahlText('1.1000000001'), '1.1000000001'); // genau 10 Nachkommastellen bleiben
  assert.strictEqual(t.zahlText('4055195010583'), '4055195010583');
  assert.strictEqual(t.zahlText('1.0'), '1.0');
});
check('Zellbezüge', () => {
  assert.deepStrictEqual(t.zellBezug('A1'), { zeile: 0, spalte: 0 });
  assert.deepStrictEqual(t.zellBezug('B3'), { zeile: 2, spalte: 1 });
  assert.deepStrictEqual(t.zellBezug('XFD1048576'), { zeile: 1048575, spalte: 16383 });
  assert.throws(() => t.zellBezug('XFE1'), /außerhalb/);
  assert.throws(() => t.zellBezug('A0'), /außerhalb/);
  assert.throws(() => t.zellBezug('1A'), /ungültiger Zellbezug/);
  assert.strictEqual(t.spaltenName(0), 'A');
  assert.strictEqual(t.spaltenName(27), 'AB');
  assert.strictEqual(t.spaltenName(16383), 'XFD');
});
check('Entities und _xHHHH_', () => {
  assert.strictEqual(t.dekodiereEntities('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#228;&#xF6;&#X1F600; &foo; &#xFFFFFFF;'),
    'a & b <c> "d" \'e\' äö\u{1F600} &foo; &#xFFFFFFF;');
  assert.strictEqual(t.entferneXEscapes('A_x000D_B_x005F_x000D_C'), 'A\rB_x000D_C');
});
check('Zielpfade der Verknüpfungen', () => {
  assert.strictEqual(t.zielPfad('worksheets/sheet1.xml'), 'xl/worksheets/sheet1.xml');
  assert.strictEqual(t.zielPfad('/xl/worksheets/sheet1.xml'), 'xl/worksheets/sheet1.xml');
  assert.strictEqual(t.zielPfad('./worksheets/../worksheets/s.xml'), 'xl/worksheets/s.xml');
  assert.strictEqual(t.zielPfad('worksheets\\sheet2.xml'), 'xl/worksheets/sheet2.xml');
  assert.strictEqual(t.zielPfad('../../docProps/app.xml'), 'docProps/app.xml');
});
check('XML-Scanner: > im Attribut, Kommentar, CDATA, Präfix', () => {
  const xml = '<?xml version="1.0"?><!-- <c> --><x:a b="1>2" c=\'x\'><x:t>t&amp;<![CDATA[<roh>&amp;]]></x:t><e/></x:a>';
  const ereignisse = [];
  t.scanXml(xml, {
    start: (n, s, von, bis) => ereignisse.push(['start', n, s, { ...t.attribute(xml.slice(von, bis)) }]),
    ende: (n) => ereignisse.push(['ende', n]),
    text: (von, bis, cdata) => ereignisse.push(['text', xml.slice(von, bis), cdata]),
  });
  assert.deepStrictEqual(ereignisse, [
    ['start', 'a', false, { b: '1>2', c: 'x' }], ['start', 't', false, {}], ['text', 't&amp;', false],
    ['text', '<roh>&amp;', true], ['ende', 't'], ['start', 'e', true, {}], ['ende', 'e'], ['ende', 'a'],
  ]);
  assert.throws(() => t.scanXml('<!DOCTYPE x [<!ENTITY a "b">]><x/>', { start() {}, ende() {}, text() {} }), /DOCTYPE/);
  assert.throws(() => t.scanXml('<a b="x', { start() {}, ende() {}, text() {} }), /beschädigt/);
});
check('Attribute: lineare Laufzeit bei 200.000 Zeichen', () => {
  const lang = 'a'.repeat(200000);
  const faelle = [` ${lang}`, ` x=${lang}`, ` x="${lang}`, ` ${'a="1" '.repeat(30000)}`, ` ${"a='".repeat(60000)}`,
    ` ${'= '.repeat(100000)}`, ` ${'"'.repeat(200000)}`, ` ${'a b '.repeat(50000)}`];
  for (const s of faelle) {
    const start = Date.now();
    t.attribute(s);
    assert.ok(Date.now() - start < 500, `${s.slice(0, 12)}…: ${Date.now() - start} ms`);
  }
  assert.deepStrictEqual({ ...t.attribute(` ${lang} r="A1"`) }, { r: 'A1' });
});
check('Attribute: gleiche Ergebnisse wie die frühere Regex (Zufallstexte)', () => {
  const ALT_RE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const alt = (s) => {
    const a = {};
    let m;
    ALT_RE.lastIndex = 0;
    while ((m = ALT_RE.exec(s)) !== null) a[m[1]] = t.dekodiereEntities(m[2] !== undefined ? m[2] : m[3]);
    return a;
  };
  assert.deepStrictEqual({ ...t.attribute(' r="A1"  t = \'s\'\n\tx y=z s="a&amp;b" w="2" offen="3') }, { r: 'A1', t: 's', s: 'a&b', w: '2' });
  const teile = ['a', 'b', '=', '"', "'", ' ', '\t', '\n', '&amp;', '/', '>', 'x="1"', " y='2'", '=""'];
  for (let k = 0; k < 5000; k++) {
    let s = '';
    for (let n = crypto.randomInt(20); n > 0; n--) s += teile[crypto.randomInt(teile.length)];
    assert.deepStrictEqual({ ...t.attribute(s) }, alt(s), JSON.stringify(s));
  }
});

// ---------------------------------------------------------------------------------------------
// Kleiner ZIP-Schreiber für Test-XLSX

// eintraege: [{ name, daten, deflate?, flags?, methode?, entpackt? (gelogene Größe), abschneiden?, crc? }]
function zipBauen(eintraege, eocdAendern) {
  const lokal = [];
  const zentral = [];
  let offset = 0;
  for (const e of eintraege) {
    const roh = Buffer.isBuffer(e.daten) ? e.daten : Buffer.from(e.daten, 'utf8');
    let daten = e.deflate ? zlib.deflateRawSync(roh) : roh;
    if (e.abschneiden) daten = daten.subarray(0, e.abschneiden);
    const methode = e.methode ?? (e.deflate ? 8 : 0);
    const crc = e.crc ?? zlib.crc32(roh);
    const flags = e.flags ?? 0x800; // UTF-8-Namen
    const entpackt = e.entpackt ?? roh.length;
    const name = Buffer.from(e.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(methode, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(daten.length, 18); lh.writeUInt32LE(entpackt, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(methode, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(daten.length, 20); ch.writeUInt32LE(entpackt, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    lokal.push(lh, name, daten);
    zentral.push(ch, name);
    offset += 30 + name.length + daten.length;
  }
  const cd = Buffer.concat(zentral);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(eintraege.length, 8); eocd.writeUInt16LE(eintraege.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  if (eocdAendern) eocdAendern(eocd);
  return Buffer.concat([...lokal, cd, eocd]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<workbook ${NS}><bookViews><workbookView/></bookViews>`
  + '<sheets><sheet name="Preise &amp; Daten" sheetId="1" r:id="rId1"/><sheet name="Zweites" sheetId="2" r:id="rId2"/></sheets>'
  + '<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">x</definedName></definedNames></workbook>';
const RELS = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + `<Relationship Id="rId3" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`
  + `<Relationship Id="rId2" Type="${REL}/worksheet" Target="/xl/worksheets/blatt2.xml"/>`
  + `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
const SHARED = `<?xml version="1.0" encoding="UTF-8"?><sst ${NS} count="6" uniqueCount="6">`
  + '<si><t>Artikelnr</t></si>'
  + '<si><r><rPr><b/></rPr><t>Möbel</t></r><r><t xml:space="preserve"> &amp; Co </t></r><rPh sb="0" eb="1"><t>フリガナ</t></rPh><phoneticPr fontId="1"/></si>'
  + '<si><t xml:space="preserve">  Leerzeichen  </t></si>'
  + '<si/>'
  + '<si><t>Zeile1_x000D_\r\nZeile2</t></si>'
  + '<si><t><![CDATA[a<b]]></t></si></sst>';
const BLATT1 = `<?xml version="1.0" encoding="UTF-8"?><worksheet ${NS}><dimension ref="A1:E8"/><sheetData>`
  + '<row r="1" spans="1:5"><c r="A1" t="s"><v>0</v></c><c r="C1" s="3" t="s"><v>1</v></c></row>'
  + '<row r="2"><c r="A2" t="inlineStr"><is><t>inline &lt;1&gt; &#228;&#xF6;</t></is></c><c t="b"><v>1</v></c><c t="b"><v>0</v></c>'
  + '<c r="E2" t="e"><v>#DIV/0!</v></c></row>'
  + '<row r="4"><c r="A4"><v>114.45000000000002</v></c><c r="B4"><v>1.0E-2</v></c><c r="C4" s="1"/><c r="D4"><v>134</v></c>'
  + '<c r="E4" t="n"><v>63.180000000000007</v></c></row>'
  + '<row r="5"><c r="A5" t="str"><f>CONCAT("a","b")</f><v>a&amp;b</v></c><c r="B5" t="s"><v>2</v></c><c r="C5" t="s"><v>3</v></c>'
  + '<c r="D5" t="s"><v>4</v></c></row>'
  + '<row><c t="s"><v>5</v></c><c><v>0.1</v></c><c><f>1+1</f></c><c><v>1.1000000001</v></c></row>'
  + '<row r="7" spans="1:5"/><row r="8"><c r="A8" s="2"/><c r="B8" t="s"><v>3</v></c></row>'
  + '</sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>';
const BLATT2 = '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>'
  + '<x:row r="2"><x:c r="B2"><x:v>42</x:v></x:c></x:row>'
  + '<x:row r="3"><x:c r="A3" t="inlineStr"><x:is><x:r><x:t>ri</x:t></x:r><x:r><x:t>ch</x:t></x:r></x:is></x:c></x:row>'
  + '</x:sheetData></x:worksheet>';
const ERWARTET1 = [
  ['Artikelnr', '', 'Möbel & Co '],
  ['inline <1> äö', 'TRUE', 'FALSE'],
  [],
  ['114.45', '0.01', '', '134', '63.18'],
  ['a&b', '  Leerzeichen  ', '', 'Zeile1\r\nZeile2'],
  ['a<b', '0.1', '', '1.1000000001'],
];
const ERWARTET2 = [[], ['', '42'], ['rich']];

function testXlsx(ersetzen = {}, mehr = []) {
  const teile = {
    '[Content_Types].xml': { daten: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    'xl/workbook.xml': { daten: WORKBOOK },
    'xl/_rels/workbook.xml.rels': { daten: RELS },
    'xl/sharedStrings.xml': { daten: SHARED },
    'xl/worksheets/sheet1.xml': { daten: BLATT1 },
    'xl/worksheets/blatt2.xml': { daten: BLATT2, deflate: true },
    ...ersetzen,
  };
  const liste = Object.entries(teile).filter(([, e]) => e).map(([name, e]) => ({ name, ...e }));
  return zipBauen([...liste, ...mehr]);
}

// ---------------------------------------------------------------------------------------------
// XLSX positiv

check('XLSX: zwei Blätter, Texte, Typen, Lücken, Entities', () => {
  const r = leseTabelle(testXlsx(), 'test.xlsx');
  assert.strictEqual(r.typ, 'xlsx');
  assert.deepStrictEqual(r.blaetter.map((b) => b.name), ['Preise & Daten', 'Zweites']);
  assert.deepStrictEqual(r.blaetter[0].zeilen, ERWARTET1);
  assert.deepStrictEqual(r.blaetter[1].zeilen, ERWARTET2);
  assert.ok(nurStrings(r.blaetter));
});
check('XLSX: alles gepackt, Endung egal', () => {
  const alle = Object.fromEntries([
    ['[Content_Types].xml', '<Types/>'], ['xl/workbook.xml', WORKBOOK], ['xl/_rels/workbook.xml.rels', RELS],
    ['xl/sharedStrings.xml', SHARED], ['xl/worksheets/sheet1.xml', BLATT1],
  ].map(([name, daten]) => [name, { daten, deflate: true }]));
  const r = leseTabelle(testXlsx(alle), 'liste.csv');
  assert.deepStrictEqual(r.blaetter[0].zeilen, ERWARTET1);
});
check('XLSX: ohne sharedStrings und mit Datum als Text', () => {
  const blatt = `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="d"><v>2026-11-09T00:00:00</v></c><c r="B1"><v>46335</v></c></row></sheetData></worksheet>`;
  const r = leseTabelle(testXlsx({ 'xl/sharedStrings.xml': null, 'xl/worksheets/sheet1.xml': { daten: blatt } }));
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['2026-11-09T00:00:00', '46335']]);
});
check('XLSX: nicht benötigte Einträge werden nicht entpackt', () => {
  const gross = { name: 'docProps/app.xml', daten: Buffer.alloc(200000, 0x41), deflate: true };
  const medien = { name: 'xl/media/image1.png', daten: Buffer.alloc(200000, 0x42), deflate: true };
  const r = t.lese(testXlsx({}, [gross, medien]), '', { proEintrag: 10000, gesamtEntpackt: 20000 });
  assert.deepStrictEqual(r.blaetter[0].zeilen, ERWARTET1);
});
check('XLSX: Groß-/Kleinschreibung im Blattpfad toleriert', () => {
  const r = leseTabelle(testXlsx({ 'xl/worksheets/sheet1.xml': null, 'xl/worksheets/Sheet1.xml': { daten: BLATT1 } }));
  assert.deepStrictEqual(r.blaetter[0].zeilen, ERWARTET1);
});

// ---------------------------------------------------------------------------------------------
// XLSX negativ

check('XLSX: Zufallsbytes mit PK-Kennung', () => {
  const buf = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(2000)]);
  assert.throws(() => leseTabelle(buf), t.TabellenFehler);
  assert.throws(() => leseTabelle(Buffer.from('PK\x03\x04', 'latin1')), /beschädigt/);
});
check('XLSX: abgeschnittene Datei', () => {
  const ganz = testXlsx();
  for (const laenge of [10, 100, Math.floor(ganz.length / 2), ganz.length - 30, ganz.length - 1]) {
    assert.throws(() => leseTabelle(ganz.subarray(0, laenge)), /beschädigt|unvollständig/, `Länge ${laenge}`);
  }
});
check('XLSX: abgeschnittene Deflate-Daten', () => {
  const buf = testXlsx({ 'xl/worksheets/blatt2.xml': { daten: BLATT2.repeat(3), deflate: true, abschneiden: 20 } });
  assert.throws(() => leseTabelle(buf), /lässt sich nicht entpacken|Größe/);
});
check('XLSX: Verzeichnis zeigt hinter das Dateiende', () => {
  assert.throws(() => leseTabelle(zipBauen([{ name: 'xl/workbook.xml', daten: WORKBOOK }], (e) => e.writeUInt32LE(999999, 16))), /beschädigt/);
});
check('XLSX: Prüfsumme falsch', () => {
  assert.throws(() => leseTabelle(testXlsx({ 'xl/workbook.xml': { daten: WORKBOOK, crc: 12345 } })), /Prüfsumme/);
});
check('XLSX: verschlüsselter Eintrag', () => {
  assert.throws(() => leseTabelle(testXlsx({ 'xl/workbook.xml': { daten: WORKBOOK, flags: 1 } })), /verschlüsselt/);
});
check('XLSX: ZIP64 und mehrteilig abgelehnt', () => {
  const eintrag = [{ name: 'xl/workbook.xml', daten: WORKBOOK }];
  assert.throws(() => leseTabelle(zipBauen(eintrag, (e) => { e.writeUInt16LE(0xffff, 8); e.writeUInt16LE(0xffff, 10); })), /ZIP64/);
  assert.throws(() => leseTabelle(zipBauen(eintrag, (e) => e.writeUInt16LE(1, 4))), /mehrteilig/);
});
check('XLSX: unbekanntes Komprimierungsverfahren', () => {
  assert.throws(() => leseTabelle(testXlsx({ 'xl/workbook.xml': { daten: WORKBOOK, methode: 12 } })), /Komprimierungsverfahren/);
});
check('XLSX: Eintrag zu groß (angegebene Größe)', () => {
  assert.throws(() => t.lese(testXlsx(), '', { proEintrag: 500 }), /größer als 500 Bytes/);
});
check('XLSX: ZIP-Bombe mit gelogener Größe', () => {
  const bombe = Buffer.alloc(2 * 1024 * 1024, 0x20); // 2 MB Leerzeichen, gepackt ca. 2 KB
  const buf = testXlsx({ 'xl/worksheets/blatt2.xml': { daten: bombe, deflate: true, entpackt: 100 } });
  assert.ok(buf.length < 20000);
  assert.throws(() => t.lese(buf, '', { proEintrag: 64 * 1024 }), /ZIP-Bomben/);
  // ohne kleine Grenze fällt die gelogene Größe als Beschädigung auf
  assert.throws(() => leseTabelle(buf), /Größe/);
});
check('XLSX: Gesamtgrenze entpackt', () => {
  assert.throws(() => t.lese(testXlsx(), '', { gesamtEntpackt: 2000 }), /entpackt größer als 2\.000 Bytes/);
});
check('XLSX: Zellgrenze über alle Blätter', () => {
  // Blatt 1: 3 + 3 + 5 + 4 + 4 Zellen + 1 Leerzeile = 20; Blatt 2: 2 + 1 Zellen + 1 Leerzeile = 4
  assert.throws(() => t.lese(testXlsx(), '', { zellen: 23 }), /mehr als 23 Zellen/);
  assert.strictEqual(t.lese(testXlsx(), '', { zellen: 24 }).blaetter.length, 2);
});
check('XLSX: Leerzeilen-Lücke zählt gegen die Zellgrenze', () => {
  const blatt = `<worksheet ${NS}><sheetData><row r="1048576"><c r="A1048576"><v>1</v></c></row></sheetData></worksheet>`;
  assert.throws(() => leseTabelle(testXlsx({ 'xl/worksheets/sheet1.xml': { daten: blatt } })), /mehr als 500\.000 Zellen/);
});
check('XLSX: Blattgrenze', () => {
  assert.throws(() => t.lese(testXlsx(), '', { blaetter: 1 }), /2 Tabellenblätter; gelesen werden höchstens 1/);
});
check('XLSX: unbekanntes Blattziel', () => {
  const ohneRel = RELS.replace(/<Relationship Id="rId2"[^>]*\/>/, '');
  assert.throws(() => leseTabelle(testXlsx({ 'xl/_rels/workbook.xml.rels': { daten: ohneRel } })), /Zweites.*Verknüpfung rId2/);
  const falschesZiel = RELS.replace('/xl/worksheets/blatt2.xml', 'worksheets/gibtsnicht.xml');
  assert.throws(() => leseTabelle(testXlsx({ 'xl/_rels/workbook.xml.rels': { daten: falschesZiel } })), /Zweites.*fehlt in der Datei/);
  const ausserhalb = RELS.replace('/xl/worksheets/blatt2.xml', '../docProps/app.xml');
  const buf = testXlsx({ 'xl/_rels/workbook.xml.rels': { daten: ausserhalb } }, [{ name: 'docProps/app.xml', daten: BLATT2 }]);
  assert.throws(() => leseTabelle(buf), /außerhalb des Excel-Bereichs/);
  const extern = RELS.replace('Target="/xl/worksheets/blatt2.xml"', 'Target="https://example.invalid/x.xml" TargetMode="External"');
  assert.throws(() => leseTabelle(testXlsx({ 'xl/_rels/workbook.xml.rels': { daten: extern } })), /externe Datei/);
});
check('XLSX: kein Excel (Word-Datei, .xlsb)', () => {
  assert.throws(() => leseTabelle(zipBauen([{ name: 'word/document.xml', daten: '<w/>' }])), /keine Excel-Arbeitsmappe/);
  assert.throws(() => leseTabelle(zipBauen([{ name: 'xl/workbook.bin', daten: 'x' }])), /\.xlsb/);
});
check('XLSX: fehlender geteilter Text, kaputter Zellbezug, DOCTYPE, doppelter Eintrag', () => {
  const blatt = (inhalt) => ({ 'xl/worksheets/sheet1.xml': { daten: `<worksheet ${NS}><sheetData>${inhalt}</sheetData></worksheet>` } });
  assert.throws(() => leseTabelle(testXlsx(blatt('<row r="1"><c r="B1" t="s"><v>99</v></c></row>'))), /Zelle B1 verweist auf einen fehlenden Text/);
  assert.throws(() => leseTabelle(testXlsx(blatt('<row r="1"><c r="XFE1"><v>1</v></c></row>'))), /außerhalb des Excel-Bereichs/);
  assert.throws(() => leseTabelle(testXlsx(blatt('<row r="0"><c><v>1</v></c></row>'))), /Zeilennummer/);
  const doctype = { 'xl/sharedStrings.xml': { daten: `<!DOCTYPE sst [<!ENTITY x "${'y'.repeat(10)}">]>${SHARED}` } };
  assert.throws(() => leseTabelle(testXlsx(doctype)), /DOCTYPE/);
  const doppelt = zipBauen([{ name: 'xl/workbook.xml', daten: WORKBOOK }, { name: 'xl/workbook.xml', daten: WORKBOOK }]);
  assert.throws(() => leseTabelle(doppelt), /doppelt/);
});
check('XLSX: alle Fehler sind TabellenFehler mit deutscher Meldung', () => {
  for (let k = 0; k < 200; k++) {
    // zufällig beschädigte Kopien der Test-Datei: nie ein roher Absturz
    const buf = Buffer.from(testXlsx());
    for (let n = 0; n < 5; n++) buf[crypto.randomInt(buf.length)] = crypto.randomInt(256);
    try { leseTabelle(buf); } catch (e) { assert.ok(e instanceof t.TabellenFehler, e.stack); }
  }
});

// ---------------------------------------------------------------------------------------------
// Lineare Laufzeit bei präparierten Dateien

check('XML-Scanner: Start-Tags über der Grenze tagLaenge gelten als beschädigt', () => {
  const h = { start() {}, ende() {}, text() {} };
  assert.strictEqual(t.GRENZEN.tagLaenge, 65536);
  t.scanXml('<a b="1"/>', h, 10); // genau 10 Zeichen von < bis >: erlaubt
  t.scanXml(`<a b="${'x'.repeat(65528)}">`, h); // genau 65.536 Zeichen mit Standardgrenze
  assert.throws(() => t.scanXml(`<a b="${'x'.repeat(65529)}">`, h), /beschädigt.*länger als 65\.536 Zeichen/);
  assert.throws(() => t.scanXml('<a b="1"/>', h, 9), /beschädigt oder unvollständig \(ein XML-Element ist länger als 9 Zeichen\)/);
  assert.throws(() => t.scanXml('<a b=">>>>>>"/>', h, 9), /länger als 9 Zeichen/); // > in Anführungszeichen zählt mit
  assert.throws(() => t.scanXml('<a b="1"', h, 100), /nicht geschlossen/);
  // über lese(): die Grenze gilt für Arbeitsmappe, Verknüpfungen, Texte und Blätter
  assert.throws(() => t.lese(testXlsx(), '', { tagLaenge: 100 }), /länger als 100 Zeichen/);
  assert.deepStrictEqual(t.lese(testXlsx(), '', { tagLaenge: 1000 }).blaetter[0].zeilen, ERWARTET1);
});
check('XLSX: präparierter Start-Tag mit 200.000 Zeichen wird sofort abgelehnt', () => {
  const lang = 'a'.repeat(200000);
  for (const tag of [`<c ${lang}/>`, `<c r="A1" x="${lang}"><v>1</v></c>`, `<c ${lang}`]) {
    const buf = testXlsx({ 'xl/worksheets/sheet1.xml': { daten: `<worksheet ${NS}><sheetData><row r="1">${tag}</row></sheetData></worksheet>`, deflate: true } });
    const start = Date.now();
    assert.throws(() => leseTabelle(buf), /beschädigt oder unvollständig \(ein XML-Element ist länger als 65\.536 Zeichen\)/);
    assert.ok(Date.now() - start < 1000, `${tag.slice(0, 12)}…: ${Date.now() - start} ms`);
  }
});
check('Lange Eingaben in den übrigen Prüfungen bleiben linear', () => {
  const start = Date.now();
  const ziffern = '1'.repeat(1000000);
  assert.strictEqual(t.zahlText(`${ziffern}x`), `${ziffern}x`);
  assert.strictEqual(t.zahlText(`.${ziffern}`).length > 0, true);
  assert.strictEqual(t.dekodiereEntities('&#'.repeat(500000)).length, 1000000);
  assert.strictEqual(t.entferneXEscapes('_x00'.repeat(250000)).length, 1000000);
  assert.throws(() => t.zellBezug(`A${ziffern}`), /ungültiger Zellbezug/);
  assert.strictEqual(t.tausender(ziffern).length, 1333333);
  const blatt = `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="s"><v>${' '.repeat(500000)}1${' 1'.repeat(250000)}</v></c></row></sheetData></worksheet>`;
  assert.throws(() => leseTabelle(testXlsx({ 'xl/worksheets/sheet1.xml': { daten: blatt, deflate: true } })), /fehlenden Text/);
  assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
  assert.deepStrictEqual([0, 999, 1000, 1234567, 100000000].map((n) => t.tausender(n)), ['0', '999', '1.000', '1.234.567', '100.000.000']);
});

// ---------------------------------------------------------------------------------------------
// Speicher: Zellwerte dürfen den entpackten XML-Text nicht festhalten (V8-Teilstrings)

function gcHolen() {
  if (typeof global.gc === 'function') return global.gc;
  require('v8').setFlagsFromString('--expose-gc');
  return require('vm').runInNewContext('gc');
}
const MB = 1024 * 1024;
function gehalten(bauen) { // belegter Speicher (Heap + extern) mit gehaltenem Ergebnis minus vorher
  const gc = gcHolen();
  const belegt = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; };
  const buf = bauen();
  const vorher = belegt();
  const r = leseTabelle(buf);
  const nachher = belegt();
  return { r, mb: (nachher - vorher) / MB };
}
const kommentar = (mb) => `<!--${'x'.repeat(mb * MB)}-->`;

check('Speicher: 30-MB-Kommentar und eine lange Zahl', () => {
  const { r, mb } = gehalten(() => testXlsx({
    'xl/worksheets/sheet1.xml': { daten: `<worksheet ${NS}>${kommentar(30)}<sheetData><row r="1"><c r="A1"><v>12345678901234567890</v></c></row></sheetData></worksheet>`, deflate: true },
  }));
  assert.deepStrictEqual(r.blaetter[0].zeilen, [['12345678901234567890']]);
  assert.ok(mb < 6, `gehalten ${mb.toFixed(1)} MB`); // vorher ca. 30 MB
});
check('Speicher: geteilte Texte, Blattnamen, Inline-Texte und Formeltexte', () => {
  const wb = WORKBOOK.replace('<sheets>', `${kommentar(12)}<sheets>`).replace('name="Zweites"', 'name="Zweites Tabellenblatt"');
  const ss = SHARED.replace('<si>', `${kommentar(12)}<si>`);
  const blatt2 = `<worksheet ${NS}>${kommentar(12)}<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Inline-Text mit Laenge</t></is></c>`
    + '<c r="B1" t="str"><f>A1</f><v>Formelergebnis lang</v></c></row></sheetData></worksheet>';
  const { r, mb } = gehalten(() => testXlsx({
    'xl/workbook.xml': { daten: wb, deflate: true },
    'xl/sharedStrings.xml': { daten: ss, deflate: true },
    'xl/worksheets/blatt2.xml': { daten: blatt2, deflate: true },
  }));
  assert.deepStrictEqual(r.blaetter.map((b) => b.name), ['Preise & Daten', 'Zweites Tabellenblatt']);
  assert.deepStrictEqual(r.blaetter[0].zeilen, ERWARTET1); // enthält „  Leerzeichen  “ (15 Zeichen) aus sharedStrings
  assert.deepStrictEqual(r.blaetter[1].zeilen, [['Inline-Text mit Laenge', 'Formelergebnis lang']]);
  assert.ok(mb < 6, `gehalten ${mb.toFixed(1)} MB`); // vorher ca. 36 MB (3 × 12 MB)
});

console.log(`${ok} Tests ok${process.exitCode ? ', es gab Fehler' : ''}`);
