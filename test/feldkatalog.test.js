// Tests Feldkatalog-Prüfung und Kalkulationsvorschlag (ohne WinMAX-Zugriff). Aufruf: node test/feldkatalog.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
const assert = require('assert');
const fk = require('../src/feldkatalog');
const { _test: st } = require('../src/stammTools');
const { _test: at } = require('../src/artikelTools');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.message}`); process.exitCode = 1; }
}

// Katalog wie ihn WinMAX liefert (Auszug, Formate wie im Live-Abruf)
const L = fk._test.listeAusAntwort;
const feld = (name, anzeige, typ, laenge, extra = {}) => [name, {
  name, tabelle: name.startsWith('A2_') ? 'FART_2' : 'FART_1', anzeige, laenge, typ, liste: null, aenderbar: true, pflicht: false,
  formel: null, lieferantFeld: null, beschreibung: null, standard: null, ...extra,
}];
const kat = {
  felder: new Map([
    feld('A1_BEZEICHNUNG', 'Bezeichnung', 'VARCHAR', 50),
    feld('A1_TPR1', 'Preistext-1', 'CHAR', 2, { liste: 'PREISTEXTE' }),
    feld('A1_MWST', 'MwSt', 'INTEGER', 4, { liste: 'STEUER' }),
    feld('A1_BST', 'Artikelkennzeichen', 'CHAR', 1, { liste: 'ARTIKELKENNZEICHEN' }),
    feld('A1_LIEFNR', 'Lieferanten Nummer', 'VARCHAR', 7, { liste: 'LIEFERANTEN', aenderbar: false, pflicht: true }),
    feld('A1_WGRNR', 'Warengruppe', 'VARCHAR', 6, { liste: 'WARENGRUPPEN', pflicht: true }),
    feld('A1_VKP1', 'Verkaufspreis-1', 'NUMERIC(18,5)', 8),
    feld('A1_RAB1', 'Rabatt-1', 'NUMERIC(18,5)', 8, { lieferantFeld: 'L1_RAB1' }),
    feld('A1_SKTO', 'Skonto', 'NUMERIC(18,5)', 8, { lieferantFeld: 'L1_SKTO' }),
    feld('A1_ZEIT', 'Lieferzeit', 'SMALLINT', 2, { lieferantFeld: 'L1_ZEIT' }),
    feld('A1_KAA1', 'KAA-1', 'NUMERIC(18,5)', 8, { lieferantFeld: 'L1_1KAA' }),
    feld('A2_MODELL', 'Modell', 'VARCHAR', 50, { pflicht: true }),
  ]),
  meta: new Map([['A1_AUS1', { typ: 'VARCHAR', laenge: 50, scale: 0 }], ['A1_STATMODELL', { typ: 'SHORT', laenge: 2, scale: 0 }]]),
  listen: {
    PREISTEXTE: L('PREISTEXTE', [{ TX_NR: '01', TX_TEXT: 'Listenpreis' }, { TX_NR: '03', TX_TEXT: 'Musterhaus \r\nAbhol-/Tiefpreis' }]),
    STEUER: L('STEUER', [{ ST_NR: 1, ST_MWST: '19.0000' }, { ST_NR: 2, ST_MWST: '7.0000' }]),
    ARTIKELKENNZEICHEN: L('ARTIKELKENNZEICHEN', { 1: 'Bestellen', 9: 'Auslauf', L: 'Löschen', S: 'Sperren' }),
    TEILEMERKER: L('TEILEMERKER', { 0: 'Standard', 1: 'Zusatz', 8: 'Auslauf Std', L: 'Löschen' }),
    LIEFERANTEN: L('LIEFERANTEN', [{ L1_NR: '9999', L1_NAM1: 'Musterhaus', L1_NAM2: null }]),
    WARENGRUPPEN: L('WARENGRUPPEN', [{ W1_NR: '8999', W1_HAUPT: 'diverse', W1_NEBEN: null }]),
    PREISSCHILDER: L('PREISSCHILDER', [['A4_Schild'], ['FASO_ROT']]),
  },
  geladen: new Date(),
};
const p = (feldname, wert, opt) => fk.pruefeWert(kat, feldname, wert, opt).fehler;

check('Listen: Preistext ohne Zeilenumbruch', () => assert.strictEqual(kat.listen.PREISTEXTE.get('03'), 'Musterhaus Abhol-/Tiefpreis'));
check('Listen: Steuer', () => assert.strictEqual(kat.listen.STEUER.get('1'), '19 %'));
check('Listen: Layouts', () => assert.ok(kat.listen.PREISSCHILDER.has('FASO_ROT')));
check('gültiger Preistext', () => assert.deepStrictEqual(p('A1_TPR1', '03'), []));
check('Preistext einstellig → Hinweis auf 03', () => assert.match(p('A1_TPR1', '3')[0], /vermutlich "03"/));
check('unbekannter Preistext', () => assert.match(p('A1_TPR1', '99')[0], /kein gültiger Wert.*01 = Listenpreis/));
check('MwSt-Schlüssel als Zahl', () => assert.deepStrictEqual(p('A1_MWST', '2'), []));
check('MwSt-Schlüssel ungültig', () => assert.ok(p('A1_MWST', '9').length));
check('MwSt keine Kommazahl', () => assert.match(p('A1_MWST', '1.5').join(), /ganze Zahlen/));
check('Kennzeichen L', () => assert.deepStrictEqual(p('A1_BST', 'L'), []));
check('Kennzeichen klein ungültig', () => assert.ok(p('A1_BST', 'l').length));
check('Lieferant nicht änderbar', () => assert.match(p('A1_LIEFNR', '9999')[0], /nicht änderbar/));
check('Lieferant beim Anlegen erlaubt', () => assert.deepStrictEqual(p('A1_LIEFNR', '9999', { anlegen: true }), []));
check('Lieferant unbekannt', () => assert.match(p('A1_LIEFNR', '1234', { anlegen: true })[0], /kein gültiger Wert/));
check('Pflichtfeld leeren', () => assert.match(p('A1_WGRNR', '')[0], /Pflichtfeld/));
check('Länge', () => assert.match(p('A1_BEZEICHNUNG', 'x'.repeat(51))[0], /höchstens 50 Zeichen \(sind 51\)/));
check('Länge über METADATA', () => assert.match(p('A1_AUS1', 'x'.repeat(60))[0], /höchstens 50/));
check('Ganzzahl über METADATA', () => assert.ok(p('A1_STATMODELL', 'abc').length));
check('Lieferzeit Ganzzahl', () => assert.ok(p('A1_ZEIT', '4 Wochen').length));
check('Zahl ohne Längenprüfung', () => assert.deepStrictEqual(p('A1_VKP1', '123456789.12345'), []));
check('unbekanntes Feld: keine Prüfung', () => assert.deepStrictEqual(p('A1_GIBTSNICHT', 'x'), []));
check('ohne Katalog: keine Prüfung', () => assert.deepStrictEqual(fk.pruefeWert(null, 'A1_TPR1', 'xx').fehler, []));
check('Anzeigename', () => assert.strictEqual(fk.anzeigeName(kat, 'A1_TPR1'), 'Preistext-1'));

// Lieferanten-Vorgaben
const lief = { L1_NR: '9999', L1_RAB1: '10.00000', L1_SKTO: null, L1_ZEIT: '14', L1_1KAA: '200.00000', L1_2KAA: null };
check('Vorgaben ohne KAA und ohne leere', () => assert.deepStrictEqual(fk.lieferantenVorgaben(kat, lief).vorgaben, { A1_RAB1: '10.00000', A1_ZEIT: '14' }));
check('Lieferanten-KAA', () => assert.deepStrictEqual(fk.lieferantenKaa(lief), { 1: 200 }));
const lief2 = { L1_RAB1: '26.5', L1_SKTO: '5', L1_ZEIT: '30' };
check('Konditionen als Block: eigene Rabatte -> kein Skonto vom Lieferanten', () => {
  const r = fk.lieferantenVorgaben(kat, lief2, { A1_RAB1: '30' }, false);
  assert.deepStrictEqual([r.vorgaben, r.nichtUebernommen], [{ A1_ZEIT: '30' }, { A1_SKTO: '5' }]);
});
check('Konditionen als Block: Vorlage -> keine Konditionen vom Lieferanten', () => {
  const r = fk.lieferantenVorgaben(kat, lief2, {}, true);
  assert.deepStrictEqual(Object.keys(r.vorgaben), ['A1_ZEIT']);
  assert.deepStrictEqual(Object.keys(r.nichtUebernommen).sort(), ['A1_RAB1', 'A1_SKTO']);
});
check('Konditionen als Block: leere eigene Rabatte zählen nicht', () => {
  assert.deepStrictEqual(Object.keys(fk.lieferantenVorgaben(kat, lief2, { A1_RAB1: '0.00000' }, false).vorgaben).sort(), ['A1_SKTO', 'A1_ZEIT']);
});
check('vorhandene Einzelfelder bleiben', () => assert.deepStrictEqual(fk.lieferantenVorgaben(kat, lief2, { A1_ZEIT: '10' }, false).vorgaben.A1_ZEIT, undefined));

// Wertelisten mit unerwarteter Form
check('Liste: Fehlerobjekt', () => assert.throws(() => L('PREISTEXTE', { ERROR: 'x' })));
check('Liste: Objektliste mit ERROR', () => assert.throws(() => L('ARTIKELKENNZEICHEN', { ERROR: 'x' })));
check('Liste: leer', () => assert.throws(() => L('STEUER', [])));
check('Liste: null-Einträge übersprungen', () => assert.strictEqual(L('FILIALEN', [null, { F2_NR: '01', F2_NAM1: 'Haus' }]).size, 1));
check('Katalog-Hinweis', () => {
  assert.match(fk.katalogHinweis(null), /nicht erreichbar/);
  assert.match(fk.katalogHinweis({ fehlend: ['PREISTEXTE'] }), /PREISTEXTE/);
  assert.strictEqual(fk.katalogHinweis({ fehlend: [] }), undefined);
});

// Eingaben im Kalkulationsvorschlag
check('Eingabe: Tausenderpunkt mehrdeutig', () => assert.throws(() => st.eingabeZahl('1.169', 'bekp'), /mehrdeutig/));
check('Eingabe: 1.169,00', () => assert.strictEqual(st.eingabeZahl('1.169,00', 'bekp'), 1169));
check('Eingabe: Prozentzeichen', () => assert.strictEqual(st.eingabeZahl('10 %', 'rabatt', 100), 10));
check('Eingabe: Rabatt über 100', () => assert.throws(() => st.eingabeZahl(120, 'rabatt', 100), /zwischen/));
check('Eingabe: Text', () => assert.throws(() => st.eingabeZahl('zehn', 'rabatt', 100), /keine gültige Zahl/));

// Kalkulation wie WinMAX
check('Rechnung Testartikel', () => {
  const r = st.rechne(100, [10, 5], 3, { 1: 299.93368 });
  assert.deepStrictEqual([r.nekp, r.nnekp, r.vkp.VKP1], [85.5, 82.94, 248.75]);
});

// Vorschau-Vergleich mit Katalog
const artikel = { A1_NR: '50000009', A1_LIEFNR: '9999', A1_TPR1: '01', A1_BST: '1', A1_BEZEICHNUNG: 'Testartikel', TEILE: {} };
check('vergleiche: Katalogfehler', () => {
  const v = at.vergleiche(artikel, { A1_TPR1: '99' }, {}, false, kat);
  assert.match(v.fehler.join(), /A1_TPR1 \(Preistext-1\).*kein gültiger Wert/);
});
check('vergleiche: Anzeigename im Diff', () => {
  const v = at.vergleiche(artikel, { A1_TPR1: '03' }, {}, false, kat);
  assert.deepStrictEqual([v.fehler.length, v.diffs[0].bezeichnung], [0, 'Preistext-1']);
});
check('vergleiche: ohne Katalog kein Anzeigename', () => assert.ok(!('bezeichnung' in at.vergleiche(artikel, { A1_TPR1: '03' }, {}, false, null).diffs[0])));
check('Kennzeichen-Hinweis Löschen', () => {
  const h = at.kennzeichenHinweise(kat, [{ teil: null, feld: 'A1_BST', alt: '1', neu: 'L' }]);
  assert.match(h.join(' '), /Bestellen → Löschen.*bleibt erhalten/);
});

// Liste neu laden, wenn ein Wert fehlt (neuer Lieferant) – WinMAX-Abruf hier ersetzt
(async () => {
  const winmax = require('../src/winmaxClient');
  const original = winmax.xcrLesen;
  let abrufe = 0;
  winmax.xcrLesen = async (pfad) => { abrufe++; assert.strictEqual(pfad, '/LIEFERANTEN'); return [{ L1_NR: '9999', L1_NAM1: 'Musterhaus' }, { L1_NR: '4711', L1_NAM1: 'Neu' }]; };
  try {
    const k = { ...kat, listen: { ...kat.listen }, listenStand: { LIEFERANTEN: 0 }, fehlend: [] };
    await fk.frischeListen(k, [['A1_LIEFNR', '4711']]);
    check('frische Liste: neuer Lieferant gültig', () => assert.deepStrictEqual(fk.pruefeWert(k, 'A1_LIEFNR', '4711', { anlegen: true }).fehler, []));
    await fk.frischeListen(k, [['A1_LIEFNR', '5555']]);
    check('frische Liste: höchstens einmal je Minute', () => assert.strictEqual(abrufe, 1));
  } finally {
    winmax.xcrLesen = original;
  }
  console.log(`${ok} Tests ok${process.exitCode ? ' – mit Fehlern' : ''}`);
})();
