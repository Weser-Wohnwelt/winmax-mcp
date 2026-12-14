// Tests der reinen Hilfsfunktionen (ohne WinMAX-Zugriff). Aufruf: node test/artikelTools.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
const assert = require('assert');
const { _test: t } = require('../src/artikelTools');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.message}`); process.exitCode = 1; }
}

// Zahlen
check('Komma', () => assert.strictEqual(t.normalisiereZahl('849,00'), '849.00'));
check('Tausenderpunkt + Komma', () => assert.strictEqual(t.normalisiereZahl('1.169,00'), '1169.00'));
check('Ganzzahl', () => assert.strictEqual(t.normalisiereZahl('1169'), '1169'));
check('Dezimalpunkt', () => assert.strictEqual(t.normalisiereZahl('799.5'), '799.5'));
check('number', () => assert.strictEqual(t.normalisiereZahl(849.5), '849.5'));
check('number mit 3 Nachkommastellen', () => assert.strictEqual(t.normalisiereZahl(1.169), '1.169'));
check('mehrdeutig 1.169', () => assert.throws(() => t.normalisiereZahl('1.169'), /mehrdeutig/));
check('englisch 1,169.00', () => assert.throws(() => t.normalisiereZahl('1,169.00'), /keine gültige Zahl/));
check('Tippfehler 1.16,00', () => assert.throws(() => t.normalisiereZahl('1.16,00'), /keine gültige Zahl/));
check('Text', () => assert.throws(() => t.normalisiereZahl('abc'), /keine gültige Zahl/));
check('Exponent', () => assert.throws(() => t.normalisiereZahl(1e21), /keine gültige Zahl/));
check('leer', () => assert.strictEqual(t.normalisiereZahl(''), ''));

// Feldarten
check('Preisfeld per Name', () => assert.ok(t.istDezimalfeld('A2_VKP1', '')));
check('Dezimal per WinMAX-Format', () => assert.ok(t.istDezimalfeld('A1_IRGENDWAS', '12.50000')));
check('Lief.-Art.-Nr. ist Text', () => assert.ok(!t.istDezimalfeld('A1_LIEFART', '0012345')));
check('leeres Preisfeld: 1.299 abgelehnt', () => assert.throws(() => t.normalisiere('1.299', t.istDezimalfeld('A2_VKP1', '')), /mehrdeutig/));
check('Textfeld behält Komma', () => assert.strictEqual(t.normalisiere('200,5', t.istDezimalfeld('A1_AUS3', '200')), '200,5'));

// Vergleich
check('gleich numerisch', () => assert.ok(t.gleich('799.00000', '799', true)));
check('führende Null bei Text ist Änderung', () => assert.ok(!t.gleich('004711', '04711', false)));
check('EAN mit Null ist Änderung', () => assert.ok(!t.gleich('04003994155486', '4003994155486')));
check('CHAR-Auffüllung egal', () => assert.ok(t.gleich('01 ', '01')));

// WinMAX-Verhalten
check('Apostroph entfernt', () => assert.strictEqual(t.wieWinmaxSpeichert("Bett 'Lena'"), 'Bett Lena'));
check('Typografische Zeichen', () => assert.strictEqual(t.wieWinmaxSpeichert('„A“ – B'), '"A" - B'));
check('Euro-Zeichen ist Fehler', () => assert.strictEqual(t.zeichenProbleme('99 €').fehler.length, 1));
check('Umlaute sind ok', () => assert.strictEqual(t.zeichenProbleme('Größe Äpfel ß').fehler.length, 0));

// vergleiche()
const artikel = {
  A1_NR: '50000002', A1_LIEFNR: '1001', A1_VKP1: '799.00000', A1_VKP3: '', A1_AUS1: 'Korpus u. Front weiß', A1_WGRNR: '1020', A1_LIEFART: '004711',
  TEILE: {},
};
const mitTeil = {
  ...artikel, A1_BEKP: '100.00000', A1_NEKP: '100.00000', A1_NNEKP: '100.00000', A1_KAA1: '0.00000',
  TEILE: { '50000002001': { A2_NR: '50000002001', A2_KZ: '0', A2_MENGE: '1.00000', A2_BEKP: '100.00000', A2_NNEKP: '100.00000', A2_VKP1: '', A2_KAA1: '0.00000', A2_MODELL: 'Korpus' } },
};
check('Diff Preis + Text', () => {
  const v = t.vergleiche(artikel, { A1_VKP1: '849,00', A1_AUS1: 'Korpus weiß' });
  assert.deepStrictEqual(v.fehler, []);
  assert.strictEqual(v.diffs.length, 2);
  const p = v.diffs.find((d) => d.feld === 'A1_VKP1');
  assert.ok(p.preisrelevant && p.dezimal);
});
check('Unveränderter Preis ohne Diff', () => assert.strictEqual(t.vergleiche(artikel, { A1_VKP1: '799' }).diffs.length, 0));
check('Leeres Preisfeld mit Komma', () => assert.strictEqual(t.vergleiche(artikel, { A1_VKP3: '849,50' }).diffs[0].neu, '849.50'));
check('Lief.-Art.-Nr. führende Null', () => assert.strictEqual(t.vergleiche(artikel, { A1_LIEFART: '04711' }).diffs.length, 1));
check('Gesperrtes Feld', () => assert.strictEqual(t.vergleiche(artikel, { A1_NR: 'x' }).fehler.length, 1));
check('Unbekanntes Feld', () => assert.strictEqual(t.vergleiche(artikel, { A1_GIBTSNICHT: 'x' }).fehler.length, 1));
check('Teilefeld im Kopf', () => assert.strictEqual(t.vergleiche(artikel, { A2_VKP1: '1' }).fehler.length, 1));
check('Doppelter Feldname', () => assert.ok(t.vergleiche(artikel, { A1_VKP1: '900', a1_vkp1: '950' }).fehler.some((f) => /mehrfach/.test(f))));
check('Teil: leeres Preisfeld', () => {
  const v = t.vergleiche(mitTeil, {}, { '50000002001': { A2_VKP1: '419' } });
  assert.deepStrictEqual(v.fehler, []);
  assert.strictEqual(v.diffs[0].teil, '50000002001');
});
check('Teil: 1.299 abgelehnt', () => assert.ok(t.vergleiche(mitTeil, {}, { '50000002001': { A2_VKP1: '1.299' } }).fehler.some((f) => /mehrdeutig/.test(f))));
check('Unbekanntes Teil', () => assert.strictEqual(t.vergleiche(mitTeil, {}, { '50000002009': { A2_VKP1: '1' } }).fehler.length, 1));
check('Kleinschreibung Feldname', () => assert.strictEqual(t.vergleiche(artikel, { a1_vkp1: '900' }).diffs[0].feld, 'A1_VKP1'));
check('Lieferantenwechsel Hinweis', () => assert.ok(t.vergleiche(artikel, { A1_LIEFNR: '1002' }).hinweise.some((h) => /Lieferant/.test(h))));

// Einkaufspreise (Rabatte nacheinander, Skonto auf Netto-EKP)
check('Netto aus 100 / 10 % / 5 % / Skonto 3 %', () => {
  const r = t.berechneNetto({ A1_BEKP: '100', A1_RAB1: '10', A1_RAB2: '5', A1_SKTO: '3' });
  assert.strictEqual(r.nekp, '85.50000');
  assert.strictEqual(r.nnekp, '82.93500');
});
check('Netto wie WinMAX 32400002', () => assert.strictEqual(Number(t.berechneNetto({ A1_BEKP: '8199.45', A1_RAB1: '43.02', A1_RAB2: '10' }).nekp).toFixed(2), '4204.84'));
const ek = { A1_NR: '1', A1_LIEFNR: '9', A1_BEKP: '100.00000', A1_RAB1: '10.00000', A1_RAB2: '0.00000', A1_SKTO: '3.00000', A1_NEKP: '90.00000', A1_NNEKP: '87.30000' };
check('Rabatt ändern rechnet Netto mit', () => {
  const v = t.vergleiche(ek, { A1_RAB2: '5' });
  assert.deepStrictEqual(v.fehler, []);
  const nekp = v.diffs.find((d) => d.feld === 'A1_NEKP');
  const nnekp = v.diffs.find((d) => d.feld === 'A1_NNEKP');
  assert.ok(nekp && nekp.berechnet && nekp.neu === '85.50000');
  assert.ok(nnekp && nnekp.neu === '82.93500');
});
check('Falscher Netto von Hand abgelehnt', () => assert.ok(t.vergleiche(ek, { A1_RAB2: '5', A1_NEKP: '80' }).fehler.some((f) => /passt nicht/.test(f))));
check('Richtiger Netto von Hand ok', () => assert.deepStrictEqual(t.vergleiche(ek, { A1_RAB2: '5', A1_NEKP: '85,50' }).fehler, []));
check('Veralteter Netto gibt Hinweis', () => assert.ok(t.vergleiche({ ...ek, A1_NEKP: '87.30000' }, { A1_RAB2: '5' }).hinweise.some((h) => /nicht zur WinMAX-Kalkulation/.test(h))));
check('Textänderung rechnet kein Netto', () => assert.ok(!t.vergleiche({ ...ek, A1_AUS1: 'x' }, { A1_AUS1: 'y' }).diffs.some((d) => d.berechnet)));

// KAA und Zusatzrabatt
const ek2 = { ...ek, A1_VKP1: '200.00000', A1_KAA1: '0.00000', A1_NEKP: '87.30000', A1_NNEKP: '84.68100' }; // Netto mit Zusatzrabatt (nicht Formel)
check('VKP-Änderung lässt Netto mit Zusatzrabatt stehen', () => {
  const v = t.vergleiche(ek2, { A1_VKP1: '250' });
  assert.ok(!v.diffs.some((d) => d.feld === 'A1_NEKP' || d.feld === 'A1_NNEKP'));
  const k = v.diffs.find((d) => d.feld === 'A1_KAA1');
  assert.ok(k && k.berechnet && Math.abs(Number(k.neu) - 250 / 84.681 * 100) < 0.001);
});

// Mehrteiliger Beispielartikel (erfundene Werte, gerechnet wie WinMAX: Rabatte nacheinander, dann Skonto)
const ww = {
  A1_NR: '50000001', A1_LIEFNR: '5000', A1_RAB1: '10.00000', A1_RAB2: '5.00000', A1_SKTO: '3.00000',
  A1_BEKP: '1855.00000', A1_NEKP: '1586.02500', A1_NNEKP: '1538.44425', A1_VKP1: '3710.00000', A1_VKP2: '5565.00000', A1_VKP3: '1999.00000', A1_VKP4: '3710.00000',
  A1_KAA1: '241.15271', A1_KAA2: '361.72906', A1_KAA3: '129.93646', A1_KAA4: '241.15271',
  TEILE: Object.fromEntries([
    ['010', '1500.00000', '3000', '4500', '1244.02500'], ['020', '40.00000', '80', '120', '33.17400'], ['030', '90.00000', '180', '270', '74.64150'], ['040', '40.00000', '80', '120', '33.17400'], ['050', '90.00000', '180', '270', '74.64150'], ['060', '45.00000', '90', '135', '37.32075'], ['070', '50.00000', '100', '150', '41.46750'],
  ].map(([teil, bekp, v1, v2, nn]) => [`50000001    ${teil}`, { A2_TEIL: teil, A2_KZ: '0', A2_MENGE: '1.00000', A2_BEKP: bekp, A2_VKP1: `${v1}.00000`, A2_VKP2: `${v2}.00000`, A2_VKP3: '0.00000', A2_VKP4: '0.00000', A2_NNEKP: nn, A2_KAA1: '0', A2_KAA2: '0', A2_KAA3: '0', A2_KAA4: '0' }])),
};
check('Kalkulation Beispielartikel ergibt WinMAX-Werte', () => {
  const k = t.kalkulation(ww, ww.TEILE);
  for (const f of ['A1_BEKP', 'A1_NEKP', 'A1_NNEKP', 'A1_VKP1', 'A1_VKP2', 'A1_KAA1', 'A1_KAA2']) {
    assert.ok(Math.abs(Number(k.kopf[f]) - Number(ww[f])) <= 0.005, `${f}: ${k.kopf[f]} statt ${ww[f]}`);
  }
  assert.ok(Math.abs(Number(k.teile['50000001    010'].A2_NNEKP) - 1244.02500) <= 0.005);
});
check('Teilepreis ändern zieht Kopf nach', () => {
  const v = t.vergleiche(ww, {}, { '50000001    020': { A2_VKP1: '100' } });
  assert.deepStrictEqual(v.fehler, []);
  const kopf = v.diffs.find((d) => d.feld === 'A1_VKP1');
  assert.ok(kopf && kopf.berechnet && Number(kopf.neu) === 3730);
  assert.ok(v.diffs.find((d) => d.teil === '50000001    020' && d.feld === 'A2_KAA1' && d.berechnet));
  assert.ok(!v.diffs.some((d) => d.feld === 'A1_NEKP'), 'VKP-Änderung darf Netto nicht anfassen');
});
check('Eigene Kopfpreise VKP 3/4 bleiben', () => {
  const v = t.vergleiche(ww, {}, { '50000001    020': { A2_VKP1: '100' } });
  assert.ok(!v.diffs.some((d) => d.feld === 'A1_VKP3' || d.feld === 'A1_VKP4' || d.feld === 'A1_KAA3'));
});
check('Eigener Kopfpreis VKP 3 direkt änderbar', () => {
  const v = t.vergleiche(ww, { A1_VKP3: '3199' });
  assert.deepStrictEqual(v.fehler, []);
  assert.ok(v.diffs.find((d) => d.feld === 'A1_KAA3' && d.berechnet));
});
check('Zusatzteil zählt nicht zum Kopf', () => {
  const v = t.vergleiche(ww, {}, { '50000001    070': { A2_KZ: '1' } });
  assert.ok(Number(v.diffs.find((d) => d.feld === 'A1_VKP1').neu) === 3710 - 100);
  assert.ok(v.diffs.find((d) => d.feld === 'A1_BEKP'));
});
check('Menge multipliziert', () => {
  const v = t.vergleiche(ww, {}, { '50000001    060': { A2_MENGE: '2' } });
  assert.ok(Number(v.diffs.find((d) => d.feld === 'A1_VKP1').neu) === 3710 + 90);
});
check('Kopf-VKP bei Teilen gesperrt', () => assert.ok(t.vergleiche(ww, { A1_VKP1: '6000' }).fehler.some((f) => /Teile/.test(f))));
check('Kopfrabatt ändert alle Teile', () => {
  const v = t.vergleiche(ww, { A1_RAB2: '10' });
  assert.strictEqual(v.diffs.filter((d) => d.feld === 'A2_NNEKP').length, 7);
  assert.ok(v.diffs.find((d) => d.feld === 'A1_NNEKP'));
});
check('Unbekanntes Teile-Kennzeichen stoppt', () => {
  const x = JSON.parse(JSON.stringify(ww)); x.TEILE['50000001    010'].A2_KZ = '5';
  assert.ok(t.vergleiche(x, {}, { '50000001    020': { A2_VKP1: '100' } }).fehler.some((f) => /Kennzeichen/.test(f)));
});
check('Neue Teile: Kopf aus Standardteilen', () => {
  const einzel = { A1_NR: '1', A1_LIEFNR: '9', A1_BEKP: '100.00000', A1_RAB1: '10.00000', A1_SKTO: '3.00000', A1_NEKP: '90.00000', A1_NNEKP: '87.30000', A1_VKP1: '1.00000', A1_KAA1: '0.00000', TEILE: {} };
  const nz = t.nachziehen(einzel, {}, {}, { NEU1: { A2_KZ: '0', A2_MENGE: '2', A2_BEKP: '50', A2_VKP1: '120' }, NEU2: { A2_KZ: '1', A2_MENGE: '1', A2_BEKP: '20', A2_VKP1: '49' } });
  assert.deepStrictEqual(nz.fehler, []);
  assert.strictEqual(Number(nz.diffs.find((d) => d.feld === 'A1_VKP1').neu), 240);
  assert.strictEqual(Number(nz.diffs.find((d) => d.feld === 'A1_BEKP')?.neu ?? 100), 100);
  assert.ok(Math.abs(Number(nz.neueBerechnet.NEU1.A2_NNEKP) - 50 * 0.9 * 0.97) < 0.00001);
  assert.ok(nz.neueBerechnet.NEU2.A2_KAA1);
});

console.log(`${ok} Tests ok${process.exitCode ? ', es gab Fehler' : ''}`);
