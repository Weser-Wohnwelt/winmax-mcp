// Tests der Regelprüfung (ohne WinMAX-Zugriff). Aufruf: node test/artikelRegeln.test.js
const assert = require('assert');
const { pruefeArtikel, REGELN_TEXT, _test: t } = require('../src/artikelRegeln');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.message}`); process.exitCode = 1; }
}
const hat = (befunde, feld, re) => befunde.some((b) => b.feld === feld && re.test(b.regel));

check('EAN gültig', () => assert.ok(t.eanGueltig('4006381333931')));
check('EAN Prüfziffer falsch', () => assert.ok(!t.eanGueltig('4006381333932')));
check('EAN-8 gültig', () => assert.ok(t.eanGueltig('96385074')));
check('AUS3-Vorschlag', () => assert.strictEqual(t.aus3Vorschlag('B/H/T: ca.134x200x55cm'), '134x200x55 cm'));
check('AUS3-Vorschlag Dezimal', () => assert.strictEqual(t.aus3Vorschlag('18 x 10 x 25.6'), '18x10x25,6 cm'));
check('AUS3 korrekt bleibt', () => assert.strictEqual(t.aus3Vorschlag('200x90x75 cm'), '200x90x75 cm'));
check('Farbe erkannt', () => assert.ok(t.FARBE_RE.test('Sofa Blau')));
check('Farbe nicht in Wortteil', () => assert.ok(!t.FARBE_RE.test('Brotkorb')));
check('Maß erkannt', () => assert.ok(t.MASS_RE.test('25 cm')));

// Beispielartikel mit typischen Pflegefehlern (erfunden)
const emily = {
  A1_NR: '50000002', A1_BEZEICHNUNG: 'Kleiderschrank 3-trg.', A1_MODELL: 'Lina', A1_INTMODELL: 'Lia',
  A1_AUS1: 'Korpus u. Front weiß', A1_AUS2: 'Deckplatte Goldeiche', A1_AUS3: 'B/H/T: ca.134x200x55cm',
  A1_LIEFART: '0012345', A1_ZEIT: '35', A1_BARCODE: '', A1_VKP1: '799.00000', A1_VKP2: '1169.00000',
  A1_BREITE: '200.00000', A1_HOEHE: '134.50000', A1_TIEFE: '55.00000',
};
const b = pruefeArtikel(emily);
check('Bezeichnung mit Zahl', () => assert.ok(hat(b, 'A1_BEZEICHNUNG', /Zahlen/)));
check('Farbe in AUS2', () => assert.ok(hat(b, 'A1_AUS2', /Farbe/)));
check('AUS3 Schreibweise mit Vorschlag', () => assert.ok(b.find((x) => x.feld === 'A1_AUS3' && x.vorschlag === '134x200x55 cm')));
check('AUS3 widerspricht B/H/T', () => assert.ok(hat(b, 'A1_AUS3', /passen nicht/)));
check('Lieferzeit ok', () => assert.ok(!b.some((x) => x.feld === 'A1_ZEIT')));
check('Preise ok', () => assert.ok(!b.some((x) => x.feld === 'A1_VKP1' || x.feld === 'A1_VKP2')));

const sauber = {
  A1_BEZEICHNUNG: 'Sofa', A1_MODELL: 'Michael', A1_INTMODELL: 'Mikkel', A1_AUS1: 'Blau', A1_AUS2: 'Kaltschaum',
  A1_AUS3: '200x90x75 cm', A1_LIEFART: 'MK-2001', A1_ZEIT: '30', A1_BARCODE: '4006381333931', A1_VKP1: '999.00000', A1_VKP2: '1299.00000',
  A1_BREITE: '200.00000', A1_HOEHE: '90.00000', A1_TIEFE: '75.00000',
};
check('Sauberer Artikel ohne Befund', () => assert.deepStrictEqual(pruefeArtikel(sauber), []));
check('Lieferzeit als Text', () => assert.ok(hat(pruefeArtikel({ ...sauber, A1_ZEIT: '4 Wochen' }), 'A1_ZEIT', /Zahl/)));
check('Nur ein Modell', () => assert.ok(hat(pruefeArtikel({ ...sauber, A1_INTMODELL: '' }), 'A1_INTMODELL', /beide/)));
check('LIEFART im Namen', () => assert.ok(hat(pruefeArtikel({ ...sauber, A1_BEZEICHNUNG: 'Sofa MK-2001' }), 'A1_BEZEICHNUNG', /nur in A1_LIEFART/)));
check('EAN mit Leerzeichen', () => assert.ok(pruefeArtikel({ ...sauber, A1_BARCODE: '4006381 333931' }).find((x) => x.feld === 'A1_BARCODE' && x.vorschlag === '4006381333931')));
check('UVP kleiner VKP', () => assert.ok(hat(pruefeArtikel({ ...sauber, A1_VKP2: '899.00000' }), 'A1_VKP2', /kleiner/)));
check('Modellname in Bezeichnung', () => assert.ok(hat(pruefeArtikel({ ...sauber, A1_BEZEICHNUNG: 'Sofa Michael' }), 'A1_BEZEICHNUNG', /Modellname/)));

// Pflegeregeln (gehen als Server-Anweisung in jede Sitzung): Bilder aus Dateien über bilder_upload_anfordern (Phase D)
const abschnitt = (titel) => {
  const start = REGELN_TEXT.indexOf(`\n## ${titel}`);
  assert.ok(start >= 0, `Abschnitt ${titel} fehlt`);
  const ende = REGELN_TEXT.indexOf('\n## ', start + 4);
  return REGELN_TEXT.slice(start, ende < 0 ? undefined : ende);
};
check('Regeln Bilder: kein Verbot mehr für Dateien des Benutzers', () => {
  assert.ok(!/Bilder werden nur per https-URL/.test(REGELN_TEXT));
  assert.ok(!/Bilder aus dem Chat kann der Connector nicht empfangen;/.test(REGELN_TEXT));
});
check('Regeln Bilder: Herkunft URL, Artikel oder Originaldatei über bilder_upload_anfordern', () => {
  const b = abschnitt('Bilder');
  assert.match(b, /https-URL/);
  assert.match(b, /anderen WinMAX-Artikel/);
  assert.match(b, /Originaldatei des Benutzers über bilder_upload_anfordern/);
  assert.match(b, /nie abtippen, umwandeln, verkleinern oder neu kodieren/);
  assert.match(b, /nur in den Chat gezogen werden, kann der Connector nicht empfangen/);
});
check('Regeln Bilder: Aufbereitung durch den Connector (2000 px, JPEG 85, PNG mit Transparenz bleibt PNG), Originale hochladen', () => {
  const b = abschnitt('Bilder');
  assert.match(b, /\*\*Aufbereitung für WinMAX:\*\* Der Connector komprimiert jedes neue Bild selbst/);
  assert.match(b, /längere Kante höchstens 2000 px \(nie vergrößert\), JPEG-Qualität 85; PNG mit Transparenz bleibt PNG/);
  assert.match(b, /immer die \*\*Originale\*\* hochladen bzw\. angeben \(bis 10 MB\) – nie selbst bzw\. lokal umwandeln oder verkleinern/);
});
check('Regeln Bilder: Stapel bilder_liste → bilder_stapel_vorschau, 20 Artikel, Rolle, Zuordnung je Artikelnummer', () => {
  const b = abschnitt('Bilder');
  assert.match(b, /bilder_liste → bilder_stapel_vorschau/);
  assert.match(b, /Höchstens 20 Artikel je Code/);
  assert.match(b, /verliert das bisherige Bild nur die Rolle/);
  assert.match(b, /ausdrücklich einer WinMAX-Artikelnummer zuordnen/);
});
check('Regeln Bilder: Werkzeugübersicht vollständig', () => {
  const zeile = abschnitt('Bilder').split('\n').find((z) => z.includes('**Werkzeuge:**'));
  assert.ok(zeile, 'Werkzeugzeile fehlt');
  for (const w of ['artikel_bilder', 'artikel_bild_aendern_vorschau', 'bilder_upload_anfordern', 'bilder_liste', 'bilder_stapel_vorschau', 'bilder_loeschen', 'artikel_bild_aendern']) {
    assert.ok(new RegExp(`\\b${w}\\b`).test(zeile), `${w} fehlt in der Werkzeugübersicht`);
  }
});
check('Regeln Freigabe: bilder_stapel_vorschau gehört zu den Vorschauen mit claude.ai-Rückfrage als Bestätigung', () => {
  const zeile = REGELN_TEXT.split('\n').find((z) => z.includes('**Freigabe:**'));
  assert.ok(zeile);
  const liste = zeile.match(/Vorschau \(([^)]*)\)/)[1].split(/,\s*/);
  assert.ok(liste.includes('bilder_stapel_vorschau'), liste.join(', '));
  assert.ok(liste.includes('artikel_bild_aendern_vorschau'));
});
check('Regeln: Festlegungen bleiben erhalten', () => {
  assert.match(REGELN_TEXT, /\*\*Aufrücken:\*\*/);
  assert.match(REGELN_TEXT, /\*\*Ausstattung:\*\*/);
  assert.match(REGELN_TEXT, /Gleicher Name wie Modell Lieferant ist erlaubt, wenn der Benutzer das möchte\*\*/);
  assert.match(REGELN_TEXT, /diese Rückfrage ist seine Bestätigung\./);
});

console.log(`${ok} Tests ok${process.exitCode ? ', es gab Fehler' : ''}`);
