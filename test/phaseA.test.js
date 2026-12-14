// Tests für Phase A (Sicherheitsnetz): Vorgang, Pflicht-Protokoll, Sperre, Zeitbudget, WinMAX-Bremse,
// Anhalten bei Problemen, Rücknahme-Planung. Ohne WinMAX: Schreib-/Lesezugriffe werden ersetzt.
// Aufruf: node test/phaseA.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
process.env.WINMAX_WRITE_USER = process.env.WINMAX_WRITE_USER || 'test';
process.env.WINMAX_WRITE_PASS = process.env.WINMAX_WRITE_PASS || 'test';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phasea-'));
process.env.ARTIKELPFLEGE_LOG = path.join(tmp, 'log.jsonl');

const vg = require('../src/vorgang');
const winmax = require('../src/winmaxClient');
const { intern: art, _test: at } = require('../src/artikelTools');
const { _test: pt } = require('../src/protokollTools');

let ok = 0;
const offen = [];
function check(name, fn) {
  const r = (async () => fn())();
  offen.push(r.then(() => { ok++; }, (e) => { console.error(`FEHLER ${name}: ${e.stack || e.message}`); process.exitCode = 1; }));
  return r.catch(() => {});
}
const warte = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // --- vorgang.js ---
  await check('Vorgangs-ID Format', () => {
    const id = vg.neueVorgangsId(new Date('2026-11-09T13:30:12Z'));
    assert.match(id, vg.VORGANG_RE);
    assert.ok(id.startsWith('V261109-1430-'), id); // 13:30 UTC = 14:30 Berlin (Winterzeit)
  });
  await check('Vorgangs-ID Sommerzeit', () => {
    assert.ok(vg.neueVorgangsId(new Date('2026-07-01T10:05:00Z')).startsWith('V260701-1205-'));
  });
  await check('berlinZuDatum Winterzeit', () => assert.strictEqual(vg.berlinZuDatum('09.11.2026 14:30').toISOString(), '2026-11-09T13:30:00.000Z'));
  await check('berlinZuDatum Sommerzeit', () => assert.strictEqual(vg.berlinZuDatum('2026-07-01 12:00').toISOString(), '2026-07-01T10:00:00.000Z'));
  await check('berlinZuDatum ohne Uhrzeit', () => assert.strictEqual(vg.berlinZuDatum('09.11.2026').toISOString(), '2026-11-08T23:00:00.000Z'));
  await check('berlinZuDatum Unsinn', () => assert.throws(() => vg.berlinZuDatum('gestern'), /nicht erkannt/));
  await check('berlinZuDatum 25 Uhr', () => assert.throws(() => vg.berlinZuDatum('09.11.2026 25:00'), /ungültig/));
  await check('zeitText', () => assert.strictEqual(vg.zeitText('2026-11-09T13:30:12.000Z'), '09.11.2026 14:30:12'));

  await check('Protokoll schreiben und lesen, defekte Zeile übersprungen', () => {
    vg.protokolliere({ a: 1 });
    fs.appendFileSync(process.env.ARTIKELPFLEGE_LOG, '{kaputt\n');
    vg.protokolliere({ a: 2 });
    const z = vg.leseProtokoll();
    assert.deepStrictEqual(z.map((x) => x.a), [1, 2]);
  });
  await check('Pflicht-Protokoll wirft bei nicht schreibbarer Datei', () => {
    const alt = process.env.ARTIKELPFLEGE_LOG;
    process.env.ARTIKELPFLEGE_LOG = tmp; // Verzeichnis statt Datei -> appendFileSync scheitert
    try {
      assert.throws(() => vg.protokolliere({ x: 1 }));
      assert.throws(() => vg.starteVorgang({ vorgang: 'V1', login: 't', typ: 'aendern', artikel: [], anzahl: 0 }));
      assert.doesNotThrow(() => vg.protokolliereLeise({ x: 1 }));
      assert.match(vg.beendeVorgang({ vorgang: 'V1', login: 't', typ: 'aendern', status: 'fertig', erledigt: 0 }), /ACHTUNG/);
    } finally {
      process.env.ARTIKELPFLEGE_LOG = alt;
    }
  });

  await check('Sperre je Artikel serialisiert', async () => {
    const reihenfolge = [];
    const a = vg.mitSperre('1', async () => { reihenfolge.push('a1'); await warte(30); reihenfolge.push('a2'); });
    const b = vg.mitSperre('1', async () => { reihenfolge.push('b'); });
    const c = vg.mitSperre('2', async () => { reihenfolge.push('c'); });
    await Promise.all([a, b, c]);
    assert.deepStrictEqual(reihenfolge, ['a1', 'c', 'a2', 'b']);
  });
  await check('Sperre läuft nach Fehler weiter', async () => {
    await assert.rejects(vg.mitSperre('3', async () => { throw new Error('x'); }));
    assert.strictEqual(await vg.mitSperre('3', async () => 'weiter'), 'weiter');
  });

  await check('Zeitbudget und Abbruch', () => {
    let t = 1000;
    const ctrl = new AbortController();
    const s = vg.laufSteuerung({ signal: ctrl.signal, budgetMs: 100, jetzt: () => t });
    assert.strictEqual(s.anhalten(), null);
    t = 1101;
    assert.strictEqual(s.anhalten(), 'zeit');
    ctrl.abort();
    assert.strictEqual(s.anhalten(), 'abgebrochen');
  });

  // --- WinMAX-Bremse ---
  await check('Bremse: höchstens MAX_PARALLEL gleichzeitig', async () => {
    const { mitPlatz, bremse } = winmax._test;
    const max = bremse().max;
    let gleichzeitig = 0;
    let spitze = 0;
    const jobs = Array.from({ length: max * 3 }, () => mitPlatz(async () => {
      gleichzeitig++;
      spitze = Math.max(spitze, gleichzeitig);
      await warte(10);
      gleichzeitig--;
    }));
    await Promise.all(jobs);
    assert.strictEqual(spitze, max);
    assert.deepStrictEqual(bremse(), { laufend: 0, wartend: 0, max });
  });
  await check('Bremse gibt Platz bei Fehler frei', async () => {
    const { mitPlatz, bremse } = winmax._test;
    await assert.rejects(mitPlatz(async () => { throw new Error('boom'); }));
    assert.strictEqual(bremse().laufend, 0);
  });

  // --- Gespeichert-Vergleich ---
  await check('gleichGespeichert: leer = 0 bei Zahlenfeld', () => {
    assert.ok(art.gleichGespeichert('0.00000', '', true));
    assert.ok(art.gleichGespeichert('', '0', true));
    assert.ok(!art.gleichGespeichert('0', '', false));
    assert.ok(!art.gleichGespeichert('0.50000', '', true));
  });

  // --- Ausführung mit Anhalten (WinMAX ersetzt) ---
  const bestand = {};
  const original = { xcrArtikel: winmax.xcrArtikel, xcrArtikelAendern: winmax.xcrArtikelAendern };
  let schreibVerhalten = () => {};
  winmax.xcrArtikel = async (nr) => (bestand[nr] ? JSON.parse(JSON.stringify(bestand[nr])) : null);
  winmax.xcrArtikelAendern = async (payload) => {
    const [nr, felder] = Object.entries(payload)[0];
    await schreibVerhalten(nr);
    for (const [k, w] of Object.entries(felder)) if (k.startsWith('A1_') && k !== 'A1_AEDT') bestand[nr][k] = String(w);
  };
  const diff = (nr, feld, alt, neu) => ({ artikelnr: nr, lieferant: '9999', diffs: [{ teil: null, feld, alt, neu, dezimal: false, preisrelevant: false }] });
  const lauf = (liste, steuerung = vg.laufSteuerung()) => art.fuehreAenderungenAus(liste, { userId: 'test', vorgang: 'V261109-0000-TEST', steuerung });

  await check('Lauf: alles gespeichert', async () => {
    Object.assign(bestand, { 11: { A1_NR: '11', A1_LIEFNR: '9999', A1_AUS1: 'a' }, 12: { A1_NR: '12', A1_LIEFNR: '9999', A1_AUS1: 'b' } });
    schreibVerhalten = () => {};
    const r = await lauf([diff('11', 'A1_AUS1', 'a', 'x'), diff('12', 'A1_AUS1', 'b', 'y')]);
    assert.deepStrictEqual(r.ergebnisse.map((e) => e.status), ['gespeichert', 'gespeichert']);
    assert.strictEqual(r.anhalten, null);
    assert.strictEqual(r.offen.length, 0);
    const zeilen = vg.leseProtokoll().filter((z) => z.vorgang === 'V261109-0000-TEST');
    assert.strictEqual(zeilen.length, 2);
  });
  await check('Lauf: Konflikt wird übersprungen, Lauf geht weiter', async () => {
    Object.assign(bestand, { 21: { A1_NR: '21', A1_LIEFNR: '9999', A1_AUS1: 'geändert' }, 22: { A1_NR: '22', A1_LIEFNR: '9999', A1_AUS1: 'b' } });
    const r = await lauf([diff('21', 'A1_AUS1', 'a', 'x'), diff('22', 'A1_AUS1', 'b', 'y')]);
    assert.deepStrictEqual(r.ergebnisse.map((e) => e.status), ['übersprungen', 'gespeichert']);
    assert.strictEqual(r.anhalten, null);
  });
  await check('Lauf: Sperre hält an, Rest offen', async () => {
    Object.assign(bestand, { 31: { A1_NR: '31', A1_LIEFNR: '9999', A1_AUS1: 'a' }, 32: { A1_NR: '32', A1_LIEFNR: '9999', A1_AUS1: 'b' }, 33: { A1_NR: '33', A1_LIEFNR: '9999', A1_AUS1: 'c' } });
    schreibVerhalten = (nr) => { if (nr === '32') throw new winmax.SperrVerdacht('gesperrt'); };
    const r = await lauf([diff('31', 'A1_AUS1', 'a', 'x'), diff('32', 'A1_AUS1', 'b', 'y'), diff('33', 'A1_AUS1', 'c', 'z')]);
    assert.strictEqual(r.anhalten, 'sperre');
    assert.deepStrictEqual(r.ergebnisse.map((e) => e.status.split(' ')[0]), ['gespeichert', 'wartet']);
    assert.deepStrictEqual(r.offen.map((a) => a.artikelnr), ['33']);
    assert.strictEqual(bestand[33].A1_AUS1, 'c');
    schreibVerhalten = () => {};
  });
  await check('Lauf: Lesefehler vorher hält an', async () => {
    Object.assign(bestand, { 41: { A1_NR: '41', A1_LIEFNR: '9999', A1_AUS1: 'a' } });
    const vorher = winmax.xcrArtikel;
    winmax.xcrArtikel = async () => { throw new Error('WinMAX weg'); };
    try {
      const r = await lauf([diff('41', 'A1_AUS1', 'a', 'x'), diff('11', 'A1_AUS1', 'x', 'q')]);
      assert.strictEqual(r.anhalten, 'fehler');
      assert.strictEqual(r.offen.length, 1);
    } finally {
      winmax.xcrArtikel = vorher;
    }
  });
  await check('Lauf: Zeitbudget hält vor dem nächsten Artikel an', async () => {
    Object.assign(bestand, { 51: { A1_NR: '51', A1_LIEFNR: '9999', A1_AUS1: 'a' }, 52: { A1_NR: '52', A1_LIEFNR: '9999', A1_AUS1: 'b' } });
    let n = 0;
    // je Artikel zwei Prüfungen (vor und in der Artikel-Sperre): Artikel 51 läuft, vor 52 ist das Budget um
    const steuerung = { anhalten: () => (n++ >= 2 ? 'zeit' : null) };
    const r = await lauf([diff('51', 'A1_AUS1', 'a', 'x'), diff('52', 'A1_AUS1', 'b', 'y')], steuerung);
    assert.strictEqual(r.anhalten, 'zeit');
    assert.deepStrictEqual(r.offen.map((a) => a.artikelnr), ['52']);
    assert.strictEqual(bestand[52].A1_AUS1, 'b');
  });
  await check('Lauf: Protokollfehler nach dem Schreiben hält an', async () => {
    Object.assign(bestand, { 61: { A1_NR: '61', A1_LIEFNR: '9999', A1_AUS1: 'a' }, 62: { A1_NR: '62', A1_LIEFNR: '9999', A1_AUS1: 'b' } });
    const append = fs.appendFileSync;
    fs.appendFileSync = () => { throw new Error('Platte voll'); }; // Lesen geht, Schreiben nicht
    try {
      const r = await lauf([diff('61', 'A1_AUS1', 'a', 'x'), diff('62', 'A1_AUS1', 'b', 'y')]);
      assert.strictEqual(r.anhalten, 'protokoll');
      assert.match(r.ergebnisse[0].protokoll, /ACHTUNG/);
      assert.strictEqual(r.offen.length, 1);
      assert.strictEqual(bestand[62].A1_AUS1, 'b');
    } finally {
      fs.appendFileSync = append;
    }
  });
  await check('Lauf: Protokoll nicht lesbar -> nichts geschrieben', async () => {
    Object.assign(bestand, { 63: { A1_NR: '63', A1_LIEFNR: '9999', A1_AUS1: 'a' } });
    const alt = process.env.ARTIKELPFLEGE_LOG;
    process.env.ARTIKELPFLEGE_LOG = tmp; // Verzeichnis statt Datei
    try {
      const r = await lauf([diff('63', 'A1_AUS1', 'a', 'x')]);
      assert.strictEqual(r.anhalten, 'protokoll');
      assert.strictEqual(r.offen.length, 1);
      assert.strictEqual(bestand[63].A1_AUS1, 'a');
    } finally {
      process.env.ARTIKELPFLEGE_LOG = alt;
    }
  });
  await check('anhalteAngaben: Fortsetzen nur bei Zeitbudget', () => {
    const z = art.anhalteAngaben('zeit', ['52'], 'ABCD1234', Date.now() + 60000, 'artikel_aendern');
    assert.match(z.fortsetzen, /ABCD1234/);
    const s = art.anhalteAngaben('sperre', ['33'], null, null, 'artikel_aendern');
    assert.ok(!s.fortsetzen && /NICHT ausgeführt/.test(s.naechster_schritt));
    assert.deepStrictEqual(art.anhalteAngaben(null, [], null, null, 'x'), {});
  });

  // --- Rücknahme: Felder ---
  const zeile = (zeit, diffs, extra = {}) => ({ zeit, artikelnr: '70', status: 'gespeichert', diffs, ...extra });
  const d = (feld, alt, neu, mehr = {}) => ({ teil: null, feld, alt, neu, dezimal: false, preisrelevant: false, ...mehr });
  await check('Rücknahme Felder: einfacher Fall', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'alt', 'neu')])], { A1_AUS1: 'neu' });
    assert.deepStrictEqual(p.diffs.map((x) => [x.feld, x.alt, x.neu]), [['A1_AUS1', 'neu', 'alt']]);
    assert.strictEqual(p.konflikte.length, 0);
  });
  await check('Rücknahme Felder: zwei Änderungen -> Wert vor der ersten', () => {
    const p = pt.planeFeldRuecknahme([
      zeile('2026-11-09T11:00:00Z', [d('A1_AUS1', 'zwischen', 'ende')]),
      zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'anfang', 'zwischen')]),
    ], { A1_AUS1: 'ende' });
    assert.deepStrictEqual(p.diffs.map((x) => x.neu), ['anfang']);
  });
  await check('Rücknahme Felder: seitdem geändert -> Konflikt, nichts zurück', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'alt', 'neu')])], { A1_AUS1: 'von Hand' });
    assert.strictEqual(p.diffs.length, 0);
    assert.strictEqual(p.konflikte.length, 1);
  });
  await check('Rücknahme Felder: schon wieder alt', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'alt', 'neu')])], { A1_AUS1: 'alt' });
    assert.strictEqual(p.diffs.length, 0);
    assert.deepStrictEqual(p.schonAlt, ['A1_AUS1']);
  });
  await check('Rücknahme Felder: Dezimal und leer', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_VOLUMEN', '0.20000', '0.25', { dezimal: true }), d('A1_BREITE', '', '95', { dezimal: true })])], { A1_VOLUMEN: '0.25000', A1_BREITE: '95.00000' });
    assert.deepStrictEqual(p.diffs.map((x) => [x.feld, x.neu]), [['A1_VOLUMEN', '0.20000'], ['A1_BREITE', '']]);
  });
  await check('Rücknahme Felder: teilweise gespeichert nutzt gespeicherten Wert', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'a', 'b'), d('A1_AUS2', 'c', 'd')], {
      status: 'teilweise gespeichert – bitte prüfen', abweichungen: [{ teil: null, feld: 'A1_AUS2', alt: 'c', erwartet: 'd', gespeichert: 'c' }],
    })], { A1_AUS1: 'b', A1_AUS2: 'c' });
    assert.deepStrictEqual(p.diffs.map((x) => x.feld), ['A1_AUS1']);
    assert.deepStrictEqual(p.schonAlt, ['A1_AUS2']);
  });
  await check('Rücknahme Felder: Teil fehlt -> Konflikt', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A2_VKP1', '1', '2', { teil: '7001010' })])], { TEILE: {} });
    assert.strictEqual(p.konflikte.length, 1);
  });
  await check('Feld-/Bildzeilen erkennen', () => {
    assert.ok(pt.istFeldzeile({ artikelnr: '1', status: 'gespeichert', diffs: [] }));
    assert.ok(!pt.istFeldzeile({ artikelnr: '1', status: 'konflikt', diffs: [] }));
    assert.ok(!pt.istFeldzeile({ artikelnr: '1', status: 'gespeichert', diffs: [], aktion: 'anlegen' }));
    assert.ok(pt.istBildzeile({ aktion: 'bild_hochladen', schritte: [], ergebnisse: [] }));
    assert.ok(!pt.istBildzeile({ aktion: 'bild_download', schritte: [], ergebnisse: [] }));
  });
  await check('Auswahl nach Artikeln und Zeitraum', () => {
    const zeilen = [
      { zeit: '2026-11-09T09:59:00Z', artikelnr: '1' },
      { zeit: '2026-11-09T10:30:00Z', artikelnr: '1' },
      { zeit: '2026-11-09T10:30:00Z', artikelnr: '2' },
      { zeit: '2026-11-09T23:30:00Z', artikelnr: '1' },
    ];
    const w = pt.waehleZeilen(zeilen, { artikelnummern: ['1'], seit: '09.11.2026 11:00', bis: '09.11.2026' });
    assert.deepStrictEqual(w.map((z) => z.zeit), ['2026-11-09T10:30:00Z']);
    assert.throws(() => pt.zeitraum('09.11.2026 12:00', '09.11.2026 11:00'), /nicht nach/);
  });

  // --- Rücknahme: Bilder ---
  const dok = (pfad, call = `80_^_${pfad.replace('/', '_^_')}`) => {
    const i = pfad.lastIndexOf('/');
    return { ordner: i < 0 ? '' : pfad.slice(0, i), datei: pfad.slice(i + 1), pfad, typ: 'image/jpeg', groesse: 10, geaendert: 1, call };
  };
  const bildZeile = (zeit, schritte, ergebnisse) => ({ zeit, artikelnr: '80', aktion: 'bild_hochladen', status: 'erledigt', schritte, ergebnisse });
  await check('Rücknahme Bilder: Upload mit Rollenwechsel umkehren', async () => {
    const z = bildZeile('2026-11-09T11:54:23Z', [
      { schritt: 1, art: 'umbenennen', von: 'WebShop/Hauptbild_alt.jpg', nach: 'WebShop/alt.jpg' },
      { schritt: 2, art: 'hochladen', ziel: 'WebShop/Hauptbild_neu.jpg', pruefsumme: 'abcdef0123456789' },
    ], [{ schritt: 1, status: 'erledigt' }, { schritt: 2, status: 'erledigt' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/alt.jpg'), dok('WebShop/Hauptbild_neu.jpg')], async () => 'abcdef0123456789ffff');
    assert.deepStrictEqual(p.schritte.map((s) => [s.art, s.dok.pfad, s.nach]), [['loeschen', 'WebShop/Hauptbild_neu.jpg', undefined], ['umbenennen', 'WebShop/alt.jpg', 'Hauptbild_alt.jpg']]);
    assert.deepStrictEqual(p.vergebeneRollen, ['hauptbild']);
  });
  await check('Rücknahme Bilder: anderer Inhalt wird nicht gelöscht', async () => {
    const z = bildZeile('2026-11-09T11:54:23Z', [{ schritt: 1, art: 'hochladen', ziel: 'WebShop/x.jpg', pruefsumme: 'abcdef0123456789' }], [{ schritt: 1, status: 'erledigt' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/x.jpg')], async () => '0000');
    assert.strictEqual(p.schritte.length, 0);
    assert.strictEqual(p.konflikte.length, 1);
  });
  await check('Rücknahme Bilder: Löschen nicht möglich, nicht erledigte Schritte ignoriert', async () => {
    const z = bildZeile('2026-11-09T11:54:23Z', [
      { schritt: 1, art: 'löschen (unwiderruflich)', datei: 'WebShop/weg.jpg' },
      { schritt: 2, art: 'hochladen', ziel: 'WebShop/y.jpg', pruefsumme: 'aa' },
    ], [{ schritt: 1, status: 'erledigt' }, { schritt: 2, status: 'FEHLGESCHLAGEN (nichts geändert)' }]);
    const p = await pt.planeBildRuecknahme([z], [], async () => null);
    assert.strictEqual(p.schritte.length, 0);
    assert.strictEqual(p.nichtMoeglich.length, 1);
  });
  await check('Rücknahme Bilder: mehrfach geänderte Datei wird nicht angefasst', async () => {
    const a = bildZeile('2026-11-09T10:00:00Z', [{ schritt: 1, art: 'umbenennen', von: 'WebShop/x.jpg', nach: 'WebShop/Hauptbild_x.jpg' }], [{ schritt: 1, status: 'erledigt' }]);
    const b = bildZeile('2026-11-09T11:00:00Z', [{ schritt: 1, art: 'umbenennen', von: 'WebShop/Hauptbild_x.jpg', nach: 'WebShop/x.jpg' }], [{ schritt: 1, status: 'erledigt' }]);
    const p = await pt.planeBildRuecknahme([a, b], [dok('WebShop/x.jpg')], async () => null);
    assert.strictEqual(p.schritte.length, 0);
    assert.ok(p.konflikte.length >= 1);
  });
  await check('Rücknahme Bilder: Zielname belegt -> Konflikt', async () => {
    const z = bildZeile('2026-11-09T10:00:00Z', [{ schritt: 1, art: 'umbenennen', von: 'WebShop/Hauptbild_x.jpg', nach: 'WebShop/x.jpg' }], [{ schritt: 1, status: 'erledigt' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/x.jpg'), dok('WebShop/Hauptbild_x.jpg')], async () => null);
    assert.strictEqual(p.schritte.length, 0);
    assert.strictEqual(p.konflikte.length, 1);
  });

  // --- Befunde einer Code-Prüfung ---
  await check('Rücknahme: wartet-Zeile, verspätet durchgegangen -> wird zurückgenommen', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_VKP1', '899.00000', '949', { dezimal: true, preisrelevant: true })], {
      status: 'wartet – Artikel in WinMAX gesperrt', abweichungen: [{ teil: null, feld: 'A1_VKP1', alt: '899.00000', erwartet: '949', gespeichert: '899.00000' }],
    })], { A1_VKP1: '949.00000' });
    assert.deepStrictEqual(p.diffs.map((x) => [x.feld, x.neu]), [['A1_VKP1', '899.00000']]);
  });
  await check('Rücknahme: alte wartet-Zeile (Frist vorbei) blockiert nicht mehr', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'a', 'b')], {
      status: 'wartet – Artikel in WinMAX gesperrt', abweichungen: [{ teil: null, feld: 'A1_AUS1', gespeichert: 'a' }],
    })], { A1_AUS1: 'a' }, { jetzt: Date.parse('2026-11-09T12:00:00Z') });
    assert.ok(!p.blockiert);
    assert.deepStrictEqual(p.schonAlt, ['A1_AUS1']);
  });
  await check('Rücknahme: unklare Zeile ohne Nachlesen -> alter Wert zählt als möglich', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'a', 'b')], { status: 'unklar – bitte in WinMAX prüfen' })], { A1_AUS1: 'b' });
    assert.deepStrictEqual(p.diffs.map((x) => x.neu), ['a']);
  });
  await check('Rücknahme: wartet-Zeile, noch alter Wert -> blockiert statt "schon zurück"', () => {
    const p = pt.planeFeldRuecknahme([zeile(new Date().toISOString(), [d('A1_VKP1', '899.00000', '949', { dezimal: true }), d('A1_AUS1', 'a', 'b')], {
      status: 'wartet – Artikel in WinMAX gesperrt', abweichungen: [{ teil: null, feld: 'A1_VKP1', gespeichert: '899.00000' }, { teil: null, feld: 'A1_AUS1', gespeichert: 'a' }],
    })], { A1_VKP1: '899.00000', A1_AUS1: 'a' });
    assert.ok(p.blockiert);
    assert.strictEqual(p.diffs.length, 0);
    assert.strictEqual(p.schonAlt.length, 0);
  });
  await check('Rücknahme: Preise nur als Ganzes', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [
      d('A1_BEKP', '100.00000', '120', { dezimal: true, preisrelevant: true }),
      d('A1_NEKP', '90.00000', '108', { dezimal: true, preisrelevant: true, berechnet: true }),
      d('A1_AUS1', 'a', 'b'),
    ])], { A1_BEKP: '120.00000', A1_NEKP: '95.00000', A1_AUS1: 'b' }); // Netto-EKP inzwischen von Hand geändert
    assert.deepStrictEqual(p.diffs.map((x) => x.feld), ['A1_AUS1']);
    assert.ok(p.konflikte.some((k) => k.feld === 'A1_BEKP' && /Kalkulation/.test(k.grund)));
  });
  await check('Rücknahme: später per Connector geändert -> Konflikt', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS1', 'a', 'b')])], { A1_AUS1: 'b' }, { spaeter: new Map([['|A1_AUS1', 'Vorgang V2']]) });
    assert.strictEqual(p.diffs.length, 0);
    assert.match(p.konflikte[0].grund, /später erneut/);
  });
  await check('Rücknahme: Apostroph nicht wiederherstellbar', () => {
    const p = pt.planeFeldRuecknahme([zeile('2026-11-09T10:00:00Z', [d('A1_AUS2', "Lena's Bett", 'Bett')])], { A1_AUS2: 'Bett' });
    assert.strictEqual(p.diffs.length, 0);
    assert.match(p.konflikte[0].grund, /nicht exakt/);
  });
  await check('Rücknahme: alte Zeile mit Status fehler zählt als Feldzeile', () => {
    assert.ok(pt.istFeldzeile({ artikelnr: '1', status: 'fehler', diffs: [] }));
  });
  await check('Rücknahme Bilder: Rolle inzwischen vergeben -> kein doppeltes Hauptbild', async () => {
    const z = bildZeile('2026-11-09T10:00:00Z', [{ schritt: 1, art: 'umbenennen', von: 'WebShop/Hauptbild_x.jpg', nach: 'WebShop/x.jpg' }], [{ schritt: 1, status: 'erledigt' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/x.jpg'), dok('WebShop/Hauptbild_anderes.jpg')], async () => null);
    assert.strictEqual(p.schritte.length, 0);
    assert.match(p.konflikte[0], /Rolle ist inzwischen/);
  });
  await check('Rücknahme Bilder: fehlendes Upload-Ziel ist Konflikt, nicht "schon zurück"', async () => {
    const z = bildZeile('2026-11-09T10:00:00Z', [{ schritt: 1, art: 'hochladen', ziel: 'WebShop/Hauptbild_neu.jpg', pruefsumme: 'aa' }], [{ schritt: 1, status: 'erledigt' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/neu.jpg')], async () => null);
    assert.strictEqual(p.schonZurueck.length, 0);
    assert.match(p.konflikte[0], /nicht mehr vorhanden/);
  });
  await check('Rücknahme Bilder: Upload mit unklarem Ergebnis wird bei passender Prüfsumme gelöscht', async () => {
    const z = bildZeile('2026-11-09T10:00:00Z', [{ schritt: 1, art: 'hochladen', ziel: 'WebShop/y.jpg', pruefsumme: 'abcd' }], [{ schritt: 1, status: 'FEHLGESCHLAGEN – Ergebnis unklar' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/y.jpg')], async () => 'abcdef');
    assert.deepStrictEqual(p.schritte.map((s) => s.art), ['loeschen']);
  });
  await check('Rücknahme Bilder: Umbenennung mit geändertem Inhalt -> Konflikt', async () => {
    const z = bildZeile('2026-11-09T10:00:00Z', [{ schritt: 1, art: 'umbenennen', von: 'WebShop/x.jpg', nach: 'WebShop/Hauptbild_x.jpg' }], [{ schritt: 1, status: 'erledigt', pruefsumme: 'aaaa' }]);
    const p = await pt.planeBildRuecknahme([z], [dok('WebShop/Hauptbild_x.jpg')], async () => 'bbbb');
    assert.strictEqual(p.schritte.length, 0);
    assert.match(p.konflikte[0], /Inhalt seit der Umbenennung/);
  });
  await check('Zeitraum: "bis" ohne Uhrzeit am Umstellungstag', () => {
    const { ende } = pt.zeitraum('29.03.2026 00:00', '29.03.2026');
    assert.strictEqual(new Date(ende).toISOString(), '2026-03-29T22:00:00.000Z');
  });
  await check('berlinZuDatum: 31.02. ungültig', () => assert.throws(() => vg.berlinZuDatum('31.02.2026'), /ungültig/));
  await check('Vorgangs-ID: neue 8 Zeichen, alte 4 Zeichen gültig', () => {
    assert.match(vg.neueVorgangsId(), /^V\d{6}-\d{4}-[0-9A-F]{8}$/);
    assert.ok(vg.VORGANG_RE.test('V261109-1355-57E3'));
  });
  await check('Hängende Änderung blockiert neuen Schreibzugriff', async () => {
    Object.assign(bestand, { 91: { A1_NR: '91', A1_LIEFNR: '9999', A1_AUS1: 'a' } });
    vg.protokolliere({ zeit: new Date().toISOString(), login: 'test', vorgang: 'V-ALT', artikelnr: '91', status: 'wartet – Artikel in WinMAX gesperrt', diffs: [d('A1_AUS1', 'a', 'b')] });
    const r = await lauf([diff('91', 'A1_AUS1', 'a', 'x')]);
    assert.strictEqual(r.anhalten, 'sperre');
    assert.strictEqual(bestand[91].A1_AUS1, 'a');
    assert.match(r.ergebnisse[0].status, /hängende Änderung/);
  });
  await check('Hängende Änderung inzwischen angekommen -> Schreiben erlaubt', async () => {
    Object.assign(bestand, { 92: { A1_NR: '92', A1_LIEFNR: '9999', A1_AUS1: 'b' } });
    vg.protokolliere({ zeit: new Date().toISOString(), login: 'test', artikelnr: '92', status: 'wartet – Artikel in WinMAX gesperrt', diffs: [d('A1_AUS1', 'a', 'b')] });
    const r = await lauf([diff('92', 'A1_AUS1', 'b', 'c')]);
    assert.strictEqual(r.anhalten, null);
    assert.strictEqual(bestand[92].A1_AUS1, 'c');
  });
  await check('Zeitbudget wird auch nach dem Warten auf die Artikel-Sperre geprüft', async () => {
    Object.assign(bestand, { 93: { A1_NR: '93', A1_LIEFNR: '9999', A1_AUS1: 'a' } });
    let n = 0;
    const steuerung = { anhalten: () => (n++ >= 1 ? 'zeit' : null) }; // vor der Sperre ok, in der Sperre abgelaufen
    const r = await lauf([diff('93', 'A1_AUS1', 'a', 'x')], steuerung);
    assert.strictEqual(r.anhalten, 'zeit');
    assert.deepStrictEqual(r.offen.map((a) => a.artikelnr), ['93']);
    assert.strictEqual(bestand[93].A1_AUS1, 'a');
  });

  await check('Ankunft hängender Änderungen: Felder und Teile', () => {
    const fz = { diffs: [{ teil: null, feld: 'A1_AUS1', alt: 'a', neu: 'b', dezimal: false }] };
    assert.ok(art.haengendAngekommen(fz, { A1_AUS1: 'b' }));
    assert.ok(!art.haengendAngekommen(fz, { A1_AUS1: 'a' }));
    const tz = { aktion: 'teile_anlegen', teileVorher: ['10'], neueTeile: [{ felder: { A2_MODELL: 'Beleuchtung' } }] };
    assert.ok(art.haengendAngekommen(tz, { TEILE: { 10: { A2_MODELL: 'Korpus' }, 20: { A2_MODELL: 'Beleuchtung' } } }));
    assert.ok(!art.haengendAngekommen(tz, { TEILE: { 10: { A2_MODELL: 'Korpus' } } }));
    assert.ok(!art.haengendAngekommen({ status: 'wartet' }, { A1_AUS1: 'b' })); // ohne Nachweis: nein
  });

  // --- Ausgabe ---
  await check('Tagesübersicht fasst Vorgänge zusammen', () => {
    const u = pt.tagesUebersicht([
      { zeit: '2026-11-09T10:00:00Z', vorgang: 'V1', aktion: 'vorgang_start', typ: 'aendern' },
      { zeit: '2026-11-09T10:00:01Z', vorgang: 'V1', artikelnr: '1', status: 'gespeichert' },
      { zeit: '2026-11-09T10:00:02Z', vorgang: 'V1', artikelnr: '2', status: 'übersprungen' },
      { zeit: '2026-11-09T10:00:03Z', vorgang: 'V1', aktion: 'vorgang_ende', status: 'fertig' },
      { zeit: '2026-11-09T09:00:00Z', artikelnr: '3', status: 'gespeichert', diffs: [] },
      { zeit: '2026-11-09T09:00:00Z', aktion: 'bild_download', artikelnr: '3' },
    ]);
    assert.strictEqual(u.vorgaenge.length, 1);
    assert.deepStrictEqual(u.vorgaenge[0].ergebnisse, { gespeichert: 1, übersprungen: 1 });
    assert.strictEqual(u.vorgaenge[0].artikel, 2);
    assert.strictEqual(u.ohne_vorgangs_id.anzahl, 1);
  });
  await check('zeileKurz Feldänderung', () => {
    const k = pt.zeileKurz({ zeit: '2026-11-09T10:00:00Z', artikelnr: '1', status: 'gespeichert', diffs: [d('A1_AUS1', 'a', 'b', { bezeichnung: 'Ausführung-1' })] });
    assert.deepStrictEqual(k.aenderungen, ['Ausführung-1 (A1_AUS1): "a" → "b"']);
  });

  Object.assign(winmax, original);
  await Promise.all(offen);
  console.log(`${ok} Tests ok${process.exitCode ? ' – mit FEHLERN' : ''}`);
  fs.rmSync(tmp, { recursive: true, force: true });
})();
