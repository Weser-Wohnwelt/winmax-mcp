// Tests der Kontrollbilder (Phase D): bildInfo, vorschau, kontaktabzug – mit erzeugten Bildern, ohne Netz.
// Braucht sharp (node_modules). Aufruf: node test/kontrollbilder.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const zlib = require('zlib');
const sharp = require('sharp');
const kb = require('../src/kontrollbilder');

const t = kb._test;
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

// --- Testbilder ---
const flaeche = (breite, hoehe, farbe = '#3366cc', kanaele = 3) => sharp({ create: { width: breite, height: hoehe, channels: kanaele, background: farbe } });
const jpg = (b, h, farbe) => flaeche(b, h, farbe).jpeg({ quality: 90 }).toBuffer();
function rauschen(breite, hoehe) {
  const roh = Buffer.alloc(breite * hoehe * 3);
  for (let i = 0; i < roh.length; i++) roh[i] = (Math.random() * 256) | 0;
  return sharp(roh, { raw: { width: breite, height: hoehe, channels: 3 } });
}
async function pixel(buf, x, y) {
  return [...(await sharp(buf).extract({ left: x, top: y, width: 1, height: 1 }).removeAlpha().raw().toBuffer())];
}
const istRot = ([r, g, b]) => r > 170 && g < 80 && b < 80;
const istGrau = ([r, g, b]) => Math.abs(r - 158) < 25 && Math.abs(g - 158) < 25 && Math.abs(b - 158) < 25;

// PNG mit beliebigem IHDR (Riesenmaße im Kopf, kaum Daten)
function crc32(b) {
  let x = 0xffffffff;
  for (const v of b) {
    x ^= v;
    for (let k = 0; k < 8; k++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1;
  }
  return (x ^ 0xffffffff) >>> 0;
}
function pngChunk(typ, daten) {
  const laenge = Buffer.alloc(4);
  laenge.writeUInt32BE(daten.length);
  const td = Buffer.concat([Buffer.from(typ, 'latin1'), daten]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([laenge, td, crc]);
}
function riesenPng(breite, hoehe, { tiefe = 8, farbtyp = 2, interlace = 0 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(breite, 0);
  ihdr.writeUInt32BE(hoehe, 4);
  ihdr[8] = tiefe;
  ihdr[9] = farbtyp; // 2 = RGB, 6 = RGBA
  ihdr[12] = interlace; // 1 = Adam7
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(64))), pngChunk('IEND', Buffer.alloc(0))]);
}

