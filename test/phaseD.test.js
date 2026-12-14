// Tests für Phase D (Bilder im Stapel): bilder_stapel_vorschau, Ausführung über artikel_bild_aendern (Halt beim ersten
// Problem, Zeitbudget mit Fortsetzung, Prüfsumme auf der Platte), vonUpload in der Einzelvorschau und die Rücknahme
// eines Stapels. Ohne WinMAX: Artikel und Dokumentenablage werden im Speicher nachgebildet, die Werkzeuge laufen über
// einen MCP-Client. Braucht sharp, express und das MCP-SDK (node_modules). Aufruf: node test/phaseD.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
process.env.WINMAX_WRITE_USER = process.env.WINMAX_WRITE_USER || 'test';
process.env.WINMAX_WRITE_PASS = process.env.WINMAX_WRITE_PASS || 'test';
// Nie den echten WinMAX-Server ansprechen – auch nicht, falls ein Aufruf nicht ersetzt ist
process.env.WINMAX_BASE_URL = 'http://127.0.0.1:9';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phased-'));
process.env.ARTIKELPFLEGE_LOG = path.join(tmp, 'log.jsonl');

const sharp = require('sharp');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const winmax = require('../src/winmaxClient');
const vg = require('../src/vorgang');
const kb = require('../src/kontrollbilder');
const bu = require('../src/bildUploads');
const { registerBildTools, _test: bt } = require('../src/bildTools');
const { registerProtokollTools } = require('../src/protokollTools');

bu._test.setzeAblage(path.join(tmp, 'bilder'));
const LOGIN = 'artikelpflege';

let ok = 0;
async function check(name, fn) {
  try {
    await fn();
    ok++;
  } catch (e) {
    console.error(`FEHLER ${name}: ${e.stack || e.message}`);
    process.exitCode = 1;
  }
}

// --- WinMAX im Speicher ---
const artikelDB = {};
const ablage = {}; // nr -> Map(pfad -> { ordner, datei, daten, geaendert })
const geloescht = []; // Pfade aller Löschaufrufe ("nr:pfad")
let uhr = 1000;
let hochladenVerhalten = async () => {};
const typVon = (n) => (/\.png$/i.test(n) ? 'image/png' : /\.jpe?g$/i.test(n) ? 'image/jpeg' : 'application/pdf');
const pfadVon = (ordner, datei) => (ordner ? `${ordner}/${datei}` : datei);
function lege(nr, pfad, daten) {
  const i = pfad.lastIndexOf('/');
  ablage[nr] = ablage[nr] || new Map();
  ablage[nr].set(pfad, { ordner: i < 0 ? '' : pfad.slice(0, i), datei: pfad.slice(i + 1), daten: Buffer.from(daten), geaendert: ++uhr });
}
function artikel(nr, felder = {}) {
  artikelDB[nr] = { A1_NR: nr, A1_LIEFNR: '9999', A1_BEZEICHNUNG: 'Sofa', A1_MODELL: `Elba ${nr}`, A1_AUS1: 'Cord grün', A1_WEBSPERRE: '0', ...felder };
  ablage[nr] = ablage[nr] || new Map();
}
const dateien = (nr) => [...(ablage[nr] || new Map()).keys()].sort();
const inhalt = (nr, pfad) => ablage[nr].get(pfad).daten;

winmax.xcrArtikel = async (nr) => (artikelDB[nr] ? JSON.parse(JSON.stringify(artikelDB[nr])) : null);
winmax.xcrDokumente = async (nr) => {
  const baum = {};
  let i = 0;
  for (const d of (ablage[nr] || new Map()).values()) {
    const e = {
      FileName: d.datei, FileType: typVon(d.datei), FileSize: d.daten.length, FileLastmod: d.geaendert,
      Call: `XCALIBUR/ARTIKELDOKUMENT/${[nr, d.ordner, d.datei].filter(Boolean).join('_^_')}`,
    };
    if (d.ordner) {
      baum[d.ordner] = baum[d.ordner] || {};
      baum[d.ordner][i++] = e;
    } else {
      baum[i++] = e;
    }
  }
  return baum;
};
function ausCall(call) {
  const teile = call.split('_^_');
  return { nr: teile[0], pfad: teile.slice(1).join('/') };
}
winmax.xcrDatei = async (call) => {
  const { nr, pfad } = ausCall(call);
  const d = ablage[nr] && ablage[nr].get(pfad);
  return d ? Buffer.from(d.daten) : Buffer.from('[{"ERROR":"Datei nicht gefunden"}]');
};
winmax.xcrDokumentHochladen = async (nr, { FileName, FileDir, FileContent }) => {
  await hochladenVerhalten(nr, FileName);
  lege(nr, pfadVon(FileDir, FileName), Buffer.from(FileContent, 'base64'));
  return null;
};
winmax.xcrDokumentLoeschen = async (call) => {
  const { nr, pfad } = ausCall(call);
  geloescht.push(`${nr}:${pfad}`);
  if (ablage[nr]) ablage[nr].delete(pfad);
  return null;
};
for (const f of ['xcrArtikelAendern', 'xcrArtikelAnlegen', 'xcrArtikelsuche', 'xcrLesen']) {
  winmax[f] = async () => { throw new Error(`${f} im Test nicht erwartet`); };
}

