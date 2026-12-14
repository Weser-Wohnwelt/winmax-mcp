// Tests der Aufbereitung für WinMAX: kontrollbilder.fuerWinmax mit erzeugten Bildern und der Weg
// durch den Connector – Stapel- und Einzelvorschau, Ausführung, Rücknahme, abgelegte WinMAX-Fassung (fehlt/verändert),
// Vergleich mit vorhandenen Bildern, Kopie aus einem anderen Artikel und Download per URL. Ohne WinMAX und ohne Netz:
// Artikel, Dokumentenablage und https werden im Speicher nachgebildet. Braucht sharp, express und das MCP-SDK
// (node_modules). Aufruf: node test/komprimieren.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
process.env.WINMAX_WRITE_USER = process.env.WINMAX_WRITE_USER || 'test';
process.env.WINMAX_WRITE_PASS = process.env.WINMAX_WRITE_PASS || 'test';
// Nie den echten WinMAX-Server ansprechen – auch nicht, falls ein Aufruf nicht ersetzt ist
process.env.WINMAX_BASE_URL = 'http://127.0.0.1:9';
delete process.env.BILD_HOSTS;
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'komprimieren-'));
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

const ablageDir = path.join(tmp, 'bilder');
bu._test.setzeAblage(ablageDir);
const LOGIN = 'artikelpflege';
const MB = 1024 * 1024;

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
const messwerte = []; // für die Ausgabe am Ende
const merke = (name, original, w) => messwerte.push(`${name}: ${kb.groesseText(original.length)} → ${kb.winmaxText(w)}`);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// --- Testbilder ---
// Weichgezeichnetes Rauschen: komprimiert sich wie ein Foto (nicht wie eine Fläche und nicht wie reines Rauschen)
async function textur(b, h, { sigma = 40, blur = 1.2 } = {}) {
  const roh = await sharp({ create: { width: b, height: h, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma } } }).blur(blur).raw().toBuffer();
  return sharp(roh, { raw: { width: b, height: h, channels: 3 } });
}
let farbe = 0;
const naechsteFarbe = () => { farbe++; return { r: (farbe * 37) % 256, g: (farbe * 91) % 256, b: (farbe * 53) % 256 }; };
const flaeche = (b, h, hintergrund = naechsteFarbe(), kanaele = 3) => sharp({ create: { width: b, height: h, channels: kanaele, background: hintergrund } });
const pixel = async (buf, x, y) => [...(await sharp(buf).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
const nahe = (ist, soll, toleranz = 12) => ist.every((v, i) => Math.abs(v - soll[i]) <= toleranz);
// Baseline-JPEG: SOF0 vor dem ersten Scan, kein SOF2 (progressiv)
function sofMarker(b) {
  for (let i = 2; i + 4 <= b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) return m;
    if (m === 0xda) return null;
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// --- WinMAX im Speicher (wie phaseD.test.js), dazu jede geschriebene Datei mit Prüfsumme ---
const artikelDB = {};
const ablage = {}; // nr -> Map(pfad -> { ordner, datei, daten, geaendert })
const geschrieben = []; // { nr, pfad, bytes, sha256 }
let uhr = 1000;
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
  const daten = Buffer.from(FileContent, 'base64');
  geschrieben.push({ nr, pfad: pfadVon(FileDir, FileName), bytes: daten.length, sha256: sha(daten) });
  lege(nr, pfadVon(FileDir, FileName), daten);
  return null;
};
winmax.xcrDokumentLoeschen = async (call) => {
  const { nr, pfad } = ausCall(call);
  if (ablage[nr]) ablage[nr].delete(pfad);
  return null;
};
for (const f of ['xcrArtikelAendern', 'xcrArtikelAnlegen', 'xcrArtikelsuche', 'xcrLesen']) {
  winmax[f] = async () => { throw new Error(`${f} im Test nicht erwartet`); };
}

// --- https im Speicher (Download per URL): liefert die Bytes aus "netz" zur Adresse ---
const netz = new Map();
https.request = (u, opts, cb) => {
  const req = new EventEmitter();
  req.destroy = () => {};
  req.end = () => setImmediate(() => {
    const daten = netz.get(String(u.href || u));
    const res = new PassThrough();
    res.statusCode = daten ? 200 : 404;
    res.headers = daten ? { 'content-type': 'image/jpeg', 'content-length': String(daten.length) } : {};
    res.complete = true;
    cb(res);
    res.end(daten || Buffer.alloc(0));
  });
  return req;
};

let ticket = null;
async function hochladen(name, daten) {
  if (!ticket) ticket = bu.neuesBildTicket(LOGIN, { anzahl: 200 });
  const r = await bu.nimmBildAn(ticket.token, name, daten);
  assert.ok(r.ergebnis, `Upload ${name}: ${r.fehler}`);
  return r.ergebnis.bild_id;
}
const winmaxDatei = (id) => {
  const b = bu._test.bilder.get(id);
  return b && b.winmax && b.winmax.datei;
};

// --- MCP ---
let client;
async function verbinde() {
  const server = new McpServer({ name: 't', version: '0' });
  registerBildTools(server, { userId: LOGIN });
  registerProtokollTools(server, { userId: LOGIN });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const c = new Client({ name: 't', version: '0' });
  await c.connect(ct);
  return c;
}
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

(async () => {
  // =============================================================================================
  // fuerWinmax mit erzeugten Bildern
  // =============================================================================================
  let gross6000;
  let gross6000W;
  await check('6000x4000 JPEG -> 2000x1333 JPEG unter 1 MB, Baseline, 4:2:0, ohne Metadaten', async () => {
    gross6000 = await (await textur(6000, 4000, { blur: 2 })).jpeg({ quality: 85 }).withMetadata({ orientation: 1 }).toBuffer();
    const w = await kb.fuerWinmax(gross6000);
    gross6000W = w;
    merke('JPEG 6000x4000', gross6000, w);
    assert.deepStrictEqual([w.format, w.breite, w.hoehe, w.veraendert], ['jpg', 2000, 1333, true]);
    assert.ok(w.groesse < MB, kb.groesseText(w.groesse));
    assert.deepStrictEqual(w.grund, ['verkleinert 6000x4000 → 2000x1333']);
    assert.deepStrictEqual(w.original, { format: 'jpg', breite: 6000, hoehe: 4000, groesse: gross6000.length });
    assert.strictEqual(w.sha256, sha(w.daten));
    assert.strictEqual(w.groesse, w.daten.length);
    assert.strictEqual(sofMarker(w.daten), 0xc0, 'Baseline (SOF0), nicht progressiv');
    const m = await sharp(w.daten).metadata();
    assert.deepStrictEqual([m.format, m.width, m.height, m.isProgressive, m.chromaSubsampling, m.space], ['jpeg', 2000, 1333, false, '4:2:0', 'srgb']);
    assert.ok(!m.exif && !m.icc && !m.xmp && m.orientation === undefined, 'Metadaten entfernt');
    assert.match(kb.winmaxText(w), /^Original \d,\d MB 6000×4000 JPG → WinMAX 0,\d MB 2000×1333 JPG \(verkleinert 6000x4000 → 2000x1333\)$/);
  });
  await check('kleines JPEG 1200x900 (~300 KB) bleibt bytegleich', async () => {
    const klein = await (await textur(1200, 900, { blur: 1.1 })).jpeg({ quality: 90 }).toBuffer();
    assert.ok(klein.length > 150 * 1024 && klein.length < MB, String(klein.length));
    const w = await kb.fuerWinmax(klein);
    merke('JPEG 1200x900', klein, w);
    assert.strictEqual(w.veraendert, false);
    assert.ok(w.daten.equals(klein));
    assert.deepStrictEqual([w.format, w.breite, w.hoehe, w.groesse, w.sha256, w.grund], ['jpg', 1200, 900, klein.length, sha(klein), []]);
    assert.match(kb.winmaxText(w), /^unverändert \(0,\d MB 1200×900 JPG\)$/);
  });
  await check('3 MB JPEG 1800x1200 hoher Qualität -> neu kodiert unter 1 MB, gleiche Maße', async () => {
    const hoch = await (await textur(1800, 1200, { blur: 0.7 })).jpeg({ quality: 98, chromaSubsampling: '4:4:4' }).toBuffer();
    assert.ok(hoch.length > 2.5 * MB && hoch.length < 4 * MB, kb.groesseText(hoch.length));
    const w = await kb.fuerWinmax(hoch);
    merke('JPEG 1800x1200 Q98', hoch, w);
    assert.deepStrictEqual([w.format, w.breite, w.hoehe, w.veraendert], ['jpg', 1800, 1200, true]);
    assert.ok(w.groesse < MB, kb.groesseText(w.groesse));
    assert.deepStrictEqual(w.grund, ['größer als 1,0 MB → neu komprimiert (JPEG 85)']);
  });
  await check('nur zu groß, neu kodiert aber nicht kleiner -> Original bleibt', async () => {
    const rauschen = await sharp({ create: { width: 1900, height: 1400, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 100 } } }).jpeg({ quality: 70 }).toBuffer();
    assert.ok(rauschen.length > MB, String(rauschen.length));
    const w = await kb.fuerWinmax(rauschen);
    merke('JPEG Rauschen Q70', rauschen, w);
    assert.strictEqual(w.veraendert, false);
    assert.ok(w.daten.equals(rauschen));
    assert.match(w.grund[0], /^neu kodiert nicht kleiner \(\d,\d MB\) – Original bleibt$/);
    // PNG-Grafik, die als JPEG größer würde: bleibt PNG
    const roh = Buffer.alloc(1000 * 1000 * 3);
    for (let y = 0; y < 1000; y++) for (let x = 0; x < 1000; x++) roh.fill((x + y) % 2 ? 255 : 0, (y * 1000 + x) * 3, (y * 1000 + x) * 3 + 3);
    const muster = await sharp(roh, { raw: { width: 1000, height: 1000, channels: 3 } }).png().toBuffer();
    const wm = await kb.fuerWinmax(muster);
    merke('PNG Schachbrett', muster, wm);
    assert.deepStrictEqual([wm.veraendert, wm.format], [false, 'png']);
    assert.ok(wm.daten.equals(muster));
  });
  await check('EXIF-Orientierung 6 -> gerade gedreht, Maße getauscht, Orientierung weg', async () => {
    // links rot, rechts blau; Orientierung 6 = 90° im Uhrzeigersinn -> oben rot, unten blau
    const roh = await flaeche(1000, 800, '#0000ff').composite([{ input: { create: { width: 500, height: 800, channels: 3, background: '#ff0000' } }, left: 0, top: 0 }]).png().toBuffer();
    const exif = await sharp(roh).jpeg({ quality: 90 }).withMetadata({ orientation: 6 }).toBuffer();
    assert.strictEqual((await sharp(exif).metadata()).orientation, 6);
    const w = await kb.fuerWinmax(exif);
    merke('JPEG EXIF 6', exif, w);
    assert.deepStrictEqual([w.breite, w.hoehe, w.veraendert, w.grund], [800, 1000, true, ['gerade gedreht (EXIF 6)']]);
    assert.deepStrictEqual([w.original.breite, w.original.hoehe], [1000, 800]); // wie gespeichert
    const m = await sharp(w.daten).metadata();
    assert.deepStrictEqual([m.width, m.height, m.orientation], [800, 1000, undefined]);
    assert.ok(nahe(await pixel(w.daten, 400, 100), [255, 0, 0], 40), 'oben rot');
    assert.ok(nahe(await pixel(w.daten, 400, 900), [0, 0, 255], 40), 'unten blau');
    // großes Hochformat per EXIF: erst drehen, dann verkleinern
    const hoch = await flaeche(3000, 2000).jpeg().withMetadata({ orientation: 8 }).toBuffer();
    const wh = await kb.fuerWinmax(hoch);
    assert.deepStrictEqual([wh.breite, wh.hoehe], [1333, 2000]);
    assert.deepStrictEqual(wh.grund, ['gerade gedreht (EXIF 8)', 'verkleinert 2000x3000 → 1333x2000']);
  });
  await check('PNG mit Transparenz 4000x4000 -> PNG 2000x2000, Alphakanal erhalten', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="4000"><ellipse cx="2000" cy="2000" rx="1500" ry="1200" fill="#b03a2e"/><rect x="1000" y="1800" width="2000" height="400" fill="#1f618d"/></svg>');
    const frei = await flaeche(4000, 4000, { r: 0, g: 0, b: 0, alpha: 0 }, 4).composite([{ input: svg }]).png().toBuffer();
    const w = await kb.fuerWinmax(frei);
    merke('PNG 4000x4000 mit Transparenz', frei, w);
    assert.deepStrictEqual([w.format, w.breite, w.hoehe, w.veraendert, w.grund], ['png', 2000, 2000, true, ['verkleinert 4000x4000 → 2000x2000']]);
    const m = await sharp(w.daten).metadata();
    assert.deepStrictEqual([m.format, m.channels, m.hasAlpha, m.depth, m.paletteBitDepth], ['png', 4, true, 'uchar', undefined]);
    assert.strictEqual((await sharp(w.daten).stats()).isOpaque, false);
    assert.strictEqual((await pixel(w.daten, 5, 5))[3], 0, 'Ecke durchsichtig');
    assert.deepStrictEqual(await pixel(w.daten, 1000, 1000), [31, 97, 141, 255], 'Mitte (Rechteck) deckend, Farbe verlustfrei');
    assert.deepStrictEqual(await pixel(w.daten, 1000, 500), [176, 58, 46, 255], 'Ellipse deckend, Farbe verlustfrei');
  });
  await check('PNG: ein halbdurchsichtiges Pixel ist echte Transparenz; nur deckender Alphakanal -> JPEG', async () => {
    const deckend = await flaeche(1200, 900, { r: 20, g: 120, b: 200, alpha: 1 }, 4).png().toBuffer();
    assert.strictEqual((await sharp(deckend).metadata()).hasAlpha, true);
    const w = await kb.fuerWinmax(deckend);
    assert.deepStrictEqual([w.format, w.veraendert, w.grund], ['jpg', true, ['PNG ohne Transparenz → JPEG']]);
    assert.ok(nahe(await pixel(w.daten, 600, 450), [20, 120, 200], 6));
    const einPixel = await flaeche(1200, 900, { r: 20, g: 120, b: 200, alpha: 1 }, 4)
      .composite([{ input: { create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }, left: 7, top: 7, blend: 'dest-in' }]).png().toBuffer();
    const we = await kb.fuerWinmax(einPixel);
    assert.deepStrictEqual([we.format, we.veraendert], ['png', false]);
    assert.ok(we.daten.equals(einPixel));
  });
  await check('PNG ohne Transparenz (RGB) -> JPEG', async () => {
    const opak = await (await textur(1000, 800, { blur: 1.5 })).png().toBuffer();
    const w = await kb.fuerWinmax(opak);
    merke('PNG 1000x800 ohne Transparenz', opak, w);
    assert.deepStrictEqual([w.format, w.breite, w.hoehe, w.veraendert, w.grund], ['jpg', 1000, 800, true, ['PNG ohne Transparenz → JPEG']]);
    assert.strictEqual(sofMarker(w.daten), 0xc0);
    assert.ok(w.groesse < opak.length);
  });
  await check('CMYK-JPEG -> sRGB-JPEG mit sRGB-Profil', async () => {
    const cmyk = await flaeche(600, 400, '#c82820').toColourspace('cmyk').jpeg({ quality: 90 }).toBuffer();
    assert.strictEqual((await sharp(cmyk).metadata()).space, 'cmyk');
    const w = await kb.fuerWinmax(cmyk);
    merke('JPEG CMYK', cmyk, w);
    assert.deepStrictEqual([w.format, w.veraendert, w.grund], ['jpg', true, ['CMYK → sRGB']]);
    const m = await sharp(w.daten).metadata();
    assert.deepStrictEqual([m.space, m.channels, m.hasProfile], ['srgb', 3, true]);
    assert.strictEqual(kb._test.fremdesProfil(m), null, 'eingebettet ist sRGB');
    const p = await pixel(w.daten, 300, 200);
    assert.ok(p[0] > 150 && p[1] < 90 && p[2] < 90, `rot: ${p}`);
  });
  await check('Farbprofil Display P3 -> sRGB (mit Profil), sRGB-Profil bleibt unverändert', async () => {
    const p3 = await flaeche(600, 400, '#c82820').withIccProfile('p3').jpeg({ quality: 90 }).toBuffer();
    const w = await kb.fuerWinmax(p3);
    assert.deepStrictEqual([w.veraendert, w.grund], [true, ['Farbprofil „sP3C“ → sRGB']]);
    const m = await sharp(w.daten).metadata();
    assert.strictEqual(m.hasProfile, true);
    assert.strictEqual(kb._test.fremdesProfil(m), null);
    assert.ok(nahe(await pixel(w.daten, 300, 200), [200, 40, 32], 8), String(await pixel(w.daten, 300, 200)));
    const srgb = await flaeche(600, 400, '#c82820').withIccProfile('srgb').jpeg({ quality: 90 }).toBuffer();
    assert.strictEqual((await kb.fuerWinmax(srgb)).veraendert, false);
  });
  await check('16-Bit-PNG mit Transparenz und Profil -> 8-Bit-PNG, Farben richtig', async () => {
    const p16 = await flaeche(2400, 600, { r: 200, g: 40, b: 30, alpha: 0.5 }, 4).toColourspace('rgb16').withIccProfile('p3').png().toBuffer();
    const w = await kb.fuerWinmax(p16);
    assert.deepStrictEqual([w.format, w.breite, w.hoehe], ['png', 2000, 500]);
    const m = await sharp(w.daten).metadata();
    assert.deepStrictEqual([m.depth, m.channels], ['uchar', 4]);
    assert.ok(nahe(await pixel(w.daten, 100, 100), [200, 40, 30, 128], 8), String(await pixel(w.daten, 100, 100)));
  });
  await check('gleiche Eingabe, gleiche Ausgabe (Prüfsumme)', async () => {
    assert.strictEqual((await kb.fuerWinmax(gross6000)).sha256, gross6000W.sha256);
    const frei = await flaeche(2500, 2500, { r: 10, g: 200, b: 30, alpha: 0.4 }, 4).png().toBuffer();
    assert.strictEqual((await kb.fuerWinmax(frei)).sha256, (await kb.fuerWinmax(frei)).sha256);
  });
  await check('Einstellungen, Grenzen und Fehler', async () => {
    const w = await kb.fuerWinmax(await flaeche(1600, 1200).jpeg().toBuffer(), { maxKante: 800, jpegQualitaet: 70 });
    assert.deepStrictEqual([w.breite, w.hoehe], [800, 600]);
    assert.deepStrictEqual(kb.WINMAX, { maxKante: 2000, jpegQualitaet: 85, maxBytes: 1048576 });
    assert.ok(Object.isFrozen(kb.WINMAX));
    assert.deepStrictEqual(kb._test.winmaxEinstellungen({ maxKante: 'x', jpegQualitaet: 500 }), { maxKante: 2000, jpegQualitaet: 100, maxBytes: 1048576 });
    await assert.rejects(kb.fuerWinmax(await flaeche(20, 20).webp().toBuffer()), /nur JPG oder PNG \(Bild ist WEBP\)/);
    await assert.rejects(kb.fuerWinmax(Buffer.from('kein Bild')), /Kein unterstütztes Bildformat/);
    // nie vergrößert
    const klein = await kb.fuerWinmax(await flaeche(300, 200).jpeg().toBuffer(), { maxKante: 2000 });
    assert.deepStrictEqual([klein.breite, klein.hoehe, klein.veraendert], [300, 200, false]);
    // abgeschnittenes großes JPEG: abgelehnt statt mit grauen Streifen geschrieben
    const ganz = await (await textur(2400, 1600)).jpeg({ quality: 90 }).toBuffer();
    await assert.rejects(kb.fuerWinmax(ganz.subarray(0, Math.floor(ganz.length * 0.7))), /beschädigt oder unvollständig/);
    // zu viele Pixel (nur der Kopf wird gelesen)
    const zlib = require('zlib');
    const crc32 = (b) => { let x = 0xffffffff; for (const v of b) { x ^= v; for (let k = 0; k < 8; k++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1; } return (x ^ 0xffffffff) >>> 0; };
    const chunk = (typ, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(typ, 'latin1'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(9000, 0);
    ihdr.writeUInt32BE(9000, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const riesig = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(64))), chunk('IEND', Buffer.alloc(0))]);
    await assert.rejects(kb.fuerWinmax(riesig), /zu groß in Pixeln \(9000 x 9000 px/);
    assert.strictEqual(kb._test.laufend(), 0);
  });
  await check('eine Bildoperation zur Zeit (Warteschlange)', async () => {
    const b = await flaeche(2600, 1000).jpeg().toBuffer();
    let max = 0;
    const uhrwerk = setInterval(() => { max = Math.max(max, kb._test.laufend()); }, 1);
    try {
      await Promise.all([kb.fuerWinmax(b), kb.fuerWinmax(b), kb.fuerWinmax(b)]);
    } finally {
      clearInterval(uhrwerk);
    }
    assert.ok(max <= 1, String(max));
  });

  // =============================================================================================
  // Durch den Connector: Stapel, Einzelvorschau, Ausführung, Rücknahme
  // =============================================================================================
  client = await verbinde();

  let grossOriginal;
  let idGross;
  let idOpak;
  let idKlein;
  let stapel;
  await check('Stapel-Vorschau: großes Original (über 5 MB) wird für WinMAX aufbereitet, Kontrollbild aus der WinMAX-Fassung', async () => {
    artikel('8001');
    lege('8001', 'WebShop/Hauptbild_alt.jpg', await flaeche(900, 900).jpeg().toBuffer());
    artikel('8002');
    grossOriginal = await (await textur(4000, 3000, { blur: 1 })).jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer();
    assert.ok(grossOriginal.length > 5 * MB && grossOriginal.length <= bu.MAX_BILD_UPLOAD_BYTES, kb.groesseText(grossOriginal.length));
    idGross = await hochladen('mdb_gross.jpg', grossOriginal);
    assert.deepStrictEqual(bu.holeBildMeta(idGross, LOGIN).hinweise, [`wird für WinMAX verkleinert (4000x3000, ${kb.groesseText(grossOriginal.length)})`]);
    const opak = await (await textur(1200, 1000, { blur: 1.5 })).png().toBuffer();
    idOpak = await hochladen('mdb_opak.png', opak);
    const klein = await flaeche(1100, 900).jpeg({ quality: 90 }).toBuffer();
    idKlein = await hochladen('mdb_klein.jpg', klein);
    const kacheln = [];
    const orig = kb.kontaktabzug;
    kb.kontaktabzug = async (k, opt) => {
      for (const x of k) kacheln.push(x.buffer ? await sharp(x.buffer).metadata() : null);
      return orig(k, opt);
    };
    try {
      stapel = await ruf('bilder_stapel_vorschau', {
        zuordnungen: [
          { artikelnr: '8001', bilder: [{ bild_id: idGross, rolle: 'hauptbild' }, { bild_id: idKlein }] },
          { artikelnr: '8002', bilder: [{ bild_id: idOpak, rolle: 'hauptbild' }] },
        ],
      });
    } finally {
      kb.kontaktabzug = orig;
    }
    const j = stapel.json;
    assert.ok(!stapel.r.isError && j.bestaetigungscode, stapel.text);
    assert.strictEqual(j.nicht_uebernommen, undefined);
    const wg = await kb.fuerWinmax(grossOriginal);
    merke('Upload JPEG 4000x3000 Q92', grossOriginal, wg);
    // je Bild: Original → WinMAX bzw. unverändert
    assert.ok(j.artikel[0].includes(`Hauptbild_Sofa-Elba-8001-8001.jpg [Hauptbild] aus Upload ${idGross} (mdb_gross.jpg): Original ${kb.groesseText(grossOriginal.length)} 4000×3000 JPG → WinMAX ${kb.groesseText(wg.groesse)} 2000×1500 JPG (verkleinert 4000x3000 → 2000x1500)`), j.artikel[0]);
    assert.match(j.artikel[0], /Sofa-Elba-8001-8001\.jpg aus Upload B[0-9A-F]{12} \(mdb_klein\.jpg\): unverändert \(\d+ KB 1100×900 JPG\)/);
    // PNG ohne Transparenz: Endung .jpg
    assert.match(j.artikel[1], /neu WebShop\/Hauptbild_Sofa-Elba-8002-8002\.jpg \[Hauptbild\] aus Upload B[0-9A-F]{12} \(mdb_opak\.png\): Original \d,\d MB 1200×1000 PNG → WinMAX 0,\d MB 1200×1000 JPG \(PNG ohne Transparenz → JPEG\)/);
    // Summen
    assert.deepStrictEqual([j.groessen.bilder, j.groessen.aufbereitet], [3, 2]);
    assert.ok(j.groessen.original_mb > 5 && j.groessen.winmax_mb < 2, JSON.stringify(j.groessen));
    assert.match(j.groessen.text, /^Original \d+,\d MB → WinMAX \d,\d MB \(2 von 3 Bildern für WinMAX aufbereitet, übrige unverändert\)$/);
    // Kontrollbild: Kachel aus der WinMAX-Fassung (bisheriges Hauptbild klein, dann 2000x1500 -> 220x165)
    assert.strictEqual(stapel.bilder.length, 1);
    assert.deepStrictEqual(kacheln.map((m) => m && [m.width, m.height]), [[110, 110], [220, 165], [220, 180], [220, 183]]);
    // gespeicherter Code: nur bild_id, Prüfsumme und Größe der WinMAX-Fassung
    const v = bt.vorschauen.get(j.bestaetigungscode);
    const s = v.artikel[0].schritte.find((x) => x.art === 'hochladen' && x.upload.id === idGross);
    assert.strictEqual(s.daten, undefined);
    assert.deepStrictEqual(s.upload, { id: idGross, login: LOGIN });
    assert.deepStrictEqual([s.sha256, s.info.bytes, s.info.breite, s.info.hoehe, s.info.typ], [wg.sha256, wg.groesse, 2000, 1500, 'jpg']);
    // WinMAX-Fassung neben dem Original abgelegt, das Original unverändert
    assert.ok(fs.readFileSync(winmaxDatei(idGross)).equals(wg.daten));
    assert.ok(fs.readFileSync(bu._test.bilder.get(idGross).datei).equals(grossOriginal));
    assert.strictEqual(winmaxDatei(idKlein), null, 'unverändertes Bild: keine weitere Datei');
  });
  let vorgang;
  await check('Ausführung: geschrieben wird die WinMAX-Fassung, Protokoll-Prüfsumme passt', async () => {
    const vorher = geschrieben.length;
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: stapel.json.bestaetigungscode });
    assert.ok(!r.r.isError, r.text);
    assert.strictEqual(r.json.status, 'fertig', r.text);
    vorgang = r.json.vorgang;
    const neu = geschrieben.slice(vorher).filter((g) => !/alt\.jpg$/.test(g.pfad));
    const wg = await kb.fuerWinmax(grossOriginal);
    const haupt = neu.find((g) => g.pfad === 'WebShop/Hauptbild_Sofa-Elba-8001-8001.jpg');
    assert.deepStrictEqual([haupt.bytes, haupt.sha256], [wg.groesse, wg.sha256]);
    assert.ok(haupt.bytes < MB);
    const m = await sharp(inhalt('8001', 'WebShop/Hauptbild_Sofa-Elba-8001-8001.jpg')).metadata();
    assert.deepStrictEqual([m.width, m.height, m.format], [2000, 1500, 'jpeg']);
    assert.ok(inhalt('8001', 'WebShop/Sofa-Elba-8001-8001.jpg').equals(fs.readFileSync(bu._test.bilder.get(idKlein).datei)), 'unverändert = Original');
    assert.deepStrictEqual(dateien('8002'), ['WebShop/Hauptbild_Sofa-Elba-8002-8002.jpg']);
    assert.strictEqual((await sharp(inhalt('8002', 'WebShop/Hauptbild_Sofa-Elba-8002-8002.jpg')).metadata()).format, 'jpeg');
    // Protokoll: Prüfsumme und Aufbereitung der geschriebenen Fassung
    const zeilen = vg.leseProtokoll().filter((x) => x.vorgang === vorgang && x.aktion === 'bild_hochladen');
    const schritte = zeilen.flatMap((z) => z.schritte).filter((x) => x.art === 'hochladen');
    for (const g of neu) {
      const sp = schritte.find((x) => x.ziel === g.pfad);
      assert.ok(sp, g.pfad);
      assert.strictEqual(sp.pruefsumme, g.sha256.slice(0, 16), g.pfad);
    }
    assert.match(schritte.find((x) => x.ziel === 'WebShop/Hauptbild_Sofa-Elba-8001-8001.jpg').winmax, /^Original .* → WinMAX .* \(verkleinert 4000x3000 → 2000x1500\)$/);
  });
  await check('Rücknahme erkennt die geschriebene WinMAX-Fassung (Prüfsumme)', async () => {
    const r = await ruf('ruecknahme_vorschau', { vorgang });
    assert.ok(!r.r.isError, r.text);
    assert.strictEqual(r.json.konflikte, undefined, JSON.stringify(r.json.konflikte));
    const a = r.json.bilder_zuruecknehmen.find((x) => x.artikelnr === '8001');
    assert.deepStrictEqual(a.schritte.filter((s) => /löschen/.test(s.art)).map((s) => s.datei).sort(), ['WebShop/Hauptbild_Sofa-Elba-8001-8001.jpg', 'WebShop/Sofa-Elba-8001-8001.jpg']);
    const x = await ruf('ruecknahme', { bestaetigungscode: r.json.bestaetigungscode });
    assert.ok(!x.r.isError, x.text);
    assert.deepStrictEqual(dateien('8001'), ['WebShop/Hauptbild_alt.jpg']);
    assert.deepStrictEqual(dateien('8002'), []);
  });
  await check('Doppelt: Bild am Artikel gleich der WinMAX-Fassung (oder dem Original) -> übersprungen', async () => {
    artikel('8101');
    lege('8101', 'WebShop/schon-komprimiert.jpg', fs.readFileSync(winmaxDatei(idGross)));
    artikel('8102');
    lege('8102', 'WebShop/noch-original.jpg', grossOriginal);
    artikel('8103');
    lege('8103', 'WebShop/anderes.jpg', await flaeche(500, 500).jpeg().toBuffer());
    const r = await ruf('bilder_stapel_vorschau', {
      zuordnungen: [
        { artikelnr: '8101', bilder: [{ bild_id: idGross }] },
        { artikelnr: '8102', bilder: [{ bild_id: idGross }] },
        { artikelnr: '8103', bilder: [{ bild_id: idGross }] },
      ],
      mehrfach_erlaubt: [idGross],
    });
    assert.ok(!r.r.isError, r.text);
    assert.deepStrictEqual(r.json.ohne_aenderung, ['8101', '8102']);
    assert.ok(r.json.hinweise.some((h) => h.startsWith('8101: ') && /liegt schon gleich als WebShop\/schon-komprimiert\.jpg am Artikel – übersprungen/.test(h)), JSON.stringify(r.json.hinweise));
    assert.ok(r.json.hinweise.some((h) => h.startsWith('8102: ') && /liegt schon gleich als WebShop\/noch-original\.jpg am Artikel – übersprungen/.test(h)));
    assert.deepStrictEqual(bt.vorschauen.get(r.json.bestaetigungscode).artikel.map((a) => a.artikelnr), ['8103']);
    bt.vorschauen.delete(r.json.bestaetigungscode);
  });
  await check('Abgelegte WinMAX-Fassung fehlt bei der Ausführung -> neu berechnet, gleiche Prüfsumme, geschrieben', async () => {
    artikel('8201');
    const p = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '8201', bilder: [{ bild_id: idGross, rolle: 'hauptbild' }] }] });
    assert.ok(p.json.bestaetigungscode, p.text);
    const datei = winmaxDatei(idGross);
    const erwartet = sha(fs.readFileSync(datei));
    fs.unlinkSync(datei);
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.strictEqual(r.json.status, 'fertig', r.text);
    assert.strictEqual(sha(inhalt('8201', 'WebShop/Hauptbild_Sofa-Elba-8201-8201.jpg')), erwartet);
    assert.ok(fs.existsSync(datei), 'wieder abgelegt');
  });
  await check('Abgelegte WinMAX-Fassung verändert -> dieser Artikel abgebrochen, bisheriges Hauptbild unverändert', async () => {
    artikel('8301');
    const alt = await flaeche(900, 900).jpeg().toBuffer();
    lege('8301', 'WebShop/Hauptbild_vorher.jpg', alt);
    artikel('8302');
    const p = await ruf('bilder_stapel_vorschau', {
      zuordnungen: [{ artikelnr: '8302', bilder: [{ bild_id: idKlein }] }, { artikelnr: '8301', bilder: [{ bild_id: idGross, rolle: 'hauptbild' }] }],
    });
    assert.ok(p.json.bestaetigungscode, p.text);
    const datei = winmaxDatei(idGross);
    const kaputt = fs.readFileSync(datei);
    kaputt[kaputt.length - 100] ^= 0xff;
    fs.writeFileSync(datei, kaputt);
    const vorher = geschrieben.length;
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.deepStrictEqual(r.json.artikel.map((a) => [a.artikelnr, a.status]), [['8302', 'erledigt'], ['8301', 'nicht ausgeführt']], r.text);
    assert.match(r.json.artikel[1].grund, /aufbereitete Fassung von Bild B[0-9A-F]{12} \(mdb_gross\.jpg\) ist auf dem Server verändert \(Prüfsumme weicht ab\)/);
    assert.deepStrictEqual(dateien('8301'), ['WebShop/Hauptbild_vorher.jpg']);
    assert.ok(inhalt('8301', 'WebShop/Hauptbild_vorher.jpg').equals(alt));
    assert.ok(!geschrieben.slice(vorher).some((g) => g.nr === '8301'), 'an 8301 nichts geschrieben');
    assert.ok(!fs.existsSync(datei), 'veränderte Fassung verworfen');
    // neue Vorschau berechnet sie neu
    const neu = await ruf('bilder_stapel_vorschau', { zuordnungen: [{ artikelnr: '8301', bilder: [{ bild_id: idGross, rolle: 'hauptbild' }] }] });
    assert.ok(neu.json.bestaetigungscode, neu.text);
    assert.strictEqual(sha(fs.readFileSync(winmaxDatei(idGross))), (await kb.fuerWinmax(grossOriginal)).sha256);
    bt.vorschauen.delete(neu.json.bestaetigungscode);
  });
  await check('Einzelvorschau vonUpload: WinMAX-Fassung in schritte[].winmax, geschrieben wird sie', async () => {
    artikel('8401');
    const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '8401', aktion: 'hochladen', bilder: [{ vonUpload: idGross }] });
    assert.ok(!p.r.isError, p.text);
    const s = p.json.schritte[0];
    assert.strictEqual(s.ziel, 'WebShop/Sofa-Elba-8401-8401.jpg');
    assert.match(s.bild, /^2000 x 1500 px, JPG, \d+ KB$/);
    assert.match(s.winmax, /^Original \d,\d MB 4000×3000 JPG → WinMAX 0,\d MB 2000×1500 JPG \(verkleinert 4000x3000 → 2000x1500\)$/);
    assert.strictEqual(p.bilder.length, 1, 'Kontrollbild');
    const v = bt.vorschauen.get(p.json.bestaetigungscode);
    assert.strictEqual(v.schritte[0].daten, undefined);
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.strictEqual(r.json.status, 'erledigt', r.text);
    assert.strictEqual(sha(inhalt('8401', 'WebShop/Sofa-Elba-8401-8401.jpg')), (await kb.fuerWinmax(grossOriginal)).sha256);
  });
  await check('Einzelvorschau vonUpload: PNG mit Transparenz über 5 MB auch aufbereitet -> Fehler', async () => {
    const roh = Buffer.alloc(1500 * 1300 * 4);
    for (let i = 0; i < roh.length; i++) roh[i] = (Math.random() * 256) | 0;
    const png = await sharp(roh, { raw: { width: 1500, height: 1300, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
    const id = await hochladen('rauschen.png', png);
    const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '8401', aktion: 'hochladen', bilder: [{ vonUpload: id }] });
    assert.ok(p.r.isError);
    assert.match(p.text, /auch für WinMAX aufbereitet noch größer als 5 MB \(\d,\d MB PNG mit Transparenz – bleibt verlustfrei PNG\)/);
  });
  await check('Kopie aus einem anderen Artikel: großes Bild aufbereitet, im Code liegt die kleine Fassung', async () => {
    artikel('8501');
    artikel('8502');
    const quelle = await (await textur(3000, 2000, { blur: 1.5 })).jpeg({ quality: 95 }).toBuffer();
    lege('8501', 'WebShop/gross.jpg', quelle);
    const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '8502', aktion: 'hochladen', bilder: [{ vonArtikel: '8501', vonDatei: 'gross.jpg' }] });
    assert.ok(!p.r.isError, p.text);
    const w = await kb.fuerWinmax(quelle);
    merke('Kopie aus Artikel JPEG 3000x2000 Q95', quelle, w);
    assert.match(p.json.schritte[0].winmax, /^Original \d,\d MB 3000×2000 JPG → WinMAX \d,\d MB 2000×1333 JPG \(verkleinert 3000x2000 → 2000x1333\)$/);
    const v = bt.vorschauen.get(p.json.bestaetigungscode);
    assert.ok(v.schritte[0].daten.equals(w.daten), 'im Speicher nur die WinMAX-Fassung');
    assert.strictEqual(v.schritte[0].sha256, w.sha256);
    // die WinMAX-Fassung (unter 1 MB) wird zur Ansicht mitgeliefert
    assert.strictEqual(p.bilder.length, 1);
    assert.ok(Buffer.from(p.bilder[0].data, 'base64').equals(w.daten));
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.strictEqual(r.json.status, 'erledigt', r.text);
    assert.ok(inhalt('8502', 'WebShop/Sofa-Elba-8502-8502.jpg').equals(w.daten));
  });
  await check('Download per URL: Original bis 10 MB angenommen und aufbereitet, darüber abgelehnt', async () => {
    artikel('8601');
    const url = 'https://bilder.example.com/sofa/gross.jpg';
    netz.set(url, grossOriginal);
    const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '8601', aktion: 'hochladen', bilder: [{ url }] });
    assert.ok(!p.r.isError, p.text);
    const w = await kb.fuerWinmax(grossOriginal);
    assert.strictEqual(p.json.schritte[0].quelle, url);
    assert.match(p.json.schritte[0].winmax, /→ WinMAX .* 2000×1500 JPG/);
    assert.strictEqual(bt.vorschauen.get(p.json.bestaetigungscode).schritte[0].sha256, w.sha256);
    const r = await ruf('artikel_bild_aendern', { bestaetigungscode: p.json.bestaetigungscode });
    assert.strictEqual(r.json.status, 'erledigt', r.text);
    assert.strictEqual(sha(inhalt('8601', 'WebShop/Sofa-Elba-8601-8601.jpg')), w.sha256);
    // über 10 MB
    const riesig = Buffer.alloc(bu.MAX_BILD_UPLOAD_BYTES + 1, 1);
    riesig[0] = 0xff; riesig[1] = 0xd8; riesig[2] = 0xff;
    netz.set('https://bilder.example.com/riesig.jpg', riesig);
    const f = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '8601', aktion: 'hochladen', bilder: [{ url: 'https://bilder.example.com/riesig.jpg' }] });
    assert.ok(f.r.isError);
    assert.match(f.text, /größer als 10 MB/);
  });
  await check('Ohne sharp: keine Vorschau für URL/Artikel (Aufbereitung nicht möglich), nichts gespeichert', async () => {
    const vorher = bt.vorschauen.size;
    kb._test.setzeSharp(null);
    try {
      const p = await ruf('artikel_bild_aendern_vorschau', { artikelnr: '8502', aktion: 'hochladen', bilder: [{ vonArtikel: '8501', vonDatei: 'gross.jpg' }] });
      assert.ok(p.r.isError);
      assert.match(p.text, /sharp nicht verfügbar – Bilder können nicht für WinMAX aufbereitet werden/);
      assert.strictEqual(bt.vorschauen.size, vorher);
    } finally {
      kb._test.setzeSharp(undefined);
    }
  });
  await check('Werkzeugbeschreibungen und Regeln nennen die Aufbereitung', async () => {
    const { tools } = await client.listTools();
    const beschreibung = (n) => tools.find((x) => x.name === n).description;
    for (const n of ['artikel_bild_aendern_vorschau', 'bilder_stapel_vorschau']) {
      assert.match(beschreibung(n), /höchstens 2000 px \(nie vergrößert\), JPEG-Qualität 85, PNG mit Transparenz bleibt PNG/, n);
      assert.match(beschreibung(n), /nie selbst umwandeln oder verkleinern/, n);
    }
    assert.ok(!/\(bild_id unbekannt\/fremd, Bild über 5 MB/.test(beschreibung('bilder_stapel_vorschau')));
    assert.match(beschreibung('bilder_stapel_vorschau'), /Bild auch aufbereitet über 5 MB/);
    assert.match(beschreibung('artikel_bild_aendern'), /für WinMAX aufbereitete Fassung/);
    const werkzeuge = {};
    bu.registerBildUploadTools({ registerTool: (name, def) => { werkzeuge[name] = def; } }, { userId: LOGIN, publicUrl: 'https://mcp.test' });
    assert.match(werkzeuge.bilder_upload_anfordern.description, /Der Connector bereitet jedes Bild selbst für WinMAX auf.*nie selbst bzw\. lokal umwandeln oder verkleinern/);
    const { REGELN_TEXT } = require('../src/artikelRegeln');
    assert.match(REGELN_TEXT, /\*\*Aufbereitung für WinMAX:\*\*/);
  });

  await client.close();
  console.log('Messwerte:');
  for (const m of messwerte) console.log(`  ${m}`);
  console.log(`${ok} Tests ok${process.exitCode ? ' – mit FEHLERN' : ''}`);
  bu._test.setzeAblage(null);
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error('FEHLER', e.stack || e.message);
  process.exitCode = 1;
});
