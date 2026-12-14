// Tests für Phase B: verlustfreie, kurze Vorschau und Warengruppen-Regeln. Aufruf: node test/phaseB.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
const assert = require('assert');
const f = require('../src/vorschauFormat');
const regeln = require('../src/artikelRegeln');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.stack || e.message}`); process.exitCode = 1; }
}
const d = (feld, alt, neu, mehr = {}) => ({ teil: null, feld, alt, neu, dezimal: false, preisrelevant: false, ...mehr });
const e = (nr, diffs, mehr = {}) => ({ artikelnr: nr, bezeichnung: 'X', diffs, hinweise: [], regeln: { behoben: [], neu: [], bleiben: 0 }, ...mehr });

// Verlustfrei: jede Änderung taucht in Tabelle oder Gruppe auf
check('Gruppieren ab 3 gleichen Änderungen, alle Nummern genannt', () => {
  const r = f.formatiereAenderungen(['1', '2', '3'].map((nr) => e(nr, [d('A1_URSPRUNGSLAND', '', 'IN'), d('A1_AUS1', `alt${nr}`, 'bunt')])));
  assert.strictEqual(r.gleiche_aenderungen.length, 1);
  assert.match(r.gleiche_aenderungen[0], /bei 3 Artikeln: 1, 2, 3/);
  assert.strictEqual(r.aenderungen.length, 3); // AUS1 hat unterschiedliche Altwerte -> einzeln
});
check('Unter 3 gleichen Änderungen: einzeln', () => {
  const r = f.formatiereAenderungen(['1', '2'].map((nr) => e(nr, [d('A1_URSPRUNGSLAND', '', 'IN')])));
  assert.strictEqual(r.gleiche_aenderungen.length, 0);
  assert.strictEqual(r.aenderungen.length, 2);
});
check('Preise, EAN, Kennzeichen nie gruppiert', () => {
  const r = f.formatiereAenderungen(['1', '2', '3'].map((nr) => e(nr, [d('A1_VKP1', '100', '120', { preisrelevant: true }), d('A1_TPR1', '01', '03', { preisrelevant: false })])));
  assert.strictEqual(r.gleiche_aenderungen.length, 0);
  assert.strictEqual(r.aenderungen.length, 6);
  assert.ok(r.aenderungen.some((z) => z.includes('[Preis]')));
});
check('Anzahl Zeilen + Gruppenmitglieder = Anzahl Diffs (nichts verloren)', () => {
  const liste = Array.from({ length: 28 }, (_, i) => e(String(100 + i), [
    d('A1_URSPRUNGSLAND', '', 'IN'), d('A1_WARENNUMMER', '', '94036010'), d('A1_AUS1', 'alt', 'bunt'),
    d('A1_AUS3', `${i} cm`, `${i}x1x1 cm`), d('A1_BREITE', '', String(i + 50), { dezimal: true }),
  ]));
  const r = f.formatiereAenderungen(liste);
  const inGruppen = r.gleiche_aenderungen.reduce((n, g) => n + Number(g.match(/bei (\d+) Artikeln/)[1]), 0);
  assert.strictEqual(r.aenderungen.length + inGruppen, 28 * 5);
  const laenge = JSON.stringify(r).length;
  assert.ok(laenge < 12000, `zu lang: ${laenge}`);
});
check('Lange Werte werden nicht abgeschnitten', () => {
  const lang = 'x'.repeat(300);
  const r = f.formatiereAenderungen([e('1', [d('A1_BEMA', '', lang)])]);
  assert.ok(r.aenderungen[0].includes(lang));
});

// Auffällig
check('Auffällig: Feld geleert, EAN überschrieben, Warengruppe, Webshop', () => {
  const r = f.formatiereAenderungen([e('1', [
    d('A1_BEMA', 'Text', ''), d('A1_BARCODE', '4055452053193', '4055195916908'), d('A1_WGRNR', '6040', '2010'), d('A1_WEBSPERRE', '1', '0'),
  ])]);
  assert.strictEqual(r.auffaellig.length, 4);
  assert.ok(r.auffaellig.some((a) => /NICHT mehr angezeigt/.test(a)));
});
check('Auffällig: Artikelart gewechselt, Bereinigung nicht', () => {
  assert.ok(f.artikelartGewechselt('Kommode', 'Highboard'));
  assert.ok(!f.artikelartGewechselt('Wandregal-Set, 3-teilig', 'Wandregal-Set'));
  assert.ok(!f.artikelartGewechselt('', 'Tisch'));
  assert.ok(!f.artikelartGewechselt('Stühle', 'Stuhl'));
  assert.ok(!f.artikelartGewechselt('Komode', 'Kommode'));
  assert.ok(!f.artikelartGewechselt('Esstisch', 'Tisch'));
  assert.ok(f.artikelartGewechselt('Tisch', 'Couchtisch'));
});
check('Auffällig: Maß über 20 % anders, leer -> Wert nicht', () => {
  assert.deepStrictEqual(f.auffaelligGruende(d('A1_VOLUMEN', '0.24000', '0.43', { dezimal: true })), ['Abweichung 79 %']);
  assert.deepStrictEqual(f.auffaelligGruende(d('A1_BREITE', '', '95', { dezimal: true })), []);
  assert.deepStrictEqual(f.auffaelligGruende(d('A1_BREITE', '100.00000', '110', { dezimal: true })), []);
});
check('Auffällig: Zahlenfeld 0 -> leer gilt nicht als geleert', () => {
  assert.deepStrictEqual(f.auffaelligGruende(d('A1_BREITE', '0.00000', '', { dezimal: true })), []);
});
check('Volumen-Plausibilität', () => {
  assert.match(f.volumenBefund({ A1_VOLUMEN: '0.43', A1_BREITE: '45', A1_HOEHE: '50', A1_TIEFE: '45' }), /größer als/);
  assert.strictEqual(f.volumenBefund({ A1_VOLUMEN: '0.58', A1_BREITE: '140', A1_HOEHE: '80', A1_TIEFE: '40' }), null);
  assert.strictEqual(f.volumenBefund({ A1_VOLUMEN: '0.22', A1_BREITE: '140', A1_HOEHE: '76', A1_TIEFE: '70' }), null);
  assert.strictEqual(f.volumenBefund({ A1_VOLUMEN: '0.02', A1_BREITE: '50', A1_HOEHE: '70', A1_TIEFE: '2' }), null); // flacher Artikel
  assert.match(f.volumenBefund({ A1_VOLUMEN: '0.5', A1_BREITE: '1400', A1_HOEHE: '760', A1_TIEFE: '700' }), /Millimeter/);
});
check('Volumen nur prüfen, wenn Maße/Volumen geändert werden', () => {
  const nachher = { A1_VOLUMEN: '0.43', A1_BREITE: '45', A1_HOEHE: '50', A1_TIEFE: '45' };
  assert.strictEqual(f.formatiereAenderungen([e('1', [d('A1_AUS1', 'a', 'b')], { nachher })]).auffaellig.length, 0);
  assert.strictEqual(f.formatiereAenderungen([e('1', [d('A1_VOLUMEN', '0.43000', '0.44', { dezimal: true })], { nachher })]).auffaellig.length, 1);
});
check('Preisrelevante Felder nie gruppiert (Provision)', () => {
  const r = f.formatiereAenderungen(['1', '2', '3'].map((nr) => e(nr, [d('A1_VPROV', '2.00000', '3', { preisrelevant: true, dezimal: true })])));
  assert.strictEqual(r.gleiche_aenderungen.length, 0);
  assert.ok(r.aenderungen.every((z) => z.includes('[Preis]')));
});
check('Teile: EAN überschrieben, geleert, Maß x10 sind auffällig', () => {
  assert.deepStrictEqual(f.auffaelligGruende(d('A2_BARCODE', '4055452053193', '4055195916908', { teil: '7' })), ['EAN wird überschrieben']);
  assert.deepStrictEqual(f.auffaelligGruende(d('A2_LIEFART', 'ABC', '', { teil: '7' })), ['Feld wird geleert']);
  assert.deepStrictEqual(f.auffaelligGruende(d('A2_BREITE', '120', '1200', { teil: '7', dezimal: true })), ['Abweichung 900 %']);
});
check('Preise: auf 0, Faktor 5, Netto <= 0', () => {
  assert.deepStrictEqual(f.auffaelligGruende(d('A1_VKP1', '899.00000', '0', { dezimal: true, preisrelevant: true })).includes('wird auf 0 gesetzt'), true);
  assert.ok(f.auffaelligGruende(d('A1_VKP1', '899.00000', '8990', { dezimal: true })).some((g) => /Faktor 5/.test(g)));
  assert.ok(f.auffaelligGruende(d('A1_NEKP', '90.00000', '-5', { dezimal: true, berechnet: true })).some((g) => /0 oder negativ/.test(g)));
});
check('Wichtige Hinweise stehen auch in auffaellig', () => {
  const r = f.formatiereAenderungen([e('1', [d('A1_AUS1', 'a', 'b')], { hinweise: ['ACHTUNG: hängt', 'Bisherige Werte passen nicht zur Kalkulation', 'sonstiges'] })]);
  assert.strictEqual(r.auffaellig.length, 2);
});
check('Neue Regelbefunde und Kalkulationshinweise sind auffällig, gleiche Hinweise zusammengefasst', () => {
  const r = f.formatiereAenderungen([
    e('1', [d('A1_AUS1', 'a', 'b')], { hinweise: ['Kalkulation VKP 1: ergibt KAA 150', 'gleich'], regeln: { behoben: ['A1_AUS1: Farbe'], neu: ['A1_AUS2: Maße'], bleiben: 2 } }),
    e('2', [d('A1_AUS1', 'a', 'c')], { hinweise: ['gleich'], regeln: { behoben: ['A1_AUS1: Farbe'], neu: [], bleiben: 1 } }),
  ]);
  assert.strictEqual(r.auffaellig.length, 2);
  assert.ok(r.hinweise.includes('gleich (alle Artikel)'));
  assert.deepStrictEqual(r.pflegeregeln.behoben, { 'A1_AUS1: Farbe': 2 });
  assert.strictEqual(r.pflegeregeln.bleiben, 3);
});

// Neuanlage
check('Neuanlage: gemeinsame Felder einmal, Preise/Kennungen je Artikel', () => {
  const art = (nr, liefart, vkp) => ({
    nr, vorlage: null, fehler: [], hinweise: [], regelbefunde: [],
    felder: {
      A1_LIEFNR: { wert: '5010', quelle: 'neu', preisrelevant: false },
      A1_WGRNR: { wert: '5010', quelle: 'neu', preisrelevant: false },
      A1_RAB1: { wert: '26.5', quelle: 'Lieferant', preisrelevant: true },
      A1_LIEFART: { wert: liefart, quelle: 'neu', preisrelevant: false },
      A1_VKP1: { wert: vkp, quelle: 'neu', preisrelevant: true },
    },
  });
  const r = f.formatiereNeuanlagen([art(1, '09114-98', '999'), art(2, '09103-98', '999')]);
  assert.deepStrictEqual(r.gemeinsame_felder.length, 3); // LIEFNR, WGRNR, RAB1
  assert.strictEqual(r.artikel[0].felder.length, 2); // LIEFART, VKP1 je Artikel (auch bei gleichem VKP)
  assert.ok(r.artikel[0].felder[1].includes('[Preis]'));
});
check('Neuanlage: ein Artikel ohne gemeinsame Felder', () => {
  const r = f.formatiereNeuanlagen([{ nr: 1, felder: { A1_LIEFNR: { wert: '1', quelle: 'neu' } } }]);
  assert.strictEqual(r.gemeinsame_felder, undefined);
  assert.strictEqual(r.artikel[0].felder.length, 1);
});

// Warengruppen
const wgr = (bez, w) => regeln.pruefeArtikel({ A1_BEZEICHNUNG: bez, A1_WGRNR: w, A1_LIEFART: 'x9', A1_VKP1: '1', A1_ZEIT: '10' }).filter((b) => b.feld === 'A1_WGRNR');
check('Warengruppe: ungültig', () => assert.ok(wgr('Tisch', '5020').some((b) => b.art === 'Verstoß' && /ungültig/.test(b.regel))));
check('Warengruppe: Möbel in 9000er = Verstoß', () => assert.ok(wgr('Couchtisch', '9013').some((b) => b.art === 'Verstoß' && b.vorschlag === '6010')));
check('Warengruppe: abweichend = Hinweis mit Vorschlag', () => {
  const b = wgr('Highboard', '6040');
  assert.strictEqual(b.length, 1);
  assert.strictEqual(b[0].art, 'Hinweis');
  assert.strictEqual(b[0].vorschlag, '2010');
});
check('Warengruppe: passend = kein Befund', () => assert.strictEqual(wgr('Sideboard', '2010').length, 0));
check('Warengruppe: unbekannte Artikelart = kein Befund', () => assert.strictEqual(wgr('Carport', '8999').length, 0));
check('Warengruppe: Grundwort statt Teilwort', () => {
  assert.strictEqual(regeln.erwarteteWarengruppe('Bettlaken').wgr, '9011');
  assert.strictEqual(regeln.erwarteteWarengruppe('Stuhlhusse').wgr, '9011');
  assert.strictEqual(regeln.erwarteteWarengruppe('Bankauflage'), null);
  assert.strictEqual(regeln.erwarteteWarengruppe('Kuechenwagen').wgr, '2030');
  assert.strictEqual(regeln.erwarteteWarengruppe('Wandregal-Set').wgr, '6040');
  assert.strictEqual(regeln.erwarteteWarengruppe('Sideboard Riverboat').wgr, '2010');
  assert.strictEqual(regeln.erwarteteWarengruppe('Barstuhl').wgr, '5080');
  assert.strictEqual(wgr('Bettlaken', '9011').length, 0);
});
check('Warengruppe: Möbelwort in 9003/9011 nur Hinweis', () => {
  const b = wgr('Tisch', '9011');
  assert.ok(b.length === 1 && b[0].art === 'Hinweis');
});
check('Regelbefund-ID ohne Werte', () => {
  const ids = (vkp2) => regeln.pruefeArtikel({ A1_BEZEICHNUNG: 'Tisch', A1_VKP1: '100', A1_VKP2: vkp2, A1_LIEFART: 'x1', A1_ZEIT: '1', A1_WGRNR: '5010' }).map((b) => b.id);
  assert.deepStrictEqual(ids('90'), ids('80'));
});
check('Warengruppe: längster Begriff gewinnt', () => {
  assert.strictEqual(regeln.erwarteteWarengruppe('Couchtischtruhe').wgr, '6010');
  assert.strictEqual(regeln.erwarteteWarengruppe('Schuhschrank').wgr, '6060');
  assert.strictEqual(regeln.erwarteteWarengruppe('Tischdecke').wgr, '9011');
  assert.strictEqual(regeln.erwarteteWarengruppe('Badezimmer-Hochschrank').wgr, '3070');
  assert.strictEqual(regeln.erwarteteWarengruppe('Outdoor-Sessel').wgr, '4040');
});
check('Regeltext enthält die Warengruppen-Zuordnung', () => {
  assert.match(regeln.REGELN_TEXT, /## 6\. Warengruppe/);
  assert.match(regeln.REGELN_TEXT, /2010 Wohnwand: .*highboard/);
  assert.ok(!regeln.REGELN_TEXT.includes('${'));
});

console.log(`${ok} Tests ok${process.exitCode ? ' – mit FEHLERN' : ''}`);

// Aufrücken der Ausführungen
const aus = (a) => regeln.pruefeArtikel({ A1_LIEFART: 'x1', A1_VKP1: '1', A1_ZEIT: '1', A1_BEZEICHNUNG: 'Tisch', A1_WGRNR: '5010', ...a }).filter((b) => /^A1_AUS/.test(b.feld));
check('Aufrücken: Ausführung 2 leer, 3 gefüllt = Verstoß mit Vorschlag', () => {
  const b = aus({ A1_AUS1: 'bunt', A1_AUS2: '', A1_AUS3: '140x76x70 cm' });
  assert.strictEqual(b.length, 1);
  assert.strictEqual(b[0].feld, 'A1_AUS2');
  assert.strictEqual(b[0].vorschlag, 'A1_AUS1="bunt", A1_AUS2="140x76x70 cm", A1_AUS3=leer');
});
check('Aufrücken: Maße in Ausführung 2 bei leerer 3 sind richtig', () => {
  assert.deepStrictEqual(aus({ A1_AUS1: 'bunt', A1_AUS2: '140x76x70 cm', A1_AUS3: '' }), []);
});
check('Aufrücken: Schreibweise der Maße gilt auch in Ausführung 2', () => {
  const b = aus({ A1_AUS1: 'bunt', A1_AUS2: '140x76x70cm', A1_AUS3: '' });
  assert.ok(b.length === 1 && b[0].feld === 'A1_AUS2' && /Schreibweise/.test(b[0].regel));
});
check('Aufrücken: Maße in 2 und Merkmal in 3 = vertauscht', () => {
  assert.ok(aus({ A1_AUS1: 'bunt', A1_AUS2: '140x76x70 cm', A1_AUS3: 'rund' }).some((b) => b.feld === 'A1_AUS2'));
});
check('Aufrücken: Breite/Höhe/Tiefe gepflegt, Ausführungen 2 und 3 leer -> Hinweis für Ausführung 2', () => {
  const b = aus({ A1_AUS1: 'bunt', A1_AUS2: '', A1_AUS3: '', A1_BREITE: '140', A1_HOEHE: '76', A1_TIEFE: '70' });
  assert.ok(b.length === 1 && b[0].feld === 'A1_AUS2' && b[0].vorschlag === '140x76x70 cm');
});
check('Aufrücken: aufgerückte Maße gegen Breite/Höhe/Tiefe geprüft', () => {
  const b = aus({ A1_AUS1: 'bunt', A1_AUS2: '76x140x70 cm', A1_AUS3: '', A1_BREITE: '140', A1_HOEHE: '76', A1_TIEFE: '70' });
  assert.ok(b.some((x) => x.feld === 'A1_AUS2' && /passen nicht/.test(x.regel)));
});
console.log(`${ok} Tests ok (mit Aufrücken)${process.exitCode ? ' – mit FEHLERN' : ''}`);
check('Aufrücken bis Ausführung 1: nur Maße -> Ausführung 1', () => {
  assert.deepStrictEqual(aus({ A1_AUS1: '140x76x70 cm', A1_AUS2: '', A1_AUS3: '' }), []);
  const b = aus({ A1_AUS1: '', A1_AUS2: '', A1_AUS3: '140x76x70 cm' });
  assert.ok(b.length === 1 && b[0].feld === 'A1_AUS1' && /A1_AUS1="140x76x70 cm"/.test(b[0].vorschlag));
});
check('Aufrücken bis Ausführung 1: Merkmal und Maße ohne Farbe', () => {
  assert.deepStrictEqual(aus({ A1_AUS1: 'rund', A1_AUS2: '140x76x70 cm', A1_AUS3: '' }), []);
  assert.ok(aus({ A1_AUS1: '140x76x70 cm', A1_AUS2: 'rund', A1_AUS3: '' }).some((b) => /letzte gefüllte/.test(b.regel)));
});
check('Profil: Farbe/Material fehlen -> Maße rücken nach vorn, Rest wird geleert', () => {
  const P = require('../src/profile');
  const w = (o) => ({ wert: (k) => o[k] || '' });
  const masse = { 'Breite Aufbaumaß': '140,00', 'Höhe Aufbaumaß': '76,00', 'Tiefe Aufbaumaß': '70,00', Artikel: 'Tisch' };
  const f1 = P.PROFILE['sit-familie'].felder({ stamm: w({ ...masse }) });
  assert.deepStrictEqual([f1.A1_AUS1.wert, f1.A1_AUS2.regel, f1.A1_AUS3.regel], ['140x76x70 cm', 'leeren', 'leeren']);
  const f2 = P.PROFILE['sit-familie'].felder({ stamm: w({ ...masse, Farbe: 'bunt' }) });
  assert.deepStrictEqual([f2.A1_AUS1.wert, f2.A1_AUS2.wert, f2.A1_AUS3.regel], ['bunt', '140x76x70 cm', 'leeren']);
  const f3 = P.PROFILE['sit-familie'].felder({ stamm: w({ ...masse, Farbe: 'bunt', Material: 'Altholz' }) });
  assert.deepStrictEqual([f3.A1_AUS1.wert, f3.A1_AUS2.wert, f3.A1_AUS3.wert], ['bunt', 'Altholz', '140x76x70 cm']);
});
console.log(`${ok} Tests ok (Aufrücken bis Ausführung 1)${process.exitCode ? ' – mit FEHLERN' : ''}`);

// Befunde der Prüfung der Zusammenlegung
check('Warengruppe: Verbindungswörter ("mit", "inkl.") – Hauptartikel zählt', () => {
  assert.strictEqual(regeln.erwarteteWarengruppe('Relaxsessel mit Hocker').wgr, '4040');
  assert.strictEqual(regeln.erwarteteWarengruppe('Polsterbett inkl. Lattenrost').wgr, '7020');
  assert.strictEqual(regeln.erwarteteWarengruppe('Sitzbank mit Kissen').wgr, '5010');
  assert.strictEqual(regeln.erwarteteWarengruppe('Kleiderschrank mit Spiegel').wgr, '1040');
});
check('Artikelart: gleiche Gruppe, anderer Begriff = gewechselt', () => {
  assert.ok(f.artikelartGewechselt('Tisch', 'Stuhl'));
  assert.ok(!f.artikelartGewechselt('Esstisch', 'Tisch'));
});
check('Sperre: Erfolgszeile desselben Vorgangs hebt die eigene Sperre nicht auf', () => {
  const vg = require('../src/vorgang');
  const t = new Date().toISOString();
  const z = [
    { zeit: t, artikelnr: '9', aktion: 'teile_anlegen', status: 'wartet (Sperre, Kopf)', sperre: true, vorgang: 'V1' },
    { zeit: t, artikelnr: '9', aktion: 'teile_anlegen', status: 'angelegt mit Abweichungen', vorgang: 'V1' },
  ];
  assert.ok(vg.offeneSperren(['9'], { zeilen: z }).has('9'));
  assert.ok(!vg.offeneSperren(['9'], { zeilen: [...z, { zeit: t, artikelnr: '9', status: 'gespeichert', vorgang: 'V2' }] }).has('9'));
});
console.log(`${ok} Tests ok (Prüfung Zusammenlegung)${process.exitCode ? ' – mit FEHLERN' : ''}`);
