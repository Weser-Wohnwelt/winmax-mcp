// Tests der Lieferanten-Profile (src/profile.js) – ohne WinMAX-Zugriff und ohne npm-Pakete. Aufruf: node test/profile.test.js
// Tests der Lieferanten-Profile mit erfundenen Daten im Format der Herstellerdateien.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const P = require('../src/profile');
const { leseTabelle } = require('../src/tabellen');
const { erwarteteWarengruppe } = require('../src/artikelRegeln');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.stack || e.message}`); process.exitCode = 1; }
}

const T = P._test;
const sit = P.PROFILE['sit-familie'];
const AUS = ['A1_AUS1', 'A1_AUS2', 'A1_AUS3'];
const KOPF = ['Artikelnr.', 'EAN', 'Programm', 'Artikel', 'Material', 'Farbe', 'Beschreibung 2', 'Breite Aufbaumaß', 'Tiefe Aufbaumaß', 'Höhe Aufbaumaß', 'Ges. cbm', 'Ges. Gewicht', 'Anzahl Colli', 'Herstellungsland', 'Zolltarifnummer'];
const RIVER = {
  'Artikelnr.': '09114-98', EAN: '4055195911408', Programm: 'RIVERBOAT', Artikel: 'Tisch 140x70 cm', Material: 'Altholz', Farbe: 'bunt', 'Beschreibung 2': 'Plattenstärke 25 mm',
  'Breite Aufbaumaß': '140,00', 'Tiefe Aufbaumaß': '70,00', 'Höhe Aufbaumaß': '76,00', 'Ges. cbm': '0,22', 'Ges. Gewicht': '36,50', 'Anzahl Colli': '1,00', Herstellungsland: 'IN', Zolltarifnummer: '94036010,00',
};
const tab = (zeilen, name = 'CSV') => ({ blaetter: [{ name, zeilen }] });
const zeile = (o, kopf = KOPF) => kopf.map((k) => o[k] ?? '');
const master = (...objekte) => tab([KOPF, ...objekte.map((o) => zeile(o))]);
// Felder des Profils für eine Masterdatei-Zeile (über sammleDatensaetze, wie im Abgleich). Eine zweite, vollständige
// Zeile sorgt dafür, dass keine Pflichtspalte in allen Zeilen leer ist (das wäre ein Problem, siehe Abschnitt 2).
const VOLL = { ...RIVER, 'Artikelnr.': '09999-01' };
function felderAus(o) {
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: master(o, VOLL) });
  assert.deepStrictEqual(r.probleme, []);
  return sit.felder(r.datensaetze.get(P.schluessel(o['Artikelnr.'])));
}
// Ausführungen kompakt: "regel:wert" oder "-" (Feld fehlt = bleibt unangetastet)
const aus = (f) => AUS.map((k) => (f[k] ? `${f[k].regel}:${f[k].wert}` : '-'));
// Regeln wie planeAbgleich (src/abgleichTools.js) anwenden – hier vereinfacht nachgebildet, weil der Planer zod braucht
function anwenden(soll, ist) {
  const neu = { ...ist };
  for (const [feld, { wert, regel }] of Object.entries(soll)) {
    if (!(feld in ist) || regel === 'nur_hinweis') continue;
    if (regel === 'nur_wenn_leer' && String(ist[feld] ?? '').trim() !== '') continue;
    neu[feld] = regel === 'leeren' ? '' : wert;
  }
  return neu;
}
const GEPFLEGT = { A1_AUS1: 'bunt', A1_AUS2: 'Altholz', A1_AUS3: '140x76x70 cm' };

// ---------------------------------------------------------------------------------------------
// 1. Aufrücken: fehlender Teil = unbekannt, geleert wird nur, wenn ein späterer Teil nach vorn gerückt ist

check('Aufrücken: Maße fehlen (leer, 0 oder unvollständig) -> Ausführung 3 bleibt unangetastet', () => {
  const varianten = [
    { 'Breite Aufbaumaß': '', 'Tiefe Aufbaumaß': '', 'Höhe Aufbaumaß': '' },
    { 'Breite Aufbaumaß': '0,00', 'Tiefe Aufbaumaß': '0,00', 'Höhe Aufbaumaß': '0,00' },
    { 'Tiefe Aufbaumaß': '' },
    { 'Höhe Aufbaumaß': '0' },
  ];
  for (const v of varianten) {
    const f = felderAus({ ...RIVER, ...v });
    assert.deepStrictEqual(aus(f), ['ueberschreiben:bunt', 'ueberschreiben:Altholz', '-'], JSON.stringify(v));
    assert.ok(!Object.values(f).some((x) => x.regel === 'leeren'));
    assert.deepStrictEqual(anwenden(f, GEPFLEGT), GEPFLEGT); // gepflegte Maße in Ausführung 3 bleiben
  }
});
check('Aufrücken: Material fehlt -> Maße nach Ausführung 2, Ausführung 3 leeren', () => {
  const f = felderAus({ ...RIVER, Material: '' });
  assert.deepStrictEqual(aus(f), ['ueberschreiben:bunt', 'ueberschreiben:140x76x70 cm', 'leeren:']);
  assert.match(f.A1_AUS2.quelle, /aufgerückt/);
  assert.deepStrictEqual(anwenden(f, GEPFLEGT), { A1_AUS1: 'bunt', A1_AUS2: '140x76x70 cm', A1_AUS3: '' });
});
check('Aufrücken: Farbe fehlt -> Material nach 1, Maße nach 2, Ausführung 3 leeren', () => {
  const f = felderAus({ ...RIVER, Farbe: '' });
  assert.deepStrictEqual(aus(f), ['ueberschreiben:Altholz', 'ueberschreiben:140x76x70 cm', 'leeren:']);
  assert.match(f.A1_AUS1.quelle, /Material \(aufgerückt\)/);
});
check('Aufrücken: nur Maße -> Ausführung 1, Ausführungen 2 und 3 leeren', () => {
  assert.deepStrictEqual(aus(felderAus({ ...RIVER, Farbe: '', Material: '' })), ['ueberschreiben:140x76x70 cm', 'leeren:', 'leeren:']);
});
check('Aufrücken: nur Farbe -> nichts rückt, Ausführungen 2 und 3 unangetastet', () => {
  assert.deepStrictEqual(aus(felderAus({ ...RIVER, Material: '', 'Breite Aufbaumaß': '' })), ['ueberschreiben:bunt', '-', '-']);
});
check('Aufrücken: nur Material (Maße unbekannt) -> Ausführung 1, nur die geräumte Ausführung 2 leeren', () => {
  assert.deepStrictEqual(aus(felderAus({ ...RIVER, Farbe: '', 'Höhe Aufbaumaß': '' })), ['ueberschreiben:Altholz', 'leeren:', '-']);
});
check('Aufrücken: alles fehlt -> keine Ausführung wird angefasst', () => {
  const f = felderAus({ ...RIVER, Farbe: '', Material: '', 'Breite Aufbaumaß': '', 'Tiefe Aufbaumaß': '', 'Höhe Aufbaumaß': '' });
  assert.deepStrictEqual(aus(f), ['-', '-', '-']);
  assert.deepStrictEqual(anwenden(f, GEPFLEGT), GEPFLEGT);
});
check('Aufrücken: alles da -> ohne "aufgerückt"', () => {
  const f = felderAus(RIVER);
  assert.deepStrictEqual(aus(f), ['ueberschreiben:bunt', 'ueberschreiben:Altholz', 'ueberschreiben:140x76x70 cm']);
  assert.deepStrictEqual(AUS.map((k) => f[k].quelle), ['Farbe', 'Material', 'Aufbaumaße B x H x T']);
});

// ---------------------------------------------------------------------------------------------
// 2. Pflichtspalten der Masterdatei

check('Pflichtspalten: Liste und Profil', () => {
  assert.deepStrictEqual([...P.MASTER_PFLICHTSPALTEN], ['Artikelnr.', 'EAN', 'Programm', 'Artikel', 'Material', 'Farbe', 'Breite Aufbaumaß', 'Tiefe Aufbaumaß', 'Höhe Aufbaumaß']);
  assert.strictEqual(sit.pflichtspalten, P.MASTER_PFLICHTSPALTEN);
});
check('Pflichtspalten: vollständige Kopfzeile ohne Problem und Hinweis', () => {
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: master(RIVER) });
  assert.deepStrictEqual([r.probleme, r.hinweise, r.datensaetze.size], [[], [], 1]);
});
check('Pflichtspalten: umbenannte oder fehlende Spalte = Problem mit Spaltennamen', () => {
  for (const name of P.MASTER_PFLICHTSPALTEN.filter((n) => n !== 'Artikelnr.' && n !== 'EAN')) {
    const kopf = KOPF.map((k) => (k === name ? `${k} alt` : k));
    const r = P.sammleDatensaetze('sit-familie', { stammdaten: tab([kopf, zeile(RIVER)]) });
    assert.strictEqual(r.probleme.length, 1, name);
    assert.ok(r.probleme[0].includes(`fehlt die Pflichtspalte "${name}"`), r.probleme[0]);
  }
  const ohne = KOPF.filter((k) => k !== 'Farbe' && k !== 'Höhe Aufbaumaß');
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: tab([ohne, zeile(RIVER, ohne)]) });
  assert.match(r.probleme[0], /fehlen die Pflichtspalten "Farbe", "Höhe Aufbaumaß"/);
});
check('Pflichtspalten: ohne "Artikelnr."/"EAN" keine Masterdatei', () => {
  const kopf = KOPF.map((k) => (k === 'EAN' ? 'GTIN' : k));
  assert.match(P.sammleDatensaetze('sit-familie', { stammdaten: tab([kopf, zeile(RIVER)]) }).probleme[0], /keine Kopfzeile mit "Artikelnr." und "EAN"/);
});
check('Pflichtspalten: Schreibweise tolerant (Groß/klein, Leerraum, geschütztes Leerzeichen, NFD, "Artikel-Nr.")', () => {
  const kopf = KOPF.map((k) => ({ 'Artikelnr.': 'Artikel-Nr.', 'Breite Aufbaumaß': ' breite  AUFBAUMAß ', 'Höhe Aufbaumaß': 'Höhe\u00a0Aufbaumaß'.normalize('NFD'), Farbe: 'FARBE' }[k] || k));
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: tab([kopf, zeile(RIVER)]) });
  assert.deepStrictEqual(r.probleme, []);
  const f = sit.felder([...r.datensaetze.values()][0]);
  assert.deepStrictEqual(aus(f), ['ueberschreiben:bunt', 'ueberschreiben:Altholz', 'ueberschreiben:140x76x70 cm']);
});
check('Pflichtspalten: doppelte ausgewertete Spalte = Problem', () => {
  const kopf = [...KOPF, 'Farbe'];
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: tab([kopf, [...zeile(RIVER), 'grün']]) });
  assert.match(r.probleme.join(' '), /Spalte "Farbe" mehrfach/);
  const egal = P.sammleDatensaetze('sit-familie', { stammdaten: tab([[...KOPF, 'photo1', 'photo1'], [...zeile(RIVER), 'a', 'b']]) });
  assert.deepStrictEqual(egal.probleme, []); // nicht ausgewertete Spalten dürfen doppelt sein
});
check('Pflichtspalten: in allen Zeilen leere Pflichtspalte = Problem wie eine fehlende', () => {
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: master({ ...RIVER, Farbe: '' }, { ...VOLL, Farbe: ' ' }) });
  assert.strictEqual(r.probleme.length, 1);
  assert.match(r.probleme[0], /ist die Pflichtspalte "Farbe" in allen 2 Artikelzeilen leer/);
  const zwei = P.sammleDatensaetze('sit-familie', { stammdaten: master({ ...RIVER, Farbe: '', Material: '' }) });
  assert.match(zwei.probleme.join(' '), /sind die Pflichtspalten "Material", "Farbe" in der einzigen Artikelzeile leer/);
  // Eine einzige gefüllte Zeile genügt; die Prüfung gilt nur Pflichtspalten (weitere Spalten dürfen leer sein)
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { stammdaten: master({ ...RIVER, Farbe: '' }, VOLL) }).probleme, []);
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { stammdaten: master({ ...RIVER, Zolltarifnummer: '' }) }).probleme, []);
  // Fehlende Spalte: nur die Meldung "fehlt", nicht zusätzlich "leer"; ohne Artikelzeilen keine Meldung
  const ohne = KOPF.filter((k) => k !== 'Farbe');
  assert.strictEqual(P.sammleDatensaetze('sit-familie', { stammdaten: tab([ohne, zeile(RIVER, ohne)]) }).probleme.length, 1);
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { stammdaten: tab([KOPF]) }).probleme, []);
});
check('Weitere Spalten: fehlen = nur Hinweis, Feld bleibt unabgeglichen', () => {
  const ohne = KOPF.filter((k) => k !== 'Zolltarifnummer');
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: tab([ohne, zeile(RIVER, ohne)]) });
  assert.deepStrictEqual(r.probleme, []);
  assert.match(r.hinweise.join(' '), /ohne "Zolltarifnummer"/);
  assert.ok(!('A1_WARENNUMMER' in sit.felder([...r.datensaetze.values()][0])));
});

// ---------------------------------------------------------------------------------------------
// 3. Preisliste: Plausibilität

const preisZeilen = (n, start = 1000) => Array.from({ length: n }, (_, i) => [`0${start + i}-10`, 'THIS & THAT', 'Couchtisch', String(50 + i)]);
check('Preisliste: Masterdatei als Preisliste wird abgelehnt', () => {
  const r = P.sammleDatensaetze('sit-familie', { preisliste: master(RIVER) });
  assert.match(r.probleme.join(' '), /Das ist eine Masterdatei, keine Preisliste/);
  assert.strictEqual(r.datensaetze.size, 0);
});
check('Stammdaten: Preisliste als Masterdatei wird abgelehnt', () => {
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: tab(preisZeilen(3)) });
  assert.match(r.probleme.join(' '), /keine Kopfzeile.*offenbar eine Preisliste/);
});
check('Preisliste: Titelzeilen weg, EK = letzte Zahl, Artikelnummer-Spalte egal', () => {
  const t = tab([[], ['', 'MÖBILIA'], ['', 'E I N K A U F S - P R E I S L I S T E', '8.27'], ['', '10020001', 'Outdoor Sitzgruppe', '84.3'], ['01053-06', 'THIS & THAT', 'Beistelltisch', '63.18']], '8.27');
  const r = T.lesePreisliste(t);
  assert.deepStrictEqual(r.zeilen.map((z) => [z.nr, z.ek]), [['10020001', 84.3], ['01053-06', 63.18]]);
  assert.deepStrictEqual([r.ekSpalte, r.kandidaten, r.abweichend], [3, 2, []]);
});
check('Preisliste: Zeilen mit EK in anderer Spalte werden übersprungen und gezählt (bis 5 % nur Hinweis)', () => {
  const zeilen = preisZeilen(97);
  zeilen.splice(10, 0, ['09990-01', 'X', 'Tisch', '120', '5']); // Zusatzzahl hinter dem EK
  zeilen.splice(20, 0, ['09990-02', 'X', '120']); // verrutscht: EK eine Spalte zu weit links
  zeilen.splice(30, 0, ['09990-03', 'X', 'Tisch', '', '130']);
  const pl = T.lesePreisliste(tab(zeilen));
  assert.deepStrictEqual([pl.ekSpalte, pl.kandidaten, pl.zeilen.length, pl.abweichend], [3, 100, 97, [11, 21, 31]]);
  const r = P.sammleDatensaetze('sit-familie', { preisliste: tab(zeilen) });
  assert.deepStrictEqual(r.probleme, []);
  assert.strictEqual(r.datensaetze.size, 97);
  assert.ok(!r.datensaetze.has(P.schluessel('09990-01')));
  assert.match(r.hinweise.join(' '), /3 Zeilen nicht übernommen, weil der EK nicht in Spalte D steht: 09990-01 \(Zeile 11\), 09990-02 \(Zeile 21\), 09990-03 \(Zeile 31\)/);
  assert.deepStrictEqual(r.ohneWert, ['9990-1', '9990-2', '9990-3']);
});
check('Preisliste: genau 5 % abweichend = noch kein Problem, mehr als 5 % = Problem', () => {
  const mit = (n) => [...preisZeilen(100 - n), ...Array.from({ length: n }, (_, i) => [`0${8000 + i}-10`, 'X', 'Tisch', '1', '2'])];
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { preisliste: tab(mit(5)) }).probleme, []);
  const r = P.sammleDatensaetze('sit-familie', { preisliste: tab(mit(6)) });
  assert.match(r.probleme.join(' '), /nicht einheitlich in einer Spalte – bei 6 von 100 Artikelzeilen \(6 %\)/);
  assert.strictEqual(r.datensaetze.size, 0);
  assert.deepStrictEqual(r.ohneWert, []); // abgelehnte Datei: nichts übernommen, nichts gemeldet
});
check('Preisliste: Zeilen mit Artikelnummer, aber ohne lesbaren EK = Hinweis mit Artikelnummern und ohneWert', () => {
  const zeilen = preisZeilen(30);
  zeilen.splice(3, 0, ['01099-10', 'X', 'Tisch', '151,25 €']); // Zahl nicht lesbar
  zeilen.splice(6, 0, ['01098-10', 'X', 'Tisch', 'auf Anfrage']);
  zeilen.push(['01100-10', 'X', 'Tisch', '120', '5']); // EK in anderer Spalte (1 von 31 Artikelzeilen, unter 5 %)
  const pl = T.lesePreisliste(tab(zeilen));
  assert.deepStrictEqual([pl.ohneEk, pl.abweichend, pl.zeilen.length, pl.kandidaten], [[4, 7], [33], 30, 31]);
  assert.deepStrictEqual(pl.uebersprungen, [{ zeile: 4, nr: '01099-10', grund: 'ohne_ek' }, { zeile: 7, nr: '01098-10', grund: 'ohne_ek' }, { zeile: 33, nr: '01100-10', grund: 'spalte' }]);
  const r = P.sammleDatensaetze('sit-familie', { preisliste: tab(zeilen) });
  assert.deepStrictEqual([r.probleme, r.datensaetze.size], [[], 30]);
  assert.deepStrictEqual(r.ohneWert, ['1099-10', '1098-10', '1100-10']);
  assert.ok(r.ohneWert.every((k) => !r.datensaetze.has(k)));
  const h = r.hinweise.join(' ');
  assert.match(h, /1 Zeile nicht übernommen, weil der EK nicht in Spalte D steht: 01100-10 \(Zeile 33\)/);
  assert.match(h, /2 Zeilen mit Artikelnummer, aber ohne lesbaren EK nicht übernommen: 01099-10 \(Zeile 4\), 01098-10 \(Zeile 7\)/);
});
check('Preisliste: Hinweis nennt höchstens 30 Artikel, ohneWert enthält alle (ohne Doppelte)', () => {
  const ohne = Array.from({ length: 40 }, (_, i) => [`0${7000 + i}-10`, 'X', 'Tisch', '']);
  const r = P.sammleDatensaetze('sit-familie', { preisliste: tab([...preisZeilen(10), ...ohne, ['07000-10', 'X', 'doppelt']]) });
  assert.deepStrictEqual(r.probleme, []);
  assert.strictEqual(r.ohneWert.length, 40);
  const h = r.hinweise.join(' ');
  assert.match(h, /41 Zeilen mit Artikelnummer, aber ohne lesbaren EK/);
  assert.ok(h.includes('07029-10 (Zeile 40)') && !h.includes('07030-10'), h);
  assert.match(h, / und 11 weitere – /);
});
check('Ergebnis: ohneWert immer vorhanden (Stammdaten allein, WinMAX-Tabelle, fehlende Dateien)', () => {
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { stammdaten: master(RIVER) }).ohneWert, []);
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { preisliste: tab(preisZeilen(3)) }).ohneWert, []);
  assert.deepStrictEqual(P.sammleDatensaetze('winmax-tabelle', { stammdaten: tab([['A1_LIEFART', 'A1_BEKP'], ['4711', '']]) }).ohneWert, []);
  assert.deepStrictEqual(P.sammleDatensaetze('winmax-tabelle', {}).ohneWert, []);
});
check('Preisliste mit EAN-Spalte (ohne Masterdatei-Spalten) wird als Preisliste gelesen', () => {
  const kopf = ['Artikelnr.', 'EAN', 'Artikel', 'EK'];
  const zeilen = [kopf, ['01053-06', '4055195010569', 'Beistelltisch', '63,18'], ['01053-10', '4055195010583', '3-Satz-Tisch', '134']];
  const r = P.sammleDatensaetze('sit-familie', { preisliste: tab(zeilen) });
  assert.deepStrictEqual([r.probleme, r.hinweise], [[], []]);
  assert.deepStrictEqual([...r.datensaetze.values()].map((d) => [d.nr, d.preis.ek]), [['01053-06', 63.18], ['01053-10', 134]]);
  // Mappe: Preisblatt plus EAN-Anhangblatt (Kopf Artikelnr./EAN)
  const mappe = { blaetter: [{ name: 'Preise', zeilen: preisZeilen(3) }, { name: 'EAN', zeilen: [['Artikelnr.', 'EAN'], ['01000-10', '4055195000003']] }] };
  const m = P.sammleDatensaetze('sit-familie', { preisliste: mappe });
  assert.deepStrictEqual([m.probleme, m.datensaetze.size], [[], 3]);
  // Zwei Masterdatei-Begriffe reichen nicht, drei schon
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { preisliste: tab([[...kopf, 'Farbe', 'Material'], ['01053-06', '4055195010569', 'Tisch', '63,18', 'bunt', 'Holz']]) }).probleme, []);
  assert.match(P.sammleDatensaetze('sit-familie', { preisliste: tab([[...kopf, 'Farbe', 'Material', 'Ges. cbm'], ['01053-06', '4055195010569', 'Tisch', '63,18', 'bunt', 'Holz', '0,2']]) }).probleme.join(' '),
    /Das ist eine Masterdatei, keine Preisliste/);
  assert.deepStrictEqual([T.masterBegriffe(KOPF), T.masterBegriffe(kopf), T.masterBegriffe(['Gewicht Colli 1', 'cbm Colli 1', 'Farbe'])], [10, 0, 3]);
});
check('Preisliste: Überschrift über der EK-Spalte (Zolltarif, EAN, Gewicht …) = Problem', () => {
  for (const k of ['Zolltarifnummer', 'EAN-Code', 'GTIN', 'Ges. cbm', 'Volumen m³', 'Gewicht', 'Gew. (kg)', 'Tarifnummer']) {
    const r = P.sammleDatensaetze('sit-familie', { preisliste: tab([['Artikelnummer', 'Artikel', k], ['01053-06', 'Tisch', '63,18'], ['01053-10', 'Tisch', '134']]) });
    assert.match(r.probleme.join(' '), new RegExp(`Als EK wurde Spalte C erkannt, die Überschrift darüber ist aber "${k.replace(/[.()]/g, '\\$&')}" \\(Zeile 1\\)`), k);
    assert.deepStrictEqual([r.datensaetze.size, r.ohneWert], [0, []], k);
  }
  // Unverdächtige Überschriften, Zahlen und Leerzeilen darüber werden übergangen
  for (const k of ['EK', 'EK netto €', 'Preis', 'Ocean-Serie', '']) {
    const r = P.sammleDatensaetze('sit-familie', { preisliste: tab([['Artikelnummer', 'Artikel', k], ['', '', '8.27'], [], ['01053-06', 'Tisch', '63,18']]) });
    assert.deepStrictEqual(r.probleme, [], k);
  }
  const pl = T.lesePreisliste(tab([['Nr', 'Artikel', 'Gewicht'], ['', '', '8.27'], [], ['01053-06', 'Tisch', '63,18']]));
  assert.deepStrictEqual([pl.ekKopf, pl.ekKopfZeile], ['Gewicht', 1]);
  assert.deepStrictEqual([T.lesePreisliste(tab(preisZeilen(2))).ekKopf, T.lesePreisliste(tab(preisZeilen(2))).ekKopfZeile], ['', 0]);
});
check('Preisliste: unplausible EK-Werte (acht und mehr Stellen, mehr als 5 % über 100.000) = Problem', () => {
  // Masterdatei ohne Kopfzeile: letzte Zahl = Zolltarifnummer
  const zoll = P.sammleDatensaetze('sit-familie', { preisliste: tab([['01053-06', 'Tisch', '94036010'], ['01053-10', 'Tisch', '94032080,00']]) });
  assert.match(zoll.probleme.join(' '), /In Spalte C \(als EK erkannt\) stehen 2 Werte mit acht oder mehr Stellen \(Zeile 1: 94036010, Zeile 2: 94032080\)/);
  assert.strictEqual(zoll.datensaetze.size, 0);
  // Schon ein einzelner Wert lehnt ab (die Spalte ist dann zweifelhaft)
  const eins = [...preisZeilen(50), ['01099-10', 'X', 'Tisch', '4055195010583']];
  assert.match(P.sammleDatensaetze('sit-familie', { preisliste: tab(eins) }).probleme.join(' '), /steht ein Wert mit acht oder mehr Stellen \(Zeile 51: 4055195010583\)/);
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { preisliste: tab([...preisZeilen(50), ['01099-10', 'X', 'Tisch', '9999999,99']]) }).probleme, []);
  // Über 100.000: bis 5 % geht (z. B. Ausstellungsstück), darüber nicht
  const hoch = (n) => [...preisZeilen(100 - n), ...Array.from({ length: n }, (_, i) => [`0${8000 + i}-10`, 'X', 'Tisch', '150000'])];
  assert.deepStrictEqual(P.sammleDatensaetze('sit-familie', { preisliste: tab(hoch(5)) }).probleme, []);
  assert.match(P.sammleDatensaetze('sit-familie', { preisliste: tab(hoch(6)) }).probleme.join(' '), /Bei 6 von 100 Artikelzeilen \(6 %\) liegt der EK in Spalte D über 100\.000/);
});
check('Stammdaten: Masterdatei mit anders benannter Schlüsselspalte wird nicht zur Preisliste geschickt', () => {
  const kopf = KOPF.map((k) => (k === 'Artikelnr.' ? 'Artikelnummer' : k));
  const t = tab([kopf, zeile(RIVER), zeile(VOLL)]);
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: t });
  const p = r.probleme.join(' ');
  assert.match(p, /keine Kopfzeile mit "Artikelnr." und "EAN"/);
  assert.ok(!/offenbar eine Preisliste/.test(p), p);
  assert.match(p, /Masterdatei-Spalten/);
  // … und als Preisliste abgelehnt (Überschrift "Zolltarifnummer" über der EK-Spalte)
  assert.match(P.sammleDatensaetze('sit-familie', { preisliste: t }).probleme.join(' '), /Überschrift darüber ist aber "Zolltarifnummer"/);
  assert.ok(T.hatMasterKopf(t) && !T.hatMasterKopf(tab(preisZeilen(3))));
});
check('Profile: rohwerte nur bei der WinMAX-Tabelle', () => {
  assert.strictEqual(P.PROFILE['winmax-tabelle'].rohwerte, true);
  assert.ok(!('rohwerte' in sit));
});

// ---------------------------------------------------------------------------------------------
// 4. Grenzen und lineare Ausdrücke

check('Zellen: wert() kappt auf MAX_ZELLE, gekürzte ausgewertete Spalten als Hinweis', () => {
  const r = P.sammleDatensaetze('sit-familie', { stammdaten: master({ ...RIVER, 'Beschreibung 2': 'a'.repeat(10000) }) });
  const d = [...r.datensaetze.values()][0];
  assert.strictEqual(d.stamm.wert('Beschreibung 2').length, T.MAX_ZELLE);
  assert.match(r.hinweise.join(' '), /länger als 2000 Zeichen.*"Beschreibung 2" 1×/);
  const lang = P.sammleDatensaetze('sit-familie', { stammdaten: tab([[...KOPF, 'Langtext'], [...zeile(RIVER), 'x'.repeat(3000)]]) });
  assert.deepStrictEqual(lang.hinweise, []); // nicht ausgewertete Spalte: kein Hinweis
});
check('Preisliste: Texte und Nummern gekappt', () => {
  const r = T.lesePreisliste(tab([['01053-06', 'b'.repeat(10000), '63.18']]));
  assert.strictEqual(r.zeilen[0].texte[0].length, T.MAX_ZELLE);
  assert.strictEqual(T.zelle(` ${'c'.repeat(5000)} `).length, T.MAX_ZELLE);
});
check('Bezeichnung: Ergebnisse wie bisher', () => {
  const faelle = {
    'Couchtisch 150x60 cm #': 'Couchtisch', 'Wandregal-Set, 3-teilig #': 'Wandregal-Set', 'Tisch 140 x 70 cm': 'Tisch', 'Beistelltisch 50 x 50 cm ': 'Beistelltisch',
    'Regal 3 - teilig': 'Regal', 'Set3-teilig': 'Set', 'Spiegel 80 cm': 'Spiegel', 'Tisch 140,5 x 70,5 x 76 cm': 'Tisch', 'Bank 12 mm': 'Bank', 'Kommode;': 'Kommode',
    'Hocker   -  ': 'Hocker', 'Tisch\t140\tx\t70\tcm': 'Tisch', '3-Satz-Tisch ': '3-Satz-Tisch', 'Outdoor Gartensessel, 2er-Set ': 'Outdoor Gartensessel, 2er-Set',
  };
  for (const [ein, aus_] of Object.entries(faelle)) assert.strictEqual(T.bereinigeBezeichnung(ein), aus_, ein);
  assert.ok(T.bereinigeBezeichnung(`Tisch ${'a'.repeat(1000)}`).length <= T.MAX_BEZ_EINGABE);
});
check('Bezeichnung und Hilfen: lange, gezielt gebaute Zellen laufen linear', () => {
  const n = 200000;
  const boese = [
    `1${' '.repeat(n)}x`, `${'1'.repeat(n)}x`, `${', '.repeat(n / 2)}x`, `a${' ,;-'.repeat(n / 4)}b`, `${'1 - '.repeat(n / 4)}q`, `${'9\t-\t'.repeat(n / 4)}`,
    `${'1.1'.repeat(n / 3)}x`, `${'1 x 1 '.repeat(n / 6)}q`, `1${' '.repeat(n / 2)}-${' '.repeat(n / 2)}x`, `0${',0'.repeat(n / 2)}x`,
  ];
  const t0 = Date.now();
  for (const s of boese) {
    T.bereinigeText(s); // ohne Kürzung auf 300 Zeichen
    T.bereinigeBezeichnung(s);
    T.kuerze(s);
    T.titel(s);
    T.zahl(s);
    T.schneideEnde(s, ',;-');
    T.istKategorie(s);
    P.schluessel(s);
    erwarteteWarengruppe(T.bereinigeBezeichnung(s));
  }
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `${ms} ms`); // vorher: Minuten (quadratisch)
});
check('Zahl: Formate, lange Texte sind keine Zahl', () => {
  assert.deepStrictEqual(['140,00', ' 140.5 ', '1.234,56', '94036010,00', '-3', 'abc', '', '1'.repeat(41)].map(T.zahl), [140, 140.5, 1234.56, 94036010, -3, null, null, null]);
});
check('Endzeichen per Schleife', () => {
  assert.strictEqual(T.schneideEnde('abc ,;- \t', ',;-'), 'abc');
  assert.strictEqual(T.schneideEnde(' ,;-', ',;-'), '');
  assert.strictEqual(T.schneideEnde('a-b', ',;-'), 'a-b');
});

// ---------------------------------------------------------------------------------------------
// 5. Modellname: gepflegter, anderer Name bleibt

check('Modell: nur_wenn_leer – gepflegter, anderer Modellname wird nicht überschrieben', () => {
  const f = felderAus(RIVER);
  assert.deepStrictEqual([f.A1_MODELL, f.A1_INTMODELL].map((x) => [x.wert, x.regel]), [['Riverboat', 'nur_wenn_leer'], ['Riverboat', 'nur_wenn_leer']]);
  const gepflegt = { A1_MODELL: 'TOM TAILOR', A1_INTMODELL: 'Riverboat Classic' };
  assert.deepStrictEqual(anwenden(f, gepflegt), gepflegt);
  assert.deepStrictEqual(anwenden(f, { A1_MODELL: '', A1_INTMODELL: ' ' }), { A1_MODELL: 'Riverboat', A1_INTMODELL: 'Riverboat' });
});
check('Modell: Programm ist Kategorie -> kein Modellname', () => {
  const f = felderAus({ ...RIVER, Programm: 'Stuhl' });
  assert.ok(!('A1_MODELL' in f) && !('A1_INTMODELL' in f));
});

console.log(`${ok} Tests ok${process.exitCode ? ' – mit FEHLERN' : ''}`);