// --- Testbilder ---
let farbe = 0;
const naechsteFarbe = () => { farbe++; return { r: (farbe * 37) % 256, g: (farbe * 91) % 256, b: (farbe * 53) % 256 }; };
const jpg = (b = 1200, h = 900) => sharp({ create: { width: b, height: h, channels: 3, background: naechsteFarbe() } }).jpeg({ quality: 90 }).toBuffer();
// PNG mit echter Transparenz (bleibt für WinMAX PNG); ohne Transparenz würde der Connector daraus ein JPG machen
const png = (b = 1000, h = 1000) => sharp({ create: { width: b, height: h, channels: 4, background: { ...naechsteFarbe(), alpha: 0.6 } } }).png().toBuffer();
// PNG mit Rauschen und Transparenz über 5 MB: bleibt auch für WinMAX aufbereitet über 5 MB (verlustfrei)
function grossesPng(b = 1500, h = 1300) {
  const roh = Buffer.alloc(b * h * 4);
  for (let i = 0; i < roh.length; i++) roh[i] = (Math.random() * 256) | 0;
  return sharp(roh, { raw: { width: b, height: h, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

let ticket = null;
async function hochladen(name, daten, login = LOGIN) {
  if (!ticket || login !== LOGIN) {
    const t = bu.neuesBildTicket(login, { anzahl: 200 });
    if (login !== LOGIN) {
      const r = await bu.nimmBildAn(t.token, name, daten);
      return r.ergebnis.bild_id;
    }
    ticket = t;
  }
  const r = await bu.nimmBildAn(ticket.token, name, daten);
  assert.ok(r.ergebnis, `Upload ${name}: ${r.fehler}`);
  return r.ergebnis.bild_id;
}

// --- MCP ---
async function verbinde() {
  const server = new McpServer({ name: 't', version: '0' });
  registerBildTools(server, { userId: LOGIN });
  registerProtokollTools(server, { userId: LOGIN });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(ct);
  return client;
}
let client;
async function ruf(name, args) {
  const r = await client.callTool({ name, arguments: args });
  let json = null;
  try {
    json = JSON.parse(r.content[0].text);
  } catch {
    /* Fehlertext */
  }
  return { r, json, text: r.content[0].text, bilder: r.content.filter((c) => c.type === 'image') };
}
const protokoll = () => vg.leseProtokoll();

(async () => {
  client = await verbinde();

  // ---------------------------------------------------------------------------------------------
  // Glücklicher Weg: 3 Artikel, bisheriges Hauptbild verliert nur die Rolle, gleiches Bild wird übersprungen
  // ---------------------------------------------------------------------------------------------
  const altHaupt = await jpg(900, 900);
  const schonDa = await jpg(1000, 800);
  artikel('1001', { A1_WEBSPERRE: '1' });
  lege('1001', 'WebShop/Hauptbild_Alt.jpg', altHaupt);
  artikel('1002');
  lege('1002', 'WebShop/schon-da.jpg', schonDa);
  artikel('1003', { A1_AUS1: '' });
  const bildA = await jpg(1200, 900);
  const bildB = await png(1000, 1000);
  const bildC = await jpg(600, 400); // kleiner als 800 px
  const bildD = await sharp({ create: { width: 1000, height: 900, channels: 3, background: naechsteFarbe() } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const idA = await hochladen('mdb_A.jpg', bildA);
  const idB = await hochladen('mdb_B.png', bildB);
  const idC = await hochladen('mdb_C.jpg', bildC);
  const idD = await hochladen('mdb_D.jpg', bildD);
  const idE = await hochladen('mdb_E.jpg', schonDa); // liegt schon an 1002

  let vorschau1;
  await check('Stapel-Vorschau: 3 Artikel, Code, Kontrollbild', async () => {
    vorschau1 = await ruf('bilder_stapel_vorschau', {
      zuordnungen: [
        { artikelnr: '1001', bilder: [{ bild_id: idA, rolle: 'hauptbild' }] },
        { artikelnr: '1002', bilder: [{ bild_id: idB }, { bild_id: idE }] },
        { artikelnr: '1003', bilder: [{ bild_id: idC, rolle: 'hauptbild' }, { bild_id: idD.toLowerCase(), dateiname: 'Seitenansicht' }] },
      ],
    });
    const j = vorschau1.json;
    assert.ok(!vorschau1.r.isError, vorschau1.text);
    assert.match(j.bestaetigungscode, /^[0-9A-F]{8}$/);
    assert.match(j.status, /^VORSCHAU/);
    assert.match(j.naechster_schritt, new RegExp(`artikel_bild_aendern mit dem Code ${j.bestaetigungscode}`));
    assert.match(j.naechster_schritt, /NICHT zusätzlich im Chat/);
    assert.strictEqual(j.artikel.length, 3);
    // Ausführung 1 (Farbe) ungekürzt in der Zeile je Artikel, Pixelmaße im Text
    assert.ok(j.artikel[0].startsWith('1001 Sofa Elba 1001 (Ausführung 1: Cord grün): '), j.artikel[0]);
    assert.match(j.artikel[0], /aus Upload B[0-9A-F]{12} \(mdb_A\.jpg\): unverändert \(\d+ KB 1200×900 JPG\)/);
    assert.ok(j.artikel[2].startsWith('1003 Sofa Elba 1003 (Ausführung 1 leer): '), j.artikel[2]);
    assert.strictEqual(j.nicht_uebernommen, undefined);
    // Kontrollbild: 1 Blatt (bisher 1001 + A, B, C, D = 5 Kacheln) als JPEG
    assert.strictEqual(vorschau1.bilder.length, 1);
    assert.strictEqual(vorschau1.bilder[0].mimeType, 'image/jpeg');
    const m = await sharp(Buffer.from(vorschau1.bilder[0].data, 'base64')).metadata();
    assert.strictEqual(m.format, 'jpeg');
    assert.ok(m.width > 500 && m.height > 200, `${m.width}x${m.height}`);
    assert.match(j.kontrollbilder, /^1 Kontrollbild mit 5 Kacheln folgt/);
  });
  await check('Stapel-Vorschau: auffällig (klein, EXIF), Hinweise (übersprungen, Webshop)', () => {
    const j = vorschau1.json;
    assert.ok(j.auffaellig.some((a) => a.startsWith('1003: ') && /kleiner als 800 px/.test(a)), JSON.stringify(j.auffaellig));
    // EXIF-Drehung: für WinMAX gerade gedreht – nur Hinweis, nicht mehr auffällig
    assert.ok(!j.auffaellig.some((a) => /EXIF/.test(a)), JSON.stringify(j.auffaellig));
    assert.ok(j.hinweise.some((h) => h.startsWith('1003: Seitenansicht.jpg: ') && /wird für WinMAX gerade gedreht \(EXIF 6\)/.test(h)), JSON.stringify(j.hinweise));
    assert.match(j.artikel[2], /Seitenansicht\.jpg aus Upload B[0-9A-F]{12} \(mdb_D\.jpg\): Original \d+ KB 1000×900 JPG → WinMAX \d+ KB 900×1000 JPG \(gerade gedreht \(EXIF 6\)\)/);
    assert.deepStrictEqual([j.groessen.bilder, j.groessen.aufbereitet], [4, 1]);
    assert.ok(j.hinweise.some((h) => h.startsWith('1002: ') && /schon gleich als WebShop\/schon-da\.jpg am Artikel – übersprungen/.test(h)), JSON.stringify(j.hinweise));
    assert.ok(j.hinweise.some((h) => /Webshop/.test(h) && /1001/.test(h)));
    // ohne doppelten Namen kein Hinweis darauf
    assert.ok(!JSON.stringify(j).includes('Name auch bei'), 'kein falscher Hinweis auf doppelten Namen');
  });
  await check('Stapel-Vorschau: gespeicherter Code ohne Bilddaten, Plan wie Einzelvorschau', () => {
    const v = bt.vorschauen.get(vorschau1.json.bestaetigungscode);
    assert.strictEqual(v.typ, 'bild_stapel');
    assert.strictEqual(v.userId, LOGIN);
    assert.ok(v.ablauf > Date.now() + 14 * 60 * 1000);
    assert.deepStrictEqual(v.artikel.map((a) => a.artikelnr), ['1001', '1002', '1003']);
    for (const a of v.artikel) {
      assert.strictEqual(a.aktion, 'hochladen');
      assert.ok(Array.isArray(a.stand));
      for (const s of a.schritte) {
        assert.strictEqual(s.daten, undefined, 'keine Bilddaten im Speicher');
        assert.notStrictEqual(s.art, 'loeschen', 'im Stapel wird nie gelöscht');
        if (s.art === 'hochladen') {
          assert.strictEqual(s.ordner, 'WebShop');
          assert.match(s.upload.id, /^B[0-9A-F]{12}$/);
          assert.strictEqual(s.sha256.length, 64);
        }
      }
    }
    const [a1, a2, a3] = v.artikel;
    // 1001: bisheriges Hauptbild verliert nur die Rolle, dann neues Hauptbild mit Standardnamen
    assert.deepStrictEqual(a1.schritte.map((s) => [s.art, s.dok ? s.dok.pfad : s.datei, s.nach]), [
      ['umbenennen', 'WebShop/Hauptbild_Alt.jpg', 'Alt.jpg'],
      ['hochladen', 'Hauptbild_Sofa-Elba-1001-1001.jpg', undefined],
    ]);
    assert.deepStrictEqual(a1.vergebeneRollen, ['hauptbild']);
    assert.strictEqual(a1.schritte[1].sha256, sha(bildA));
    // 1002: nur B (E liegt schon da)
    assert.deepStrictEqual(a2.schritte.map((s) => s.datei), ['Sofa-Elba-1002-1002.png']);
    // 1003: Hauptbild C, D mit eigenem Namen (bild_id klein geschrieben gilt)
    assert.deepStrictEqual(a3.schritte.map((s) => s.datei), ['Hauptbild_Sofa-Elba-1003-1003.jpg', 'Seitenansicht.jpg']);
    assert.strictEqual(a3.schritte[1].upload.id, idD);
  });

  let vorgang1;
  await check('Ausführung Stapel: alle erledigt, ein Vorgang, Rolle entfernt statt gelöscht', async () => {
    const vorherGeloescht = geloescht.length;
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: vorschau1.json.bestaetigungscode });
    assert.ok(!r.r.isError, r.text);
    const j = r.json;
    vorgang1 = j.vorgang;
    assert.match(vorgang1, vg.VORGANG_RE);
    assert.strictEqual(j.status, 'fertig');
    assert.deepStrictEqual(j.artikel.map((a) => [a.artikelnr, a.status]), [['1001', 'erledigt'], ['1002', 'erledigt'], ['1003', 'erledigt']]);
    assert.strictEqual(j.angehalten, undefined);
    // Inhalte stimmen; das bisherige Hauptbild ist unter neuem Namen mit gleichem Inhalt erhalten
    assert.deepStrictEqual(dateien('1001'), ['WebShop/Alt.jpg', 'WebShop/Hauptbild_Sofa-Elba-1001-1001.jpg']);
    assert.ok(inhalt('1001', 'WebShop/Alt.jpg').equals(altHaupt));
    assert.ok(inhalt('1001', 'WebShop/Hauptbild_Sofa-Elba-1001-1001.jpg').equals(bildA));
    assert.deepStrictEqual(dateien('1002'), ['WebShop/Sofa-Elba-1002-1002.png', 'WebShop/schon-da.jpg']);
    // EXIF-gedrehtes Bild: geschrieben wird die gerade gedrehte WinMAX-Fassung (ohne EXIF-Drehung)
    const seite = inhalt('1003', 'WebShop/Seitenansicht.jpg');
    assert.ok(seite.equals((await kb.fuerWinmax(bildD)).daten));
    const ms = await sharp(seite).metadata();
    assert.deepStrictEqual([ms.width, ms.height, ms.orientation], [900, 1000, undefined]);
    assert.ok(inhalt('1002', 'WebShop/Sofa-Elba-1002-1002.png').equals(bildB), 'PNG mit Transparenz bleibt unverändert');
    // Gelöscht wurde nur das Original der Umbenennung
    assert.deepStrictEqual(geloescht.slice(vorherGeloescht), ['1001:WebShop/Hauptbild_Alt.jpg']);
    // Code verbraucht
    assert.ok(!bt.vorschauen.has(vorschau1.json.bestaetigungscode));
    const z = protokoll().filter((x) => x.vorgang === vorgang1);
    assert.deepStrictEqual(z.map((x) => x.aktion), ['vorgang_start', 'bild_hochladen', 'bild_hochladen', 'bild_hochladen', 'vorgang_ende']);
    assert.strictEqual(z[0].typ, 'bild_stapel');
    assert.deepStrictEqual(z[0].artikel, ['1001', '1002', '1003']);
    assert.match(z[1].schritte[1].quelle, new RegExp(`Upload ${idA} \\(mdb_A\\.jpg\\)`));
  });
  await check('Ausführung: Code nur einmal', async () => {
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: vorschau1.json.bestaetigungscode });
    assert.ok(r.r.isError);
    assert.match(r.text, /unbekannt oder abgelaufen/);
  });

  // ---------------------------------------------------------------------------------------------
  // Rücknahme eines Stapels: ganzer Vorgang und Auswahl einzelner Artikel
  // ---------------------------------------------------------------------------------------------
  await check('Rücknahme-Vorschau: ganzer Stapel-Vorgang (3 Artikel, Uploads + Rolle)', async () => {
    const r = await ruf('ruecknahme_vorschau', { vorgang: vorgang1 });
    assert.ok(!r.r.isError, r.text);
    const j = r.json;
    assert.ok(j.bestaetigungscode);
    assert.deepStrictEqual(j.bilder_zuruecknehmen.map((b) => b.artikelnr), ['1001', '1002', '1003']);
    const s1 = j.bilder_zuruecknehmen[0].schritte;
    assert.deepStrictEqual(s1.map((s) => s.art), ['löschen (unwiderruflich)', 'umbenennen']);
    assert.strictEqual(s1[0].datei, 'WebShop/Hauptbild_Sofa-Elba-1001-1001.jpg');
    assert.deepStrictEqual([s1[1].von, s1[1].nach], ['WebShop/Alt.jpg', 'WebShop/Hauptbild_Alt.jpg']);
    assert.strictEqual(j.bilder_zuruecknehmen[2].schritte.length, 2);
    assert.strictEqual(j.konflikte, undefined);
  });
  await check('Rücknahme: nur ein Artikel des Stapels (vorgang + artikelnummern)', async () => {
    const v = await ruf('ruecknahme_vorschau', { vorgang: vorgang1, artikelnummern: ['1001'] });
    assert.ok(!v.r.isError, v.text);
    assert.deepStrictEqual(v.json.bilder_zuruecknehmen.map((b) => b.artikelnr), ['1001']);
    assert.match(v.json.quelle, /nur Artikel 1001/);
    const r = await ruf('ruecknahme', { bestaetigungscode: v.json.bestaetigungscode });
    assert.ok(!r.r.isError, r.text);
    assert.deepStrictEqual(dateien('1001'), ['WebShop/Hauptbild_Alt.jpg']);
    assert.ok(inhalt('1001', 'WebShop/Hauptbild_Alt.jpg').equals(altHaupt));
    // die anderen Artikel unverändert
    assert.deepStrictEqual(dateien('1002'), ['WebShop/Sofa-Elba-1002-1002.png', 'WebShop/schon-da.jpg']);
  });
  await check('Rücknahme: fremder Artikel in der Auswahl -> Fehler', async () => {
    const v = await ruf('ruecknahme_vorschau', { vorgang: vorgang1, artikelnummern: ['1001', '9999'] });
    assert.ok(v.r.isError);
    assert.match(v.text, /9999 kommt in Vorgang/);
  });
  await check('Rücknahme: übrige Artikel des Stapels, geänderter Upload bleibt stehen', async () => {
    // 1003/Seitenansicht wurde inzwischen ersetzt -> wird nicht gelöscht (Prüfsumme)
    lege('1003', 'WebShop/Seitenansicht.jpg', await jpg(300, 300));
    const v = await ruf('ruecknahme_vorschau', { vorgang: vorgang1, artikelnummern: ['1002', '1003'] });
    assert.ok(!v.r.isError, v.text);
    assert.deepStrictEqual(v.json.bilder_zuruecknehmen.map((b) => [b.artikelnr, b.schritte.map((s) => s.datei)]), [
      ['1002', ['WebShop/Sofa-Elba-1002-1002.png']],
      ['1003', ['WebShop/Hauptbild_Sofa-Elba-1003-1003.jpg']],
    ]);
    assert.ok(v.json.konflikte.some((k) => /1003: WebShop\/Seitenansicht\.jpg: Inhalt weicht/.test(k)));
    const r = await ruf('ruecknahme', { bestaetigungscode: v.json.bestaetigungscode });
    assert.ok(!r.r.isError, r.text);
    assert.deepStrictEqual(dateien('1002'), ['WebShop/schon-da.jpg']);
    assert.deepStrictEqual(dateien('1003'), ['WebShop/Seitenansicht.jpg']);
  });

  // ---------------------------------------------------------------------------------------------
  // Ausschlüsse: unbekannt, fremd, doppelt, über 5 MB, Rolle doppelt – übrige Artikel bekommen trotzdem einen Code
  // ---------------------------------------------------------------------------------------------
  for (const nr of ['2001', '2002', '2003', '2004', '2005', '2006', '2007']) artikel(nr);
  const idF = await hochladen('mdb_F.jpg', await jpg(1000, 1000));
  const idG = await hochladen('mdb_G.jpg', await jpg(1100, 1000));
  const idH = await hochladen('mdb_H.jpg', await jpg(1100, 900));
  const idI = await hochladen('mdb_I.jpg', await jpg(1100, 800));
  const idFremd = await hochladen('fremd.jpg', await jpg(1000, 700), 'anderer');
  // über 5 MB auch nach der Aufbereitung: PNG mit Transparenz (bleibt verlustfrei PNG)
  const idGross = await hochladen('riesig.png', await grossesPng());
  let vorschau2;
  await check('Stapel-Vorschau: Ausschlüsse je Artikel, Rest bekommt Code', async () => {
    vorschau2 = await ruf('bilder_stapel_vorschau', {
      zuordnungen: [
        { artikelnr: '2001', bilder: [{ bild_id: 'BFFFFFFFFFFFF' }] },
        { artikelnr: '2002', bilder: [{ bild_id: idF, rolle: 'hauptbild' }] },
        { artikelnr: '2003', bilder: [{ bild_id: idF }] },
        { artikelnr: '2004', bilder: [{ bild_id: idGross }] },
        { artikelnr: '2005', bilder: [{ bild_id: idG, rolle: 'hauptbild' }, { bild_id: idH, rolle: 'hauptbild' }] },
        { artikelnr: '2006', bilder: [{ bild_id: idI, rolle: 'hauptbild' }] },
        { artikelnr: '2007', bilder: [{ bild_id: idFremd }] },
      ],
    });
    assert.ok(!vorschau2.r.isError, vorschau2.text);
    const j = vorschau2.json;
    assert.ok(j.bestaetigungscode);
    const nu = Object.fromEntries(j.nicht_uebernommen.map((n) => [n.artikelnr, n.grund.join(' | ')]));
    assert.deepStrictEqual(Object.keys(nu).sort(), ['2001', '2002', '2003', '2004', '2005', '2007']);
    assert.match(nu['2001'], /unbekannt oder abgelaufen/);
    assert.match(nu['2002'], /mehreren Artikeln zugeordnet \(2002, 2003\).*mehrfach_erlaubt/);
    assert.match(nu['2003'], /mehreren Artikeln zugeordnet/);
    assert.match(nu['2004'], /größer als 5 MB/);
    assert.match(nu['2005'], /Rolle mehrfach vergeben: Hauptbild/);
    assert.match(nu['2007'], /anderen Login/);
    const v = bt.vorschauen.get(j.bestaetigungscode);
    assert.deepStrictEqual(v.artikel.map((a) => a.artikelnr), ['2006']);
    assert.strictEqual(j.artikel.length, 1);
    assert.strictEqual(vorschau2.bilder.length, 1);
  });
  await check('Stapel-Vorschau: dasselbe Bild zweimal im selben Artikel ist ein Fehler', async () => {
    const r = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2006', bilder: [{ bild_id: idG }, { bild_id: idG.toLowerCase() }] }] });
    assert.ok(!r.r.isError, r.text);
    assert.strictEqual(r.json.bestaetigungscode, null);
    assert.match(r.json.nicht_uebernommen[0].grund.join(' '), /Dasselbe Bild mehrfach für diesen Artikel/);
    assert.match(r.json.status, /Kein Artikel übernehmbar/);
    assert.strictEqual(r.bilder.length, 0);
  });
  await check('Stapel-Vorschau: mehrfach_erlaubt lässt dasselbe Bild an mehreren Artikeln zu (auffällig)', async () => {
    const r = await ruf('bilder_stapel_vorschau', {
      zuordnungen: [{ artikelnr: '2002', bilder: [{ bild_id: idF, rolle: 'hauptbild' }] }, { artikelnr: '2003', bilder: [{ bild_id: idF, rolle: 'hauptbild' }] }],
      mehrfach_erlaubt: [idF],
    });
    assert.ok(r.json.bestaetigungscode, r.text);
    assert.strictEqual(r.json.nicht_uebernommen, undefined);
    assert.ok(r.json.auffaellig.some((a) => /geht an 2 Artikel \(2002, 2003\) – laut mehrfach_erlaubt gewollt/.test(a)));
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });
  await check('Stapel-Vorschau: Artikel doppelt angegeben / Artikel fehlt / nur vorhandene Bilder', async () => {
    const d = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2006', bilder: [{ bild_id: idI }] }, { artikelnr: ' 2006', bilder: [{ bild_id: idG }] }] });
    assert.ok(d.r.isError);
    assert.match(d.text, /Artikel mehrfach angegeben: 2006/);
    const f = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2999', bilder: [{ bild_id: idI }] }, { artikelnr: 'abc', bilder: [{ bild_id: idG }] }] });
    const fg = Object.fromEntries(f.json.nicht_uebernommen.map((n) => [n.artikelnr, n.grund.join(' ')]));
    assert.match(fg['2999'], /Artikel nicht gefunden/);
    assert.match(fg.abc, /Ungültige Artikelnummer/);
    assert.strictEqual(f.json.bestaetigungscode, null);
    // Bild liegt schon gleich am Artikel (mit Rolle) -> ohne Änderung, kein Code
    lege('2001', 'WebShop/Hauptbild_x.jpg', bu._test.bilder.get(idH) && fs.readFileSync(bu._test.bilder.get(idH).datei));
    const o = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2001', bilder: [{ bild_id: idH, rolle: 'hauptbild' }] }] });
    assert.strictEqual(o.json.bestaetigungscode, null);
    assert.deepStrictEqual(o.json.ohne_aenderung, ['2001']);
    assert.match(o.json.status, /Nichts zu tun/);
    // gleiches Bild ohne die gewünschte Rolle -> auffällig
    lege('2001', 'WebShop/anders.jpg', fs.readFileSync(bu._test.bilder.get(idG).datei));
    const a = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2001', bilder: [{ bild_id: idG, rolle: 'preisschildbild' }] }] });
    assert.ok(a.json.auffaellig.some((x) => /Preisschildbild hat es dort aber nicht/.test(x)), JSON.stringify(a.json));
  });
  await check('Stapel-Vorschau: ohne sharp kein Code', async () => {
    const vorher = bt.vorschauen.size;
    kb._test.setzeSharp(null);
    try {
      const r = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2006', bilder: [{ bild_id: idI }] }] });
      assert.ok(r.r.isError);
      assert.match(r.text, /sharp nicht verfügbar/);
      assert.strictEqual(bt.vorschauen.size, vorher);
    } finally {
      kb._test.setzeSharp(undefined);
    }
  });
  await check('Stapel-Vorschau: hängende Änderung -> Artikel nicht übernommen', async () => {
    artikel('2008');
    vg.protokolliere({ zeit: new Date().toISOString(), login: LOGIN, vorgang: 'V-ALT', artikelnr: '2008', status: 'wartet – Artikel in WinMAX gesperrt', diffs: [{ teil: null, feld: 'A1_AUS1', alt: 'a', neu: 'b' }] });
    const r = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '2008', bilder: [{ bild_id: idI }] }, { artikelnr: '2007', bilder: [{ bild_id: idH }] }] });
    assert.deepStrictEqual(r.json.nicht_uebernommen.map((n) => n.artikelnr), ['2008']);
    assert.match(r.json.nicht_uebernommen[0].grund[0], /an einer Sperre/);
    assert.ok(r.json.bestaetigungscode);
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });
  await check('Speicher: Stapel-Vorschauen zählen keine Bilddaten', () => {
    assert.doesNotThrow(() => bt.speichereVorschau('TESTSTAP', { typ: 'bild_stapel', userId: LOGIN, ablauf: Date.now() + 1000, artikel: [{ artikelnr: '1', schritte: [{ art: 'hochladen', upload: { id: 'B1' } }] }] }));
    assert.ok(bt.vorschauen.has('TESTSTAP'));
    bt.vorschauen.delete('TESTSTAP');
  });

  // ---------------------------------------------------------------------------------------------
  // Ausführung: Halt beim ersten Artikel mit Problem
  // ---------------------------------------------------------------------------------------------
  await check('Ausführung: hält beim ersten fehlgeschlagenen Artikel an, Rest nicht ausgeführt', async () => {
    for (const nr of ['3001', '3002', '3003']) artikel(nr);
    const ids = [];
    for (const n of ['a', 'b', 'c']) ids.push(await hochladen(`h3${n}.jpg`, await jpg(1000, 1000)));
    const p = await ruf('bilder_stapel_vorschau', { zuordnungen: ['3001', '3002', '3003'].map((nr, i) => ({ artikelnr: nr, bilder: [{ bild_id: ids[i], rolle: 'hauptbild' }] })) });
    assert.ok(p.json.bestaetigungscode, p.text);
    hochladenVerhalten = async (nr) => { if (nr === '3002') throw new Error('WinMAX-API-Fehler 500'); };
    try {
      const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
      const j = r.json;
      assert.strictEqual(j.status, 'angehalten');
      assert.deepStrictEqual(j.artikel.map((a) => [a.artikelnr, a.status]), [['3001', 'erledigt'], ['3002', 'nicht ausgeführt']]);
      assert.deepStrictEqual(j.nicht_ausgefuehrt, ['3003']);
      assert.match(j.angehalten, /Fehler/);
      assert.match(j.naechster_schritt, /neue bilder_stapel_vorschau/);
      assert.strictEqual(j.fortsetzen, undefined);
      assert.deepStrictEqual(dateien('3003'), []);
      assert.deepStrictEqual(dateien('3002'), []);
      assert.ok(!bt.vorschauen.has(p.json.bestaetigungscode), 'kein Fortsetzen nach Fehler');
      const ende = protokoll().filter((x) => x.vorgang === j.vorgang && x.aktion === 'vorgang_ende')[0];
      assert.deepStrictEqual(ende.offen, ['3003']);
    } finally {
      hochladenVerhalten = async () => {};
    }
  });
  await check('Ausführung: Artikel seit der Vorschau verändert -> Halt, nichts an diesem Artikel', async () => {
    for (const nr of ['3101', '3102']) artikel(nr);
    const i1 = await hochladen('k1.jpg', await jpg(1000, 990));
    const i2 = await hochladen('k2.jpg', await jpg(1000, 980));
    const p = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '3101', bilder: [{ bild_id: i1 }] }, { artikelnr: '3102', bilder: [{ bild_id: i2 }] }] });
    lege('3101', 'WebShop/von-hand.jpg', await jpg(100, 100));
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.deepStrictEqual(r.json.artikel.map((a) => a.status), ['nicht ausgeführt']);
    assert.match(r.json.artikel[0].grund, /seit der Vorschau geändert/);
    assert.deepStrictEqual(r.json.nicht_ausgefuehrt, ['3102']);
    assert.deepStrictEqual(dateien('3102'), []);
  });

  // ---------------------------------------------------------------------------------------------
  // Zeitbudget: Fortsetzung mit demselben Code und demselben Vorgang
  // ---------------------------------------------------------------------------------------------
  await check('Zeitbudget: Rest bleibt unter demselben Code, Fortsetzung im selben Vorgang', async () => {
    for (const nr of ['4001', '4002', '4003']) artikel(nr);
    const ids = [];
    for (const n of ['a', 'b', 'c']) ids.push(await hochladen(`z4${n}.jpg`, await jpg(1000, 970)));
    const p = await ruf('bilder_stapel_vorschau', { zuordnungen: ['4001', '4002', '4003'].map((nr, i) => ({ artikelnr: nr, bilder: [{ bild_id: ids[i] }] })) });
    const code = p.json.bestaetigungscode;
    let n = 0;
    // je Artikel zwei Prüfungen (vor dem Artikel und in der Artikel-Sperre): 4001 läuft, vor 4002 ist das Budget um
    bt.setzeSteuerung(() => ({ anhalten: () => (n++ >= 2 ? 'zeit' : null) }));
    let erst;
    try {
      erst = (await ruf('artikel_bild_aendern', { bestaetigungscode: code })).json;
    } finally {
      bt.setzeSteuerung(null);
    }
    assert.deepStrictEqual(erst.artikel.map((a) => [a.artikelnr, a.status]), [['4001', 'erledigt']]);
    assert.deepStrictEqual(erst.nicht_ausgefuehrt, ['4002', '4003']);
    assert.match(erst.fortsetzen, new RegExp(`artikel_bild_aendern mit demselben Code ${code}`));
    const gemerkt = bt.vorschauen.get(code);
    assert.deepStrictEqual(gemerkt.artikel.map((a) => a.artikelnr), ['4002', '4003']);
    assert.strictEqual(gemerkt.vorgang, erst.vorgang);
    assert.ok(gemerkt.ablauf > Date.now() + 14 * 60 * 1000);
    assert.deepStrictEqual(dateien('4002'), []);
    const zweit = (await ruf('artikel_bild_aendern', { bestaetigungscode: code })).json;
    assert.strictEqual(zweit.vorgang, erst.vorgang);
    assert.strictEqual(zweit.status, 'fertig');
    assert.deepStrictEqual(zweit.artikel.map((a) => [a.artikelnr, a.status]), [['4002', 'erledigt'], ['4003', 'erledigt']]);
    const starts = protokoll().filter((x) => x.vorgang === erst.vorgang && x.aktion === 'vorgang_start');
    assert.deepStrictEqual(starts.map((x) => [x.fortsetzung, x.artikel]), [[undefined, ['4001', '4002', '4003']], [true, ['4002', '4003']]]);
    // Rücknahme über den ganzen Vorgang erfasst alle drei Artikel
    const rv = await ruf('ruecknahme_vorschau', { vorgang: erst.vorgang });
    assert.deepStrictEqual(rv.json.bilder_zuruecknehmen.map((b) => b.artikelnr), ['4001', '4002', '4003']);
  });
  await check('Abbruch durch den Client: zwischen Artikeln, Code verfällt', async () => {
    artikel('4101');
    const i1 = await hochladen('ab.jpg', await jpg(1000, 960));
    const p = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '4101', bilder: [{ bild_id: i1 }] }] });
    bt.setzeSteuerung(() => ({ anhalten: () => 'abgebrochen' }));
    try {
      const r = (await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode })).json;
      assert.deepStrictEqual(r.nicht_ausgefuehrt, ['4101']);
      assert.match(r.angehalten, /abgebrochen/);
    } finally {
      bt.setzeSteuerung(null);
    }
    assert.ok(!bt.vorschauen.has(p.json.bestaetigungscode));
    assert.deepStrictEqual(dateien('4101'), []);
  });

  // ---------------------------------------------------------------------------------------------
  // Prüfsumme auf der Platte: geänderte Datei bricht diesen Artikel ab – bevor die alte Rolle entfernt wird
  // ---------------------------------------------------------------------------------------------
  await check('Prüfsumme: geänderte Datei auf der Platte bricht den Artikel ab, nichts geändert', async () => {
    artikel('5001');
    artikel('5002');
    const alt = await jpg(900, 950);
    lege('5002', 'WebShop/Hauptbild_vorher.jpg', alt);
    const i1 = await hochladen('p1.jpg', await jpg(1000, 950));
    const i2 = await hochladen('p2.jpg', await jpg(1000, 940));
    const p = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '5001', bilder: [{ bild_id: i1, rolle: 'hauptbild' }] }, { artikelnr: '5002', bilder: [{ bild_id: i2, rolle: 'hauptbild' }] }] });
    assert.ok(p.json.bestaetigungscode, p.text);
    fs.writeFileSync(bu._test.bilder.get(i2).datei, await jpg(1000, 940)); // anderer Inhalt, gleicher Name
    const r = (await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode })).json;
    assert.deepStrictEqual(r.artikel.map((a) => [a.artikelnr, a.status]), [['5001', 'erledigt'], ['5002', 'nicht ausgeführt']]);
    assert.match(r.artikel[1].grund, /Prüfsumme weicht ab/);
    assert.deepStrictEqual(dateien('5002'), ['WebShop/Hauptbild_vorher.jpg'], 'bisheriges Hauptbild behält die Rolle');
    assert.ok(inhalt('5002', 'WebShop/Hauptbild_vorher.jpg').equals(alt));
    const z = protokoll().filter((x) => x.vorgang === r.vorgang && x.artikelnr === '5002');
    assert.deepStrictEqual(z.map((x) => x.status), ['nicht ausgeführt']);
  });

  // ---------------------------------------------------------------------------------------------
  // Einzelvorschau mit vonUpload
  // ---------------------------------------------------------------------------------------------
  await check('Einzelvorschau vonUpload: Kontrollbild, Code ohne Bilddaten, Ausführung schreibt das Original', async () => {
    artikel('6001');
    lege('6001', 'WebShop/Hauptbild_alt.jpg', await jpg(800, 800));
    const daten = await jpg(1300, 1000);
    const id = await hochladen('einzel.jpg', daten);
    const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '6001', aktion: 'hochladen', bilder: [{ vonUpload: id, rolle: 'hauptbild' }], bisherige: 'rolle_entfernen' });
    assert.ok(!p.r.isError, p.text);
    assert.strictEqual(p.bilder.length, 1, 'Kontrollbild');
    const v = bt.vorschauen.get(p.json.bestaetigungscode);
    const s = v.schritte.find((x) => x.art === 'hochladen');
    assert.strictEqual(s.daten, undefined);
    assert.deepStrictEqual(s.upload, { id, login: LOGIN });
    assert.match(p.json.schritte.find((x) => x.art === 'hochladen').quelle, new RegExp(`Upload ${id} \\(einzel\\.jpg\\)`));
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.ok(!r.r.isError, r.text);
    assert.strictEqual(r.json.status, 'erledigt');
    assert.ok(inhalt('6001', 'WebShop/Hauptbild_Sofa-Elba-6001-6001.jpg').equals(daten));
    assert.ok(dateien('6001').includes('WebShop/alt.jpg'));
  });
  await check('Einzelvorschau vonUpload: über 5 MB, fremd, zwei Quellen -> Fehler', async () => {
    const g = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '6001', aktion: 'hochladen', bilder: [{ vonUpload: idGross }] });
    assert.ok(g.r.isError);
    assert.match(g.text, /größer als 5 MB/);
    const f = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '6001', aktion: 'hochladen', bilder: [{ vonUpload: idFremd }] });
    assert.match(f.text, /anderen Login/);
    const z = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '6001', aktion: 'hochladen', bilder: [{ vonUpload: idI, url: 'https://example.com/a.jpg' }] });
    assert.match(z.text, /genau eine Quelle/);
  });
  await check('Einzelvorschau vonUpload: Datei vor der Ausführung geändert -> nichts geschrieben', async () => {
    artikel('6002');
    const id = await hochladen('einzel2.jpg', await jpg(1300, 990));
    const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '6002', aktion: 'hochladen', bilder: [{ vonUpload: id }] });
    fs.unlinkSync(bu._test.bilder.get(id).datei);
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.ok(r.r.isError);
    assert.match(r.text, /fehlt auf dem Server/);
    assert.deepStrictEqual(dateien('6002'), []);
  });

  // ---------------------------------------------------------------------------------------------
  // Kachelbeschriftung: Ausführung 1 (Farbe) in eigener Zeile – nicht hinter den Pixelmaßen weggekürzt
  // ---------------------------------------------------------------------------------------------
  // Fängt die Kacheln ab, die an kontaktabzug gehen (Beschriftung und Rahmen), und zeichnet sie trotzdem
  async function mitKachelSpion(fn) {
    const orig = kb.kontaktabzug;
    const kacheln = [];
    kb.kontaktabzug = async (k, opt) => {
      kacheln.push(...k.map((x) => ({ zeilen: x.zeilen, hervorheben: x.hervorheben })));
      return orig(k, opt);
    };
    try {
      return { r: await fn(), kacheln };
    } finally {
      kb.kontaktabzug = orig;
    }
  }
  await check('Kachelbeschriftung: Farbe eigene Zeile, bleibt bei der Kürzung lesbar, keine Pixelmaße', () => {
    const m = kb._test.blattMasse(1, bt.KONTROLLBILD);
    for (const farbe of ['Stoff Velours anthrazit', 'Mangoholz natur', 'Leder Torro Braun']) {
      const a = { A1_BEZEICHNUNG: 'Polstergarnitur 3-2-1', A1_MODELL: 'Montana XXL', A1_AUS1: farbe };
      for (const merkmale of [{}, { klein: true }, { klein: true, gedreht: true }]) {
        const zeilen = bt.kachelZeilen('50000002', a, 'Hauptbild', bt.neuKachelUnten(a, merkmale));
        assert.strictEqual(zeilen.length, 3, 'kontaktabzug zeichnet höchstens 3 Zeilen');
        assert.strictEqual(zeilen[0], '50000002 · Hauptbild');
        assert.strictEqual(zeilen[1], 'Polstergarnitur 3-2-1 Montana XXL');
        assert.ok(zeilen[2].startsWith(farbe), zeilen[2]);
        assert.ok(kb._test.kuerze(zeilen[2], m.maxZeichen).startsWith(farbe), `gekürzt: ${kb._test.kuerze(zeilen[2], m.maxZeichen)}`);
        assert.ok(!/\d+x\d+/.test(zeilen.join(' ')), 'Pixelmaße stehen im Text, nicht auf der Kachel');
      }
    }
    assert.strictEqual(bt.neuKachelUnten({ A1_AUS1: 'grau' }, { klein: true, gedreht: true }), 'grau · zu klein · gedreht');
    assert.strictEqual(bt.neuKachelUnten({ A1_AUS1: '  ' }, {}), '–');
    assert.strictEqual(bt.neuKachelUnten({ A1_AUS1: 'grau' }, { nameDoppelt: true }), 'grau · Name doppelt');
  });
  await check('Kachelbeschriftung im Stapel: Farbe je Artikel auf der Kachel und ungekürzt unter artikel', async () => {
    artikel('7101', { A1_AUS1: 'Mangoholz natur, Metall schwarz' });
    artikel('7102', { A1_AUS1: 'Stoff Velours anthrazit' });
    const i1 = await hochladen('farbe1.jpg', await jpg(1000, 930));
    const i2 = await hochladen('farbe2.jpg', await jpg(700, 500)); // klein -> Markierung hinter der Farbe
    const { r, kacheln } = await mitKachelSpion(() => ruf('bilder_stapel_vorschau', {
      zuordnungen: [{ artikelnr: '7101', bilder: [{ bild_id: i1, rolle: 'hauptbild' }] }, { artikelnr: '7102', bilder: [{ bild_id: i2 }] }],
    }));
    assert.ok(r.json.bestaetigungscode, r.text);
    assert.deepStrictEqual(kacheln.map((k) => k.zeilen), [
      ['7101 · Hauptbild', 'Sofa Elba 7101', 'Mangoholz natur, Metall schwarz'],
      ['7102 · ohne Rolle', 'Sofa Elba 7102', 'Stoff Velours anthrazit · zu klein'],
    ]);
    assert.deepStrictEqual(kacheln.map((k) => k.hervorheben), [false, true]);
    assert.ok(r.json.artikel[0].startsWith('7101 Sofa Elba 7101 (Ausführung 1: Mangoholz natur, Metall schwarz): '), r.json.artikel[0]);
    assert.match(r.json.artikel[1], /^7102 Sofa Elba 7102 \(Ausführung 1: Stoff Velours anthrazit\): .*unverändert \(\d+ KB 700×500 JPG\)/);
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });

  // ---------------------------------------------------------------------------------------------
  // Gleicher Dateiname, anderer Inhalt ("name_doppelt", Angaben aus bildUploads): auffällig, rot umrandet
  // ---------------------------------------------------------------------------------------------
  const DOPPELT_TEXT = 'Name auch bei B0000000000D1 (anderer Inhalt) – Zuordnung nur über bild_id';
  await check('name_doppelt: Erkennung aus den Bildangaben (Feld oder Hinweis)', () => {
    assert.strictEqual(bt.nameDoppelt({ hinweise: [] }), null);
    assert.strictEqual(bt.nameDoppelt({ hinweise: ['kleiner als 800 px an der längeren Kante – für den Webshop zu klein'] }), null);
    assert.strictEqual(bt.nameDoppelt(null), null);
    assert.strictEqual(bt.nameDoppelt({ hinweise: ['x', DOPPELT_TEXT] }), DOPPELT_TEXT);
    assert.strictEqual(bt.nameDoppelt({ name_doppelt: DOPPELT_TEXT }), DOPPELT_TEXT);
    assert.match(bt.nameDoppelt({ name_doppelt: true }), /Name auch bei einem anderen hochgeladenen Bild .*Zuordnung nur über bild_id/);
    assert.strictEqual(bt.nameDoppelt({ name_doppelt: undefined, hinweise: [] }), null);
    assert.strictEqual(bt.nameDoppelt({ name_doppelt: false, hinweise: [] }), null);
  });
  await check('name_doppelt im Stapel: Hinweis am Bild -> auffällig, rot umrandet, Code bleibt', async () => {
    artikel('7201', { A1_AUS1: 'Leder Torro Braun' });
    const id = await hochladen('front_7201.jpg', await jpg(1000, 920));
    bu._test.bilder.get(id).hinweise.push(DOPPELT_TEXT); // Angaben wie von bildUploads bei gleichem Namen gesetzt
    const { r, kacheln } = await mitKachelSpion(() => ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '7201', bilder: [{ bild_id: id, rolle: 'hauptbild' }] }] }));
    assert.ok(r.json.bestaetigungscode, r.text);
    const a = (r.json.auffaellig || []).filter((x) => x.includes('Name auch bei'));
    assert.strictEqual(a.length, 1, JSON.stringify(r.json.auffaellig));
    assert.ok(a[0].startsWith(`7201: Hauptbild_Sofa-Elba-7201-7201.jpg: Bild ${id} (front_7201.jpg) – ${DOPPELT_TEXT}.`), a[0]);
    assert.ok(!(r.json.hinweise || []).some((h) => h.includes('Name auch bei')), 'nicht doppelt unter hinweise');
    assert.deepStrictEqual(kacheln.map((k) => [k.zeilen[2], k.hervorheben]), [['Leder Torro Braun · Name doppelt', true]]);
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });
  await check('name_doppelt im Stapel: Feld name_doppelt (holeBildMeta ersetzt) -> auffällig', async () => {
    artikel('7202');
    const id = await hochladen('front_7202.jpg', await jpg(1000, 910));
    const orig = bu.holeBildMeta;
    bu.holeBildMeta = (bildId, login) => {
      const m = orig(bildId, login);
      return m.id === id ? { ...m, name_doppelt: 'Name auch bei B0000000000D5 (anderer Inhalt) – Zuordnung nur über bild_id' } : m;
    };
    let r;
    try {
      r = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '7202', bilder: [{ bild_id: id }] }] });
    } finally {
      bu.holeBildMeta = orig;
    }
    assert.ok(r.json.bestaetigungscode, r.text);
    assert.ok((r.json.auffaellig || []).some((x) => x.startsWith('7202: ') && /Name auch bei B0000000000D5 \(anderer Inhalt\) – Zuordnung nur über bild_id/.test(x)), JSON.stringify(r.json.auffaellig));
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });
  await check('name_doppelt: Prüfung aus bildUploads (nameDoppeltHinweis(id, login)) wird gefragt, Fehler dort schaden nicht', () => {
    assert.strictEqual(typeof bu.nameDoppeltHinweis, 'function', 'bildUploads exportiert nameDoppeltHinweis');
    const orig = bu.nameDoppeltHinweis;
    const aufrufe = [];
    try {
      bu.nameDoppeltHinweis = (id, login) => { aufrufe.push([id, login]); return id === 'B0000000000E1' ? 'Name auch bei B0000000000E2 (anderer Inhalt) – Zuordnung nur über bild_id' : undefined; };
      assert.match(bt.nameDoppelt({ id: 'B0000000000E1', hinweise: [] }, LOGIN), /^Name auch bei B0000000000E2 /);
      assert.strictEqual(bt.nameDoppelt({ id: 'B0000000000E3', hinweise: [] }, LOGIN), null);
      assert.strictEqual(bt.nameDoppelt({ id: 'B0000000000E4', hinweise: [DOPPELT_TEXT] }, LOGIN), DOPPELT_TEXT, 'Angaben am Bild zählen weiter');
      assert.deepStrictEqual(aufrufe[0], ['B0000000000E1', LOGIN]);
      bu.nameDoppeltHinweis = () => { throw new Error('kaputt'); };
      assert.strictEqual(bt.nameDoppelt({ id: 'B0000000000E1', hinweise: [] }, LOGIN), null);
    } finally {
      bu.nameDoppeltHinweis = orig;
    }
  });
  await check('name_doppelt echt: zwei verschiedene Bilder mit gleichem Dateinamen -> beide im Stapel auffällig', async () => {
    artikel('7301');
    artikel('7302');
    const erst = await hochladen('gleich_7301.jpg', await jpg(1000, 890));
    const zweit = await hochladen('gleich_7301.jpg', await jpg(1000, 880)); // gleicher Name, anderer Inhalt
    assert.notStrictEqual(erst, zweit);
    const r = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '7301', bilder: [{ bild_id: erst }] }, { artikelnr: '7302', bilder: [{ bild_id: zweit }] }] });
    assert.ok(r.json.bestaetigungscode, r.text);
    const a = r.json.auffaellig || [];
    assert.ok(a.some((x) => x.startsWith('7301: ') && x.includes(`Bild ${erst} (gleich_7301.jpg) – Name auch bei ${zweit} (anderer Inhalt)`)), JSON.stringify(a));
    assert.ok(a.some((x) => x.startsWith('7302: ') && x.includes(`Name auch bei ${erst} (anderer Inhalt)`)), JSON.stringify(a));
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });
  await check('name_doppelt in der Einzelvorschau (vonUpload): Hinweis, Ausführung 1 im Artikel', async () => {
    artikel('7203', { A1_AUS1: 'Cord blau' });
    const id = await hochladen('front_7203.jpg', await jpg(1000, 900));
    const orig = bu.holeBildMeta;
    bu.holeBildMeta = (bildId, login) => {
      const m = orig(bildId, login);
      return m.id === id ? { ...m, name_doppelt: DOPPELT_TEXT } : m;
    };
    let p;
    let kacheln;
    try {
      ({ r: p, kacheln } = await mitKachelSpion(() => ruf('artikel_bild_aendern_vorschau', { artikelnr: '7203', aktion: 'hochladen', bilder: [{ vonUpload: id }] })));
    } finally {
      bu.holeBildMeta = orig;
    }
    assert.ok(!p.r.isError, p.text);
    assert.deepStrictEqual(p.json.hinweise.filter((h) => h.includes('Name auch bei')), [`Bild 1: ${DOPPELT_TEXT}`]);
    assert.deepStrictEqual(p.json.artikel, { artikelnr: '7203', bezeichnung: 'Sofa Elba 7203', ausfuehrung_1: 'Cord blau' });
    assert.deepStrictEqual(kacheln.map((k) => [k.zeilen, k.hervorheben]), [[['7203 · Bild 1 ohne Rolle', 'Sofa Elba 7203', 'Cord blau · Name doppelt'], true]]);
    bt.vorschauen.delete(p.json.bestaetigungscode);
  });

  await client.close();
  await Promise.resolve();
  console.log(`${ok} Tests ok${process.exitCode ? ' – mit FEHLERN' : ''}`);
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error('FEHLER', e.stack || e.message);
  process.exitCode = 1;
});