// Kleines progressives JPEG mit Riesenmaßen im SOF-Kopf (die Daten passen nicht dazu – nur zum Prüfen vor dem Dekodieren)
async function progressivesJpg(breite, hoehe, chromaSubsampling = '4:4:4') {
  const b = Buffer.from(await flaeche(16, 16).jpeg({ progressive: true, chromaSubsampling }).toBuffer());
  for (let i = 2; i < b.length - 9;) {
    assert.strictEqual(b[i], 0xff, `kein JPEG-Marker bei ${i}`);
    if (b[i + 1] === 0xc2) {
      b.writeUInt16BE(hoehe, i + 5);
      b.writeUInt16BE(breite, i + 7);
      return b;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('kein SOF2 im Testbild');
}

(async () => {
  // --- reine Hilfen ---
  await check('erkenneFormat', async () => {
    assert.strictEqual(kb.erkenneFormat(await jpg(10, 10)), 'jpg');
    assert.strictEqual(kb.erkenneFormat(await flaeche(10, 10).png().toBuffer()), 'png');
    assert.strictEqual(kb.erkenneFormat(await flaeche(10, 10).webp().toBuffer()), 'webp');
    assert.strictEqual(kb.erkenneFormat(await flaeche(10, 10).gif().toBuffer()), 'gif');
    assert.strictEqual(kb.erkenneFormat(await flaeche(10, 10).tiff().toBuffer()), 'tiff');
    assert.strictEqual(kb.erkenneFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.strictEqual(kb.erkenneFormat(Buffer.from('%PDF-1.7 xxxxxxxxxx')), null);
    assert.strictEqual(kb.erkenneFormat(Buffer.from([0xff, 0xd8])), null);
    assert.strictEqual(kb.erkenneFormat('kein Buffer'), null);
  });
  await check('xmlText maskiert und entfernt Steuerzeichen', () => {
    assert.strictEqual(t.xmlText(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
    assert.strictEqual(t.xmlText('a\u0000b\nc\u001bd'), 'a b c d');
    assert.strictEqual(t.xmlText('x\uD800y'), 'x�y'); // einzelnes Surrogat
    assert.strictEqual(t.xmlText('😀'), '😀');
    assert.strictEqual(t.xmlText(null), '');
  });
  await check('kuerze', () => {
    assert.strictEqual(t.kuerze('kurz', 10), 'kurz');
    assert.strictEqual(t.kuerze('abcdefghijkl', 6), 'abcde…');
    assert.strictEqual(Array.from(t.kuerze('😀'.repeat(10), 4)).length, 4); // Zeichen nicht halbiert
    assert.strictEqual(t.kuerze('  a   b  ', 10), 'a b');
  });
  await check('blattMasse', () => {
    const m = t.blattMasse(25, { spalten: 5, kante: 220 });
    assert.strictEqual(m.spalten, 5);
    assert.strictEqual(m.reihen, 5);
    assert.strictEqual(m.breite, 10 + 5 * (220 + 16 + 10));
    const m3 = t.blattMasse(3, { spalten: 5, kante: 220 });
    assert.strictEqual(m3.spalten, 3);
    assert.strictEqual(m3.reihen, 1);
    assert.deepStrictEqual(m.pos(6), { x: 10 + (220 + 16 + 10), y: 10 + (m.kachelH + 10) });
    assert.ok(m.maxZeichen >= 20 && m.maxZeichen <= 32, String(m.maxZeichen));
  });
  await check('begrenzt: eine Bildoperation zur Zeit, Fehler geben frei', async () => {
    let gleichzeitig = 0;
    let max = 0;
    const lauf = () => t.begrenzt(async () => {
      gleichzeitig++;
      max = Math.max(max, gleichzeitig);
      await new Promise((r) => setTimeout(r, 10));
      gleichzeitig--;
    });
    await Promise.all([lauf(), lauf(), lauf(), assert.rejects(t.begrenzt(async () => { throw new Error('x'); }))]);
    assert.strictEqual(max, 1);
    assert.strictEqual(await t.begrenzt(() => 'weiter'), 'weiter');
    assert.strictEqual(t.laufend(), 0);
  });

  // --- bildInfo ---
  await check('bildInfo JPG', async () => {
    assert.deepStrictEqual(await kb.bildInfo(await jpg(1200, 800)), { format: 'jpg', breite: 1200, hoehe: 800, orientierung: 1, farbraum: 'srgb', alpha: false });
  });
  await check('bildInfo PNG mit Transparenz', async () => {
    const i = await kb.bildInfo(await flaeche(300, 500, { r: 0, g: 0, b: 0, alpha: 0 }, 4).png().toBuffer());
    assert.strictEqual(i.format, 'png');
    assert.strictEqual(i.alpha, true);
    assert.strictEqual((await kb.bildInfo(await flaeche(30, 50).png().toBuffer())).alpha, false);
    assert.strictEqual(i.breite, 300);
    assert.strictEqual(i.hoehe, 500);
  });
  await check('bildInfo EXIF gedreht: Maße wie gespeichert', async () => {
    const b = await flaeche(200, 100).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const i = await kb.bildInfo(b);
    assert.strictEqual(i.orientierung, 6);
    assert.strictEqual(i.breite, 200);
    assert.strictEqual(i.hoehe, 100);
  });
  await check('bildInfo WebP und CMYK', async () => {
    assert.strictEqual((await kb.bildInfo(await flaeche(20, 20).webp().toBuffer())).format, 'webp');
    assert.strictEqual((await kb.bildInfo(await flaeche(20, 20).toColourspace('cmyk').jpeg().toBuffer())).farbraum, 'cmyk');
  });
  await check('bildInfo/Farbprofil: sRGB-Profil tauglich, Display P3 nicht (Primärfarben bzw. Name)', async () => {
    assert.strictEqual((await kb.bildInfo(await flaeche(20, 20).withIccProfile('srgb').jpeg().toBuffer())).farbprofil, undefined);
    assert.strictEqual((await kb.bildInfo(await flaeche(20, 20).withIccProfile('p3').jpeg().toBuffer())).farbprofil, 'sP3C');
    const meta = async (b) => sharp(b).metadata();
    assert.strictEqual(t.fremdesProfil(await meta(await flaeche(20, 20).withIccProfile('p3').jpeg().toBuffer())), 'sP3C');
    assert.strictEqual(t.fremdesProfil(await meta(await jpg(20, 20))), null); // ohne Profil
    assert.strictEqual(t.farbAbweichung(await meta(await flaeche(20, 20).toColourspace('cmyk').jpeg().toBuffer())), 'CMYK');
    // kaputtes bzw. unvollständiges Profil: gilt als tauglich (kein unnötiges Neukodieren)
    assert.strictEqual(t.fremdesProfil({ hasProfile: true, icc: Buffer.alloc(200, 0xff) }), null);
    assert.strictEqual(t.fremdesProfil({ hasProfile: true, icc: Buffer.alloc(10) }), null);
  });
  await check('bildInfo: abgeschnittenes JPG abgelehnt', async () => {
    const b = await rauschen(400, 300).jpeg({ quality: 90 }).toBuffer();
    await assert.rejects(kb.bildInfo(b.subarray(0, Math.floor(b.length * 0.6))), /beschädigt oder unvollständig/);
  });
  await check('bildInfo: abgeschnittenes PNG abgelehnt', async () => {
    const b = await rauschen(400, 300).png().toBuffer();
    await assert.rejects(kb.bildInfo(b.subarray(0, Math.floor(b.length * 0.6))), /nicht lesbar/);
  });
  await check('bildInfo: Müll nach JPG-Kennung abgelehnt', async () => {
    await assert.rejects(kb.bildInfo(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7)])), /nicht lesbar/);
  });
  await check('bildInfo: Riesenmaße im Kopf werden vor dem Dekodieren abgelehnt', async () => {
    const start = Date.now();
    await assert.rejects(kb.bildInfo(riesenPng(60000, 60000)), /zu groß in Pixeln \(60000 x 60000 px/);
    assert.ok(Date.now() - start < 2000);
    await assert.rejects(kb.bildInfo(await jpg(1200, 100), { maxKante: 1000 }), /1200 x 100 px, höchstens 1000 px Kante/);
    await assert.rejects(kb.bildInfo(await jpg(1000, 1000), { maxPixel: 0.5e6 }), /höchstens 0.5 Mio. Pixel/);
  });
  await check('bildInfo: keine Bilddatei', async () => {
    await assert.rejects(kb.bildInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')), /Kein unterstütztes Bildformat/);
    await assert.rejects(kb.bildInfo(Buffer.alloc(0)), /Keine Bilddaten/);
    await assert.rejects(kb.bildInfo(null), /Keine Bilddaten/);
  });

  // --- Dekompressionsbombe: progressive JPEGs / PNGs mit Interlace ---
  await check('dekodierBedarf: Schätzung je Bildart', () => {
    const d = (m) => t.dekodierBedarf({ width: 6000, height: 4000, channels: 3, depth: 'uchar', ...m });
    assert.strictEqual(d({ format: 'jpeg', isProgressive: false, chromaSubsampling: '4:4:4' }), 0); // Baseline: zeilenweise
    assert.strictEqual(d({ format: 'jpeg', isProgressive: true, chromaSubsampling: '4:4:4' }), 144e6); // gemessen ~6 B/px
    assert.strictEqual(d({ format: 'jpeg', isProgressive: true, chromaSubsampling: '4:2:0' }), 96e6); // gemessen ~3 B/px
    assert.strictEqual(d({ format: 'jpeg', isProgressive: true, channels: 1, chromaSubsampling: '4:4:4' }), 48e6);
    assert.strictEqual(d({ format: 'jpeg', isProgressive: true, channels: 4, chromaSubsampling: '4:2:0:4' }), 144e6); // CMYK
    assert.strictEqual(d({ format: 'jpeg', isProgressive: true, channels: undefined }), 144e6); // Kanäle unbekannt: 3
    assert.strictEqual(d({ format: 'png', isProgressive: true }), 72e6);
    assert.strictEqual(d({ format: 'png', isProgressive: true, channels: 4, depth: 'ushort' }), 192e6);
    assert.strictEqual(d({ format: 'png', isProgressive: false, channels: 4, depth: 'ushort' }), 0);
    assert.strictEqual(t.dekodierBedarf({ format: 'png', isProgressive: true }), 0); // ohne Maße
    assert.strictEqual(t.dekodierBedarf(null), 0);
    assert.strictEqual(kb.MAX_DEKODIER_BYTES, 120e6);
  });
  await check('bildInfo: zu großes progressives JPEG bzw. PNG mit Interlace wird vor dem Dekodieren abgelehnt', async () => {
    const start = Date.now();
    const grenzen = { maxKante: 10000, maxPixel: 50e6 }; // wie beim Upload
    await assert.rejects(kb.bildInfo(await progressivesJpg(6000, 4000), grenzen),
      /^Error: Bild ist progressiv bzw\. mit Interlace gespeichert und zu groß zum Prüfen \(6000 x 4000 px, ca\. 144 MB Speicher beim Dekodieren, höchstens 120 MB\) – bitte als normales \(Baseline-\)JPG bzw\. PNG ohne Interlace/);
    // Fall aus dem Review: 16-Bit-RGBA-PNG mit Interlace (7000 x 7000 px)
    await assert.rejects(kb.bildInfo(riesenPng(7000, 7000, { tiefe: 16, farbtyp: 6, interlace: 1 }), grenzen), /progressiv bzw\. mit Interlace.*7000 x 7000 px, ca\. 392 MB/);
    // ohne Interlace bzw. mit Interlace unter der Grenze: nicht wegen der Schätzung abgelehnt (hier nur, weil die Daten fehlen)
    const nichtGeschaetzt = (e) => !/progressiv/.test(e.message) && /nicht lesbar/.test(e.message);
    await assert.rejects(kb.bildInfo(riesenPng(7000, 7000, { tiefe: 16, farbtyp: 6 }), grenzen), nichtGeschaetzt);
    await assert.rejects(kb.bildInfo(riesenPng(2000, 2000, { interlace: 1 }), grenzen), nichtGeschaetzt);
    assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
  });
  await check('bildInfo/vorschau/Kachel: echte progressive JPEGs und PNGs mit Interlace normaler Größe gehen weiter', async () => {
    const pj = await rauschen(1200, 800).jpeg({ progressive: true }).toBuffer();
    const pp = await flaeche(300, 200, '#2a7f3f').png({ progressive: true }).toBuffer();
    assert.strictEqual((await sharp(pj).metadata()).isProgressive, true);
    assert.strictEqual((await sharp(pp).metadata()).isProgressive, true);
    assert.deepStrictEqual(await kb.bildInfo(pj), { format: 'jpg', breite: 1200, hoehe: 800, orientierung: 1, farbraum: 'srgb', alpha: false });
    assert.strictEqual((await kb.bildInfo(pp)).format, 'png');
    assert.deepStrictEqual((({ width, height }) => [width, height])(await sharp(await kb.vorschau(pj, { kante: 300 })).metadata()), [300, 200]);
    const k = await t.kachelBild(sharp, pp, 220);
    assert.deepStrictEqual([k.info.width, k.info.height], [220, 147]);
  });
  await check('vorschau: zu großes progressives Bild (auch aus WinMAX) wird vor dem Dekodieren abgelehnt', async () => {
    await assert.rejects(kb.vorschau(await progressivesJpg(6000, 4000)), /progressiv bzw\. mit Interlace.*6000 x 4000 px.*Baseline/);
    await assert.rejects(kb.vorschau(riesenPng(7000, 7000, { tiefe: 16, farbtyp: 6, interlace: 1 }), { kante: 220 }), /progressiv bzw\. mit Interlace/);
    assert.strictEqual(t.laufend(), 0);
  });
  await check('Kachel: zu großes progressives Bild wird graue Kachel mit Grund, nichts wird geworfen', async () => {
    const bombe = await progressivesJpg(6000, 4000);
    assert.deepStrictEqual(await t.kachelBild(sharp, bombe, 220), { fehler: 'progressiv, zu groß' });
    assert.strictEqual(await t.kachelBild(sharp, Buffer.from('kein Bild'), 220), null);
    const gut = await jpg(800, 600, '#2a7f3f');
    const [b] = await kb.kontaktabzug([
      { buffer: gut, zeilen: ['1'] },
      { buffer: bombe, zeilen: ['2'] },
      { buffer: riesenPng(7000, 7000, { tiefe: 16, farbtyp: 6, interlace: 1 }), zeilen: ['3'] },
      { buffer: Buffer.from('kein Bild'), zeilen: ['4'] },
    ]);
    const m = t.blattMasse(4, { spalten: 5, kante: 220 });
    const mitte = (i) => ({ x: m.pos(i).x + m.innen + 110 + 60, y: m.pos(i).y + m.innen + 110 + 60 });
    assert.ok(istGrau(await pixel(b, mitte(1).x, mitte(1).y)), 'progressives JPEG nicht grau');
    assert.ok(istGrau(await pixel(b, mitte(2).x, mitte(2).y)), 'PNG mit Interlace nicht grau');
    const g = await pixel(b, mitte(0).x, mitte(0).y);
    assert.ok(g[1] > 100 && g[0] < 80, `nicht grün: ${g}`);
    // Grund als zweite weiße Zeile unter "Bild nicht lesbar": im Streifen darunter liegen helle Pixel – bei einer
    // gewöhnlich unlesbaren Kachel nicht
    const hell = async (i) => (await sharp(b).extract({ left: m.pos(i).x + m.innen, top: m.pos(i).y + m.innen + 110 + 4, width: 220, height: 20 }).greyscale().raw().toBuffer()).filter((v) => v > 230).length;
    assert.ok(await hell(1) > 30, 'kein Grund unter "Bild nicht lesbar"');
    assert.ok(await hell(2) > 30, 'kein Grund unter "Bild nicht lesbar" (PNG)');
    assert.ok(await hell(3) < 5, 'Grund bei gewöhnlich unlesbarer Kachel');
    assert.ok(istGrau(await pixel(b, mitte(3).x, mitte(3).y)), 'unlesbare Kachel nicht grau');
  });

  // --- vorschau ---
  await check('vorschau: JPEG, nach EXIF gedreht, eingepasst', async () => {
    const b = await flaeche(2000, 1000).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const v = await kb.vorschau(b);
    assert.ok(v[0] === 0xff && v[1] === 0xd8 && v[2] === 0xff);
    const m = await sharp(v).metadata();
    assert.deepStrictEqual([m.width, m.height, m.orientation], [256, 512, undefined]);
    const k = await sharp(await kb.vorschau(b, { kante: 128 })).metadata();
    assert.deepStrictEqual([k.width, k.height], [64, 128]);
  });
  await check('vorschau: nie vergrößert', async () => {
    const m = await sharp(await kb.vorschau(await jpg(100, 50))).metadata();
    assert.deepStrictEqual([m.width, m.height], [100, 50]);
  });
  await check('vorschau: Transparenz auf Weiß', async () => {
    const b = await flaeche(100, 100, { r: 255, g: 0, b: 0, alpha: 0 }, 4).png().toBuffer();
    const p = await pixel(await kb.vorschau(b), 50, 50);
    assert.ok(p.every((x) => x > 245), String(p));
  });
  await check('vorschau: kaputtes Bild wirft verständlich', async () => {
    await assert.rejects(kb.vorschau(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)])), /Bild nicht lesbar/);
  });

  // --- kontaktabzug ---
  await check('kontaktabzug: Blätter, Raster, Größe, kaputte und hervorgehobene Kacheln', async () => {
    const gut = await jpg(800, 600, '#2a7f3f');
    const kacheln = [];
    for (let i = 0; i < 30; i++) kacheln.push({ buffer: gut, zeilen: [`99990${i}`, `Bild_${i}.jpg`, '1200 x 800 px'] });
    kacheln[1] = { buffer: Buffer.from('kein Bild'), zeilen: ['kaputt'] };
    kacheln[2] = { buffer: null, zeilen: ['fehlt'] };
    kacheln[3].hervorheben = true;
    kacheln[4].zeilen = ['<script>alert(1)</script> & "x" \'y\'', 'ä'.repeat(200), '\u0000\u0007', 'vierte Zeile wird ignoriert'];
    const blaetter = await kb.kontaktabzug(kacheln);
    assert.strictEqual(blaetter.length, 2);
    const m = t.blattMasse(25, { spalten: 5, kante: 220 });
    const meta = await sharp(blaetter[0]).metadata();
    assert.deepStrictEqual([meta.format, meta.width, meta.height], ['jpeg', m.breite, m.hoehe]);
    const m5 = t.blattMasse(5, { spalten: 5, kante: 220 });
    const meta2 = await sharp(blaetter[1]).metadata();
    assert.deepStrictEqual([meta2.width, meta2.height], [m5.breite, m5.hoehe]);
    for (const b of blaetter) assert.ok(b.length <= kb.MAX_BLATT_BYTES, String(b.length));
    // kaputte Kachel grau, gute Kachel grün, hervorgehobene mit rotem Rahmen
    const mitte = (i) => ({ x: m.pos(i).x + m.innen + 110 + 20, y: m.pos(i).y + m.innen + 110 + 30 });
    assert.ok(istGrau(await pixel(blaetter[0], mitte(1).x, mitte(1).y)), 'kaputt nicht grau');
    assert.ok(istGrau(await pixel(blaetter[0], mitte(2).x, mitte(2).y)), 'fehlend nicht grau');
    const g = await pixel(blaetter[0], mitte(0).x, mitte(0).y);
    assert.ok(g[1] > 100 && g[0] < 80, `nicht grün: ${g}`);
    assert.ok(istRot(await pixel(blaetter[0], m.pos(3).x + 3, m.pos(3).y + 40)), 'kein roter Rahmen');
    assert.ok(!istRot(await pixel(blaetter[0], m.pos(0).x + 3, m.pos(0).y + 40)), 'roter Rahmen ohne hervorheben');
  });
  // Fehlt die Schrift, zeichnet librsvg gleich große Ersatzkästchen – dunkle Pixel gibt es dann trotzdem (sogar mehr).
  // Deshalb "MMMMMMMM" gegen "iiiiiiii": mit Schrift Verhältnis rund 4,5 bis 6, mit Kästchen 1,0. Schlägt das auf dem
  // Server fehl: Paket fonts-dejavu-core installieren und den Dienst neu starten.
  await check('kontaktabzug: Beschriftung wird lesbar gezeichnet (Schrift vorhanden)', async () => {
    assert.strictEqual(await kb.schriftOk(), true, kb.FEHLER_SCHRIFT);
    assert.ok(await t.schriftVerhaeltnis(sharp) >= 2);
    const gut = await jpg(400, 400, '#ffffff');
    const zaehleDunkel = async (zeilen) => {
      const [b] = await kb.kontaktabzug([{ buffer: gut, zeilen }], { spalten: 1 });
      const m = t.blattMasse(1, { spalten: 1, kante: 220 });
      const roh = await sharp(b).extract({ left: m.innen + 10, top: 10 + m.innen + 220 + 4, width: 220, height: 3 * m.zeile }).greyscale().raw().toBuffer();
      return roh.filter((v) => v < 100).length;
    };
    const ohne = await zaehleDunkel([]);
    assert.ok(ohne < 5, `ohne Text ${ohne} dunkle Pixel`);
    const fettM = await zaehleDunkel(['MMMMMMMM']); // erste Zeile fett
    const fettI = await zaehleDunkel(['iiiiiiii']);
    const M = await zaehleDunkel(['', 'MMMMMMMM']); // zweite Zeile normal
    const I = await zaehleDunkel(['', 'iiiiiiii']);
    assert.ok(fettI > 10 && I > 10, `kaum Text: fett i ${fettI}, i ${I}`);
    assert.ok(fettM / fettI >= 2, `fett: M ${fettM}, i ${fettI} – Ersatzkästchen statt Buchstaben?`);
    assert.ok(M / I >= 2, `normal: M ${M}, i ${I} – Ersatzkästchen statt Buchstaben?`);
  });
  await check('ohne Schrift: kontaktabzug lehnt ab, Vorschau und Bildangaben gehen weiter (eigener Prozess, leerer Schriftordner)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-ohne-schrift-'));
    try {
      const pfad = (name) => path.join(dir, name);
      const xmlPfad = (name) => pfad(name).replace(/\\/g, '/').replace(/&/g, '&amp;').replace(/</g, '&lt;');
      fs.mkdirSync(pfad('leer'));
      fs.mkdirSync(pfad('cache'));
      fs.writeFileSync(pfad('fonts.conf'), `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n  <dir>${xmlPfad('leer')}</dir>\n  <cachedir>${xmlPfad('cache')}</cachedir>\n</fontconfig>\n`);
      fs.writeFileSync(pfad('bild.jpg'), await jpg(400, 300, '#2a7f3f'));
      fs.writeFileSync(pfad('kind.js'), `
        const fs = require('fs');
        const kb = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'kontrollbilder'))});
        const bild = fs.readFileSync(${JSON.stringify(pfad('bild.jpg'))});
        (async () => {
          const r = { schriftOk: await kb.schriftOk() };
          try { await kb.kontaktabzug([{ buffer: bild, zeilen: ['50000009 · Hauptbild'] }]); r.kontaktabzug = 'kein Fehler'; } catch (e) { r.kontaktabzug = e.message; }
          try { r.vorschau = (await kb.vorschau(bild)).length > 0; } catch (e) { r.vorschau = e.message; }
          try { r.bildInfo = (await kb.bildInfo(bild)).format; } catch (e) { r.bildInfo = e.message; }
          console.log(JSON.stringify(r));
        })().catch((e) => { console.log(JSON.stringify({ fehler: e.message })); });
      `);
      const r = spawnSync(process.execPath, [pfad('kind.js')], { env: { ...process.env, FONTCONFIG_FILE: pfad('fonts.conf') }, encoding: 'utf8', timeout: 60000 });
      const zeile = String(r.stdout || '').trim().split('\n').pop();
      let j;
      try {
        j = JSON.parse(zeile);
      } catch {
        throw new Error(`Kindprozess ohne Ergebnis (Status ${r.status}): ${r.stdout} ${r.stderr}`);
      }
      assert.deepStrictEqual(j, { schriftOk: false, kontaktabzug: kb.FEHLER_SCHRIFT, vorschau: true, bildInfo: 'jpg' });
      assert.strictEqual(kb.FEHLER_SCHRIFT, 'Schrift für die Beschriftung fehlt – Kontrollbilder nicht möglich (Paket fonts-dejavu-core installieren)');
      assert.match(r.stderr, /Kontrollbilder: Schrift für die Beschriftung fehlt.*Selbsttest M\/i [01]\.\d\d, nötig 2/); // Hinweis im Journal
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await check('kontaktabzug: Blatt bleibt auch mit Rauschen unter 900 KB', async () => {
    const roh = await rauschen(400, 400).jpeg({ quality: 95 }).toBuffer();
    const kacheln = Array.from({ length: 40 }, (_, i) => ({ buffer: roh, zeilen: [`${i}`] }));
    const blaetter = await kb.kontaktabzug(kacheln, { spalten: 8, kante: 400, maxJeBlatt: 40 });
    assert.strictEqual(blaetter.length, 1);
    assert.ok(blaetter[0].length <= kb.MAX_BLATT_BYTES, String(blaetter[0].length));
  });
  await check('kontaktabzug: Grenzen der Optionen, leere Liste, falsche Eingabe', async () => {
    const [b] = await kb.kontaktabzug([{ buffer: await jpg(50, 50), zeilen: ['x'] }], { spalten: 99, kante: 100000, maxJeBlatt: 1000 });
    const m = t.blattMasse(1, { spalten: 8, kante: 400 });
    assert.strictEqual((await sharp(b).metadata()).width, m.breite);
    assert.deepStrictEqual(await kb.kontaktabzug([]), []);
    await assert.rejects(kb.kontaktabzug('x'), /Liste/);
    const viele = await kb.kontaktabzug(Array.from({ length: 3 }, () => ({ buffer: null })), { maxJeBlatt: 1 });
    assert.strictEqual(viele.length, 3);
  });

  // --- ohne sharp ---
  await check('ohne sharp: alle Funktionen lehnen ab', async () => {
    t.setzeSharp(null);
    try {
      assert.strictEqual(kb.verfuegbar(), false);
      const b = await jpg(10, 10);
      for (const p of [kb.bildInfo(b), kb.vorschau(b), kb.kontaktabzug([{ buffer: b }]), kb.schriftOk(), kb.fuerWinmax(b)]) {
        await assert.rejects(p, (e) => e.message === kb.FEHLER_SHARP);
      }
      assert.strictEqual(kb.FEHLER_SHARP, 'Bildbibliothek sharp nicht verfügbar – Kontrollbilder nicht möglich');
    } finally {
      t.setzeSharp(undefined);
    }
    assert.strictEqual(kb.verfuegbar(), true);
    assert.strictEqual((await kb.bildInfo(await jpg(10, 10))).format, 'jpg');
    assert.strictEqual(await kb.schriftOk(), true); // Selbsttest nach dem Neuladen erneut gelaufen
  });

  console.log(`${ok} Tests ok`);
})().catch((e) => {
  console.error('FEHLER', e.stack || e.message);
  process.exitCode = 1;
});
