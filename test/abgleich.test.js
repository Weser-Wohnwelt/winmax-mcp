// Tests für Phase C (Upload, Profile, Abgleich-Planung). Braucht node_modules. Aufruf: node test/abgleich.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
const assert = require('assert');
const crypto = require('crypto');
const uploads = require('../src/uploads');
const P = require('../src/profile');
const { _test: { planeAbgleich, waehleSeite, istErsetzt, istMasse } } = require('../src/abgleichTools');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.stack || e.message}`); process.exitCode = 1; }
}
const csv = (zeilen) => Buffer.from(`﻿${zeilen.map((z) => z.join(';')).join('\r\n')}\r\n`, 'utf8');

// --- Upload ---
check('Upload: Ticket einmalig, Datei gelesen, an Login gebunden', () => {
  const { token } = uploads.neuesTicket('artikelpflege', { dateiname: 'a.csv' });
  const r = uploads.nimmDateiAn(token, csv([['Artikelnr.', 'EAN'], ['01053-10', '4055195010583']]));
  assert.strictEqual(r.status, 200);
  assert.match(r.ergebnis.datei_id, /^D[0-9A-F]{12}$/);
  assert.strictEqual(uploads.holeDatei(r.ergebnis.datei_id, 'artikelpflege').blaetter[0].zeilen.length, 2);
  assert.throws(() => uploads.holeDatei(r.ergebnis.datei_id, 'jemand'), /anderen Login/);
  assert.strictEqual(uploads.nimmDateiAn(token, csv([['x']])).status, 404); // zweites Mal
});
check('Upload: Prüfsumme muss passen', () => {
  const daten = csv([['a', 'b']]);
  const falsch = 'f'.repeat(64);
  const { token } = uploads.neuesTicket('artikelpflege', { dateiname: 'a.csv', sha256: falsch });
  assert.strictEqual(uploads.nimmDateiAn(token, daten).status, 422);
  const richtig = crypto.createHash('sha256').update(daten).digest('hex');
  const t2 = uploads.neuesTicket('artikelpflege', { dateiname: 'a.csv' }).token;
  assert.strictEqual(uploads.nimmDateiAn(t2, daten, { sha256Header: richtig }).status, 200);
  const t3 = uploads.neuesTicket('artikelpflege', { dateiname: 'a.csv' }).token;
  assert.strictEqual(uploads.nimmDateiAn(t3, daten, { sha256Header: falsch }).status, 422);
});
check('Upload: leer, zu groß, kaputt, unbekanntes Ticket', () => {
  assert.strictEqual(uploads.nimmDateiAn(uploads.neuesTicket('artikelpflege').token, Buffer.alloc(0)).status, 400);
  assert.strictEqual(uploads.nimmDateiAn(uploads.neuesTicket('artikelpflege').token, Buffer.alloc(uploads.MAX_BYTES + 1)).status, 413);
  assert.strictEqual(uploads.nimmDateiAn(uploads.neuesTicket('artikelpflege', { dateiname: 'x.xlsx' }).token, Buffer.from('PK\u0003\u0004kaputt')).status, 422);
  assert.strictEqual(uploads.nimmDateiAn('gibtsnicht', csv([['a']])).status, 404);
});
check('Upload: Ticket läuft ab', () => {
  const { token } = uploads.neuesTicket('artikelpflege');
  uploads._test.tickets.get(token).ablauf = Date.now() - 1;
  assert.strictEqual(uploads.nimmDateiAn(token, csv([['a']])).status, 404);
});
check('Upload: höchstens 10 offene Tickets je Login, falsche sha abgelehnt', () => {
  for (let i = 0; i < 12; i++) {
    try { uploads.neuesTicket('viele'); } catch (e) { assert.match(e.message, /Zu viele/); return; }
  }
  assert.fail('keine Begrenzung');
});
check('Upload: sha256-Format geprüft', () => assert.throws(() => uploads.neuesTicket('artikelpflege', { sha256: 'abc' }), /64 Hex/));

// --- Profil-Hilfen ---
check('Schlüssel: führende Nullen und Leerzeichen egal', () => {
  assert.strictEqual(P.schluessel('09114-98'), P.schluessel('9114-98'));
  assert.strictEqual(P.schluessel(' 01053-10 '), '1053-10');
  assert.strictEqual(P.schluessel('10020001'), '10020001');
  assert.notStrictEqual(P.schluessel('9114-98'), P.schluessel('9114-99'));
});
check('Bezeichnung bereinigen', () => {
  assert.strictEqual(P._test.bereinigeBezeichnung('Couchtisch 150x60 cm #'), 'Couchtisch');
  assert.strictEqual(P._test.bereinigeBezeichnung('Wandregal-Set, 3-teilig #'), 'Wandregal-Set');
  assert.strictEqual(P._test.bereinigeBezeichnung('Tisch 140 x 70 cm'), 'Tisch');
});
check('Programm als Modellname: Titel, Kategorien nicht', () => {
  assert.strictEqual(P._test.titel('THIS & THAT'), 'This & That');
  assert.ok(P._test.istKategorie('Stuhl'));
  assert.ok(P._test.istKategorie('Garten'));
  assert.ok(!P._test.istKategorie('RIVERBOAT'));
});
check('Preisliste: Titelzeilen weg, EK = letzte Zahl, Spalte egal', () => {
  const t = { blaetter: [{ name: '8.27', zeilen: [[], ['', 'MÖBILIA'], ['', 'E I N K A U F S - P R E I S L I S T E', '8.27'], ['', '10020001', 'Outdoor Sitzgruppe', '84.3'], ['01053-06', 'THIS & THAT', 'Beistelltisch', '63.18']] }] };
  const r = P._test.lesePreisliste(t);
  assert.deepStrictEqual(r.zeilen.map((z) => [z.nr, z.ek]), [['10020001', 84.3], ['01053-06', 63.18]]);
});

// --- Abgleich-Planung ---
const stammTab = { blaetter: [{ name: 'CSV', zeilen: [
  ['Artikelnr.', 'EAN', 'Programm', 'Artikel', 'Material', 'Farbe', 'Beschreibung 2', 'Breite Aufbaumaß', 'Tiefe Aufbaumaß', 'Höhe Aufbaumaß', 'Ges. cbm', 'Ges. Gewicht', 'Anzahl Colli', 'Herstellungsland', 'Zolltarifnummer'],
  ['09114-98', '4055195911408', 'RIVERBOAT', 'Tisch 140x70 cm', 'Altholz', 'bunt', 'Plattenstärke 25 mm', '140,00', '70,00', '76,00', '0,22', '36,50', '1,00', 'IN', '94036010,00'],
  ['09103-98', '4055195910302', 'RIVERBOAT', 'Sideboard', 'Altholz', 'bunt', 'mit Türen', '140,00', '40,00', '80,00', '0,58', '72,00', '1,00', 'IN', '94036010,00'],
  ['09999-98', '4055195999999', 'RIVERBOAT', 'Neuer Hocker', 'Altholz', 'bunt', '', '40,00', '40,00', '45,00', '0,10', '5,00', '1,00', 'IN', ''],
] }] };
const preisTab = { blaetter: [{ name: '8.27', zeilen: [['09114-98', 'RIVERBOAT', 'Tisch', '151.25'], ['09103-98', 'RIVERBOAT', 'Sideboard', '287.60']] }] };
const winmaxArtikel = [
  { A1_NR: '50100041', A1_LIEFNR: '5010', A1_LIEFART: '9114-98', A1_BEZEICHNUNG: 'Esstisch', A1_AUS1: 'bunt', A1_AUS2: 'Altholz', A1_AUS3: '140x76x70 cm', A1_BREITE: '140.00000', A1_HOEHE: '76.00000', A1_TIEFE: '70.00000', A1_GEWICHT: '36.50000', A1_VOLUMEN: '0.22000', A1_COLLY: '1', A1_URSPRUNGSLAND: 'IN', A1_WARENNUMMER: '94036010', A1_BEMA: 'eigene Notiz', A1_MODELL: 'Riverboat', A1_INTMODELL: 'Riverboat', A1_WGRNR: '5010', A1_BARCODE: '4055195911408', A1_BEKP: '160.00000' },
  { A1_NR: '50100042', A1_LIEFNR: '5010', A1_LIEFART: '09103-98', A1_BEZEICHNUNG: 'Sideboard', A1_AUS1: '', A1_AUS2: '', A1_AUS3: '', A1_BREITE: '', A1_HOEHE: '', A1_TIEFE: '', A1_GEWICHT: '', A1_VOLUMEN: '', A1_COLLY: '', A1_URSPRUNGSLAND: '', A1_WARENNUMMER: '', A1_BEMA: '', A1_MODELL: '', A1_INTMODELL: '', A1_WGRNR: '6040', A1_BARCODE: '', A1_BEKP: '287.60000' },
  { A1_NR: '50100099', A1_LIEFNR: '5010', A1_LIEFART: '1234-56', A1_BEZEICHNUNG: 'Alt' },
];
const plane = (opt = {}) => planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: stammTab, preisliste: preisTab }).datensaetze, artikelListe: winmaxArtikel, ...opt });

check('Abgleich: nur Unterschiede, führende Null egal', () => {
  const p = plane();
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.deepStrictEqual(Object.keys(a41.felder), ['A1_BEKP']); // nur der EK ist anders
  assert.strictEqual(a41.felder.A1_BEKP, '151.25');
});
check('Abgleich: nur_wenn_leer und Bezeichnung nur als Vorschlag', () => {
  const p = plane();
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.ok(!('A1_BEMA' in a41.felder)); // eigene Notiz bleibt
  const a42 = p.aenderungen.find((x) => x.artikelnr === '50100042');
  assert.strictEqual(a42.felder.A1_BEMA, 'mit Türen');
  assert.ok(!('A1_BEZEICHNUNG' in a42.felder));
  assert.ok(p.vorschlaege.some((v) => v.artikelnr === '50100041' && v.feld === 'A1_BEZEICHNUNG'));
});
check('Abgleich: Warengruppe nach Regel, EK unverändert nicht geschrieben', () => {
  const a42 = plane().aenderungen.find((x) => x.artikelnr === '50100042');
  assert.strictEqual(a42.felder.A1_WGRNR, '2010');
  assert.ok(!('A1_BEKP' in a42.felder));
});
check('Abgleich: nur in Datei / nur in WinMAX', () => {
  const p = plane();
  assert.deepStrictEqual(p.nurInDatei.map((d) => d.nr), ['09999-98']);
  assert.deepStrictEqual(p.nurInWinmax.map((a) => a.A1_NR), ['50100099']);
  assert.strictEqual(p.zugeordnet, 2);
});
check('Abgleich: Feldauswahl und Artikelauswahl', () => {
  const p = plane({ felder: ['A1_BEKP'] });
  assert.deepStrictEqual(p.aenderungen.map((x) => [x.artikelnr, Object.keys(x.felder)]), [['50100041', ['A1_BEKP']]]);
  const q = plane({ nurArtikel: ['50100042'] });
  assert.deepStrictEqual(q.aenderungen.map((x) => x.artikelnr), ['50100042']);
});
check('Abgleich: Lief.-Art.-Nr. in WinMAX doppelt = mehrdeutig, nicht abgeglichen', () => {
  const p = planeAbgleich({
    profil: P.PROFILE['sit-familie'],
    datensaetze: P.sammleDatensaetze('sit-familie', { preisliste: preisTab }).datensaetze,
    artikelListe: [...winmaxArtikel, { A1_NR: '50100777', A1_LIEFNR: '5010', A1_LIEFART: '9114-98', A1_BEKP: '1' }],
  });
  assert.ok(p.mehrdeutig.includes('9114-98'));
  assert.ok(!p.aenderungen.some((x) => x.artikelnr === '50100041' || x.artikelnr === '50100777'));
});
check('Abgleich: Material fehlt in der Datei – gepflegtes Material bleibt (unbekannt statt leer)', () => {
  const t = JSON.parse(JSON.stringify(stammTab));
  t.blaetter[0].zeilen[1][4] = ''; // Material leer
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: winmaxArtikel });
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  // WinMAX bunt | Altholz | 140x76x70 cm: Altholz rückt als Merkmal vor die Maße zurück, nichts ändert sich
  assert.ok(!a41 || !['A1_AUS1', 'A1_AUS2', 'A1_AUS3'].some((f) => f in a41.felder), JSON.stringify(a41 && a41.felder));
  assert.ok(!p.verdraengt.has('50100041') && !p.inZusatz.has('50100041'));
});
check('WinMAX-Tabelle: A1-Spalten, leere Zellen ignoriert', () => {
  const t = { blaetter: [{ name: 'x', zeilen: [['A1_LIEFART', 'A1_AUS1', 'A1_VKP1', 'Notiz'], ['9114-98', 'grün', '', 'egal']] }] };
  const p = planeAbgleich({ profil: P.PROFILE['winmax-tabelle'], datensaetze: P.sammleDatensaetze('winmax-tabelle', { stammdaten: t }).datensaetze, artikelListe: winmaxArtikel });
  assert.deepStrictEqual(p.aenderungen, [{ artikelnr: '50100041', felder: { A1_AUS1: 'grün' } }]);
});

// --- Nachbesserungen aus der Prüfung ---
check('Upload: Ticket-Prüfsumme gilt immer, Header zusätzlich', () => {
  const daten = csv([['a', 'b']]);
  const richtig = crypto.createHash('sha256').update(daten).digest('hex');
  const falsch = 'e'.repeat(64);
  const t1 = uploads.neuesTicket('artikelpflege', { sha256: falsch }).token;
  assert.strictEqual(uploads.nimmDateiAn(t1, daten, { sha256Header: richtig }).status, 422); // Header hebelt Ticket nicht aus
  const t2 = uploads.neuesTicket('artikelpflege', { sha256: richtig }).token;
  assert.strictEqual(uploads.nimmDateiAn(t2, daten, { sha256Header: falsch }).status, 422); // beide müssen passen
  assert.strictEqual(uploads.nimmDateiAn(t2, daten, { sha256Header: richtig }).status, 200); // Link nach Prüfsummenfehler noch gültig
});
check('Upload: nach 3 Prüfsummenfehlern ist der Link verbraucht', () => {
  const daten = csv([['a']]);
  const t = uploads.neuesTicket('artikelpflege', { sha256: 'd'.repeat(64) }).token;
  for (let i = 0; i < 3; i++) assert.strictEqual(uploads.nimmDateiAn(t, daten).status, 422);
  assert.strictEqual(uploads.nimmDateiAn(t, daten).status, 404);
});
check('Upload: Übersicht ohne Spread auch bei 150.000 Zeilen', () => {
  const zeilen = Array.from({ length: 150000 }, (_, i) => [String(i), 'x']);
  const m = uploads._test.vermesse([{ name: 'gross', zeilen }]);
  assert.strictEqual(m.uebersicht[0].zeilen, 150000);
  assert.strictEqual(m.uebersicht[0].spalten, 2);
});
check('Abgleich-Seiten: Anker statt Position – nach dem Ausführen wird nichts übersprungen', () => {
  const alle = Array.from({ length: 120 }, (_, i) => ({ artikelnr: String(50100001 + i), felder: { A1_BEKP: '1' } }));
  const s1 = waehleSeite(alle, undefined, 50);
  assert.strictEqual(s1.seite.length, 50);
  assert.strictEqual(s1.weiter, '50100050');
  const nachAusfuehrung = alle.slice(50); // Seite 1 ausgeführt: diese Artikel haben keine Unterschiede mehr
  const s2 = waehleSeite(nachAusfuehrung, s1.weiter, 50);
  assert.strictEqual(s2.seite[0].artikelnr, '50100051');
  const s3 = waehleSeite(nachAusfuehrung.slice(50), s2.weiter, 50);
  assert.strictEqual(s3.seite.length, 20);
  assert.strictEqual(s3.weiter, null);
  // Ohne Ausführung blättern geht genauso
  assert.strictEqual(waehleSeite(alle, s1.weiter, 50).seite[0].artikelnr, '50100051');
  // Leere Seite trotz Unterschieden davor wird erkannt
  const leer = waehleSeite(alle.slice(0, 3), '50100090', 50);
  assert.strictEqual(leer.seite.length, 0);
  assert.strictEqual(leer.davor, 3);
});
check('Abgleich: Feldauswahl einer Ausführung nimmt alle drei mit', () => {
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  liste[0].A1_AUS1 = 'Altholz'; liste[0].A1_AUS2 = 'bunt'; // vertauscht gepflegt
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: stammTab }).datensaetze, artikelListe: liste, felder: ['A1_AUS2'] });
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.deepStrictEqual(a41.felder, { A1_AUS1: 'bunt', A1_AUS2: 'Altholz' });
});
check('Abgleich: Ausstattung bräuchte die Zusatzinformation, die nicht gewählt ist – Ausführungen bleiben', () => {
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  liste[0].A1_AUS1 = 'Altholz'; liste[0].A1_AUS2 = 'bunt'; liste[0].A1_AUS3 = '2 Schubladen';
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: stammTab }).datensaetze, artikelListe: liste, felder: ['A1_AUS3'] });
  assert.ok(!p.aenderungen.some((x) => x.artikelnr === '50100041'), JSON.stringify(p.aenderungen));
  assert.ok(p.probleme.some((x) => x.artikelnr === '50100041' && /Zusatzinformation/.test(x.fehler)));
});
check('WinMAX-Tabelle: Dezimalkomma gleich gespeichertem Wert, ungültige Zahl gemeldet', () => {
  const t = { blaetter: [{ name: 'x', zeilen: [['A1_LIEFART', 'A1_BREITE', 'A1_GEWICHT'], ['9114-98', '140,00', '36,5'], ['9103-98', '1.200', '']] }] };
  const p = planeAbgleich({ profil: P.PROFILE['winmax-tabelle'], datensaetze: P.sammleDatensaetze('winmax-tabelle', { stammdaten: t }).datensaetze, artikelListe: winmaxArtikel });
  assert.ok(!p.aenderungen.some((x) => x.artikelnr === '50100041'), JSON.stringify(p.aenderungen));
  assert.deepStrictEqual(p.probleme.map((x) => [x.artikelnr, x.feld]), [['50100042', 'A1_BREITE']]);
});
check('Abgleich: keine Lücke über Datei und WinMAX hinweg (nur Material in der Datei)', () => {
  const t = JSON.parse(JSON.stringify(stammTab));
  const z = t.blaetter[0].zeilen[1];
  z[5] = ''; // Farbe leer
  z[7] = ''; z[8] = ''; z[9] = ''; // Maße leer
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: winmaxArtikel });
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  // WinMAX: bunt | Altholz | 140x76x70 cm, Datei nur Material: nichts geht verloren, keine Lücke, Maße zuletzt
  const nachher = ['A1_AUS1', 'A1_AUS2', 'A1_AUS3'].map((f) => (a41 && f in a41.felder ? a41.felder[f] : winmaxArtikel[0][f]));
  assert.deepStrictEqual([...nachher].sort(), ['140x76x70 cm', 'Altholz', 'bunt']);
  assert.strictEqual(nachher[2], '140x76x70 cm');
  assert.ok(!p.verdraengt.has('50100041'));
  // Eine erkannte Farbe bleibt vorn: grau | Altholz | Maße bleibt unverändert
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  liste[0].A1_AUS1 = 'grau';
  const q = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: liste });
  const b41 = q.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.ok(!b41 || !['A1_AUS1', 'A1_AUS2', 'A1_AUS3'].some((f) => f in b41.felder), JSON.stringify(b41 && b41.felder));
});
check('Abgleich: Maße fehlen in der Datei – Ausführung 3 bleibt', () => {
  const t = JSON.parse(JSON.stringify(stammTab));
  const z = t.blaetter[0].zeilen[1];
  z[7] = '0,00'; z[8] = '0,00'; z[9] = '0,00';
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: winmaxArtikel });
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.ok(!a41 || !('A1_AUS3' in a41.felder), JSON.stringify(a41));
});
check('Abgleich: Ausstattung wandert in die Zusatzinformation, wenn die Ausführungen voll sind', () => {
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  liste[0].A1_AUS1 = 'Altholz'; liste[0].A1_AUS2 = 'bunt'; liste[0].A1_AUS3 = '2 Schubladen';
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: stammTab }).datensaetze, artikelListe: liste });
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.strictEqual(a41.felder.A1_AUS3, '140x76x70 cm');
  assert.strictEqual(a41.felder.A1_BEMA, 'eigene Notiz · 2 Schubladen'); // gepflegte Notiz bleibt, Ausstattung angehängt
  assert.deepStrictEqual(p.inZusatz.get('50100041'), ['2 Schubladen']);
  assert.ok(!p.verdraengt.has('50100041'));
});
check('Abgleich: Ausstattung ohne bisherige Zusatzinformation, neu formulierter Herstellertext ersetzt', () => {
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  Object.assign(liste[1], { A1_AUS1: 'Altholz, Gebrauchsspuren', A1_AUS2: 'bunt', A1_AUS3: '1 Tür, 1 Schublade', A1_BEMA: '' });
  const t = JSON.parse(JSON.stringify(stammTab));
  t.blaetter[0].zeilen[2][4] = 'Altholz mit starken Gebrauchsspuren';
  t.blaetter[0].zeilen[2][6] = ''; // Beschreibung 2 leer
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: liste });
  const a42 = p.aenderungen.find((x) => x.artikelnr === '50100042');
  assert.strictEqual(a42.felder.A1_BEMA, '1 Tür, 1 Schublade');
  assert.ok(!p.verdraengt.has('50100042')); // neu formulierter Herstellertext gilt als ersetzt, nicht als verloren
  assert.strictEqual(a42.felder.A1_AUS2, 'Altholz mit starken Gebrauchsspuren');
});
check('WinMAX-Tabelle: gewollte Ausführungen ohne Umzug in die Zusatzinformation', () => {
  const t = { blaetter: [{ name: 'x', zeilen: [['A1_LIEFART', 'A1_AUS3'], ['9114-98', '2 Schubladen']] }] };
  const p = planeAbgleich({ profil: P.PROFILE['winmax-tabelle'], datensaetze: P.sammleDatensaetze('winmax-tabelle', { stammdaten: t }).datensaetze, artikelListe: winmaxArtikel });
  assert.deepStrictEqual(p.aenderungen, [{ artikelnr: '50100041', felder: { A1_AUS3: '2 Schubladen' } }]);
  assert.strictEqual(p.inZusatz.size, 0);
});
check('Ausstattung: Erkennung ersetzter Texte und reiner Maße', () => {
  assert.ok(istErsetzt('Akazie gebeizt, geölt, Gebrauchsspuren', ['natur mit antikschwarz', 'Akazie gebeizt und geölt mit Altmetall', '80x76x40 cm']));
  assert.ok(istErsetzt('lackiertes Mangoholz,Gebrauchss.', ['lackiertes Mangoholz mit starken Gebrauchsspuren']));
  assert.ok(istErsetzt('140 x 76 x 70 cm', ['bunt']));
  assert.ok(!istErsetzt('2 Schubladen', ['bunt', 'Altholz', '140x76x70 cm']));
  assert.ok(!istErsetzt('1 Klapptür, 1 offenes Fach', ['antikbraun', 'Mangoholz', '40x67x29 cm']));
  assert.ok(istMasse('Ø 40 cm') && istMasse('140x76x70 cm') && istMasse('18x10x25,6 cm'));
  assert.ok(!istMasse('2 Schubladen') && !istMasse('25 cm Durchmesser') && !istMasse('bunt'));
});
check('Abgleich: Datei ohne Maße – Maße aus WinMAX bleiben in der letzten Ausführung', () => {
  const t = JSON.parse(JSON.stringify(stammTab));
  const z = t.blaetter[0].zeilen[1];
  z[7] = '0,00'; z[8] = '0,00'; z[9] = '0,00';
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  Object.assign(liste[0], { A1_AUS1: 'bunt', A1_AUS2: '140x76x70 cm', A1_AUS3: '' }); // Fall A der Prüfung
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: liste });
  const a41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.strictEqual(a41.felder.A1_AUS2, 'Altholz');
  assert.strictEqual(a41.felder.A1_AUS3, '140x76x70 cm');
  assert.ok(!p.verdraengt.has('50100041'));
  // Fall B: nur Farbe in der Datei, Maße in WinMAX in Ausführung 1
  z[4] = '';
  Object.assign(liste[0], { A1_AUS1: '140x76x70 cm', A1_AUS2: '', A1_AUS3: '' });
  const q = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: t }).datensaetze, artikelListe: liste });
  const b41 = q.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.strictEqual(b41.felder.A1_AUS1, 'bunt');
  assert.strictEqual(b41.felder.A1_AUS2, '140x76x70 cm');
  assert.ok(!('A1_AUS3' in b41.felder));
});
check('Abgleich: neu formulierte Maße und Farben gelten nicht als verloren', () => {
  const liste = JSON.parse(JSON.stringify(winmaxArtikel));
  liste[0].A1_AUS3 = '140x76x70cm'; // ohne Leerzeichen
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: stammTab }).datensaetze, artikelListe: liste });
  assert.ok(!p.verdraengt.has('50100041'));
  assert.ok(!p.inZusatz.has('50100041'));
});
check('Toleranter Vergleich: Kalkulationsfehler ohne Feldbezug hält nur die Preisfelder zurück', () => {
  const { intern } = require('../src/artikelTools');
  const artikel = {
    A1_NR: '50100777', A1_LIEFNR: '5010', A1_BARCODE: '', A1_BEKP: '100.00000', A1_NEKP: '100.00000', A1_NNEKP: '100.00000', A1_VKP1: '200.00000',
    A1_RAB1: '0.00000', A1_SKTO: '0.00000', A1_BEZEICHNUNG: 'Test',
    TEILE: { '50100777001': { A2_KZ: '2', A2_BEKP: '100.00000', A2_MENGE: '1.00000', A2_VKP1: '200.00000', A2_NNEKP: '100.00000' } },
  };
  const v = intern.vergleicheTolerant(artikel, { felder: { A1_BARCODE: '4012345678901', A1_BEKP: '120' } }, null);
  assert.deepStrictEqual(v.fehler, [], JSON.stringify(v.fehler));
  assert.deepStrictEqual(v.diffs.map((d) => d.feld), ['A1_BARCODE']);
  assert.deepStrictEqual(v.zurueckgehalten.map((z) => z.feld), ['A1_BEKP']);
});
check('Abgleich: nicht lesbare Preiszeilen zählen nicht als "nur in WinMAX"', () => {
  const p = plane({ ohneWert: ['01234-56'] });
  assert.ok(!p.nurInWinmax.some((a) => a.A1_NR === '50100099'), JSON.stringify(p.nurInWinmax.map((a) => a.A1_NR)));
  assert.ok(plane().nurInWinmax.some((a) => a.A1_NR === '50100099'));
});
check('Abgleich: gepflegter Modellname bleibt', () => {
  const a41 = plane().aenderungen.find((x) => x.artikelnr === '50100041');
  const t = JSON.parse(JSON.stringify(winmaxArtikel));
  t[0].A1_MODELL = 'Tom Tailor';
  t[0].A1_INTMODELL = 'Eigener Name';
  const p = planeAbgleich({ profil: P.PROFILE['sit-familie'], datensaetze: P.sammleDatensaetze('sit-familie', { stammdaten: stammTab, preisliste: preisTab }).datensaetze, artikelListe: t });
  const b41 = p.aenderungen.find((x) => x.artikelnr === '50100041');
  assert.ok(!('A1_MODELL' in b41.felder) && !('A1_INTMODELL' in b41.felder));
  assert.ok(a41);
});

console.log(`${ok} Tests ok${process.exitCode ? ' – mit FEHLERN' : ''}`);
