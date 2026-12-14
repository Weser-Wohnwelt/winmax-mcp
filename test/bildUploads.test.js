// Tests für den Bild-Upload (Phase D): Links, Annahme, Prüfungen, Kontingente, Ablauf, Ablage auf der Platte,
// HTTP-Weg (Express auf 127.0.0.1 mit freiem Port) und die Werkzeuge. Ohne WinMAX und ohne Netz nach außen.
// Braucht express und sharp (node_modules). Aufruf: node test/bildUploads.test.js
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const express = require('express');
const sharp = require('sharp');
const kb = require('../src/kontrollbilder');
const bu = require('../src/bildUploads');

const t = bu._test;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bilduploads-'));
const ablage = path.join(tmp, 'bilder');
t.setzeAblage(ablage);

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
const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function bisWahr(fn, ms = 3000) {
  const ende = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > ende) throw new Error('Zeitüberschreitung beim Warten');
    await warte(5);
  }
}
function leeren() {
  for (const id of [...t.bilder.keys()]) {
    const b = t.bilder.get(id);
    try { fs.unlinkSync(b.datei); } catch { /* egal */ }
    if (b.winmax && b.winmax.datei) try { fs.unlinkSync(b.winmax.datei); } catch { /* egal */ }
    t.bilder.delete(id);
  }
  t.tickets.clear();
}
const dateienInAblage = () => fs.readdirSync(ablage).sort();
// Neuer Link; ältere Links desselben Logins fallen weg, damit die Grenze von 5 offenen Links die Tests nicht stört
// (die beiden jüngsten bleiben – manche Tests brauchen zwei Links)
function link(login, opts) {
  const offen = [...t.tickets.entries()].filter(([, x]) => x.login === login);
  for (const [k] of offen.slice(0, Math.max(0, offen.length - 2))) t.tickets.delete(k);
  return bu.neuesBildTicket(login, opts);
}

// --- Testbilder ---
let farbe = 0;
// jedes Bild mit eigener Farbe -> eigene Prüfsumme
const naechsteFarbe = () => { farbe++; return { r: farbe % 256, g: (farbe * 7) % 256, b: (farbe * 13) % 256 }; };
const jpg = (b = 1200, h = 900) => sharp({ create: { width: b, height: h, channels: 3, background: naechsteFarbe() } }).jpeg({ quality: 90 }).toBuffer();
const png = (b = 1000, h = 1000) => sharp({ create: { width: b, height: h, channels: 4, background: { ...naechsteFarbe(), alpha: 0.5 } } }).png().toBuffer();
function rauschen(b, h) {
  const roh = Buffer.alloc(b * h * 3);
  for (let i = 0; i < roh.length; i++) roh[i] = (Math.random() * 256) | 0;
  return sharp(roh, { raw: { width: b, height: h, channels: 3 } });
}
// JPEG mit anderen Maßen im Kopf (Inhalt bleibt klein)
async function jpgMitMassen(breite, hoehe) {
  const b = Buffer.from(await jpg(16, 16));
  for (let i = 2; i < b.length - 9; i++) {
    if (b[i] === 0xff && (b[i + 1] === 0xc0 || b[i + 1] === 0xc2)) {
      b.writeUInt16BE(hoehe, i + 5);
      b.writeUInt16BE(breite, i + 7);
      return b;
    }
  }
  throw new Error('SOF nicht gefunden');
}

// --- HTTP ---
function anfrage(port, method, pfad, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const kopf = { ...headers };
    if (body !== undefined && kopf['Content-Length'] === undefined && kopf['Transfer-Encoding'] === undefined) kopf['Content-Length'] = body.length;
    const req = http.request({ host: '127.0.0.1', port, method, path: pfad, headers: kopf }, (res) => {
      const teile = [];
      res.on('data', (c) => teile.push(c));
      res.on('end', () => {
        const text = Buffer.concat(teile).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* kein JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
// Upload, der hängen bleibt (Kopf und ein paar Bytes gesendet, Rest fehlt)
function haengenderUpload(port, pfad) {
  const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: pfad, headers: { 'Content-Length': 100000 } });
  req.on('error', () => {});
  req.on('response', (res) => { req.antwort = res.statusCode; res.resume(); });
  req.write(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  return req;
}

// --- Upload-Befehle echt ausführen (bash/curl überall, wo vorhanden; PowerShell nur unter Windows) ---
function laufen(prog, args, ms = 120000) {
  return new Promise((resolve) => {
    let k;
    try {
      k = cp.spawn(prog, args, { windowsHide: true });
    } catch (e) {
      resolve({ fehler: e });
      return;
    }
    const out = [];
    const err = [];
    const uhr = setTimeout(() => k.kill(), ms);
    k.on('error', (e) => { clearTimeout(uhr); resolve({ fehler: e }); });
    k.stdout.on('data', (c) => out.push(c));
    k.stderr.on('data', (c) => err.push(c));
    k.on('close', (code) => { clearTimeout(uhr); resolve({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }); });
  });
}
async function bashTauglich() {
  const r = await laufen('bash', ['-c', 'uname -s; command -v curl find xargs tr wc'], 30000);
  if (r.fehler || r.code !== 0) return false;
  // unter Windows nur Git-Bash/MSYS (die WSL-bash sähe ein anderes Dateisystem)
  return process.platform !== 'win32' || /MINGW|MSYS|CYGWIN/i.test(r.out.split('\n')[0]);
}
const posixPfad = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, l) => `/${l.toLowerCase()}`) : p);
// Ordnerpfad so einsetzen, wie es der Hinweis verlangt (einfache Anführungszeichen, ' als '\'' bzw. '')
const mitBashOrdner = (cmd, dir) => cmd.replace("DIR='/pfad'", () => `DIR='${posixPfad(dir).replace(/'/g, "'\\''")}'`);
const mitPsOrdner = (cmd, dir) => cmd.replace("$Dir = 'C:\\Pfad'", () => `$Dir = '${dir.replace(/'/g, "''")}'`);
// Zeilen "Datei<Trenner>Rest" -> Map
function zeilenMap(text, trenner) {
  const m = new Map();
  for (const z of text.split(/\r?\n/).filter(Boolean)) {
    const i = z.indexOf(trenner);
    assert.ok(i > 0, `Zeile ohne Datei vorn: ${z}`);
    assert.ok(!m.has(z.slice(0, i)), `Datei doppelt: ${z}`);
    m.set(z.slice(0, i), z.slice(i + trenner.length));
  }
  return m;
}

async function befehleEcht(port) {
  const bashOk = await bashTauglich();
  const psOk = process.platform === 'win32';
  if (!bashOk && !psOk) {
    console.log('Hinweis: weder bash mit curl noch PowerShell verfügbar – Befehle nicht echt geprüft');
    return;
  }
  const dir = path.join(tmp, "Bilder [MDB] {x} Größe it's");
  fs.mkdirSync(dir, { recursive: true });
  const riesig = Buffer.alloc(bu.MAX_BILD_UPLOAD_BYTES + 1, 1);
  riesig[0] = 0xff; riesig[1] = 0xd8; riesig[2] = 0xff;
  const dateien = {
    'Sofa [1].jpg': await jpg(), 'Sofa {grau}.png': await png(), 'Größe Süd.jpg': await jpg(), "it's.JPG": await jpg(),
    'kaputt.jpg': Buffer.from('kein Bild'), 'riesig.jpg': riesig, 'notiz.txt': Buffer.from('nicht senden'),
  };
  for (const [n, d] of Object.entries(dateien)) fs.writeFileSync(path.join(dir, n), d);
  const gesendet = ['Sofa [1].jpg', 'Sofa {grau}.png', 'Größe Süd.jpg', "it's.JPG", 'kaputt.jpg'];
  const alleBilder = [...gesendet, 'riesig.jpg'].sort();
  const ZU_GROSS = 'uebersprungen: groesser als 10 MB, nicht gesendet';
  // Gegenstelle, die jede Verbindung sofort trennt (curl-Transportfehler)
  const tot = net.createServer((s) => s.destroy());
  await new Promise((r) => tot.listen(0, '127.0.0.1', r));
  const totUrl = `http://127.0.0.1:${tot.address().port}/upload/bild/x/`;
  const pruefeAntworten = (m, art) => {
    assert.deepStrictEqual([...m.keys()].sort(), alleBilder, `${art}: ${[...m.keys()]}`);
    assert.strictEqual(m.get('riesig.jpg'), ZU_GROSS, art);
    assert.match(JSON.parse(m.get('kaputt.jpg')).fehler, /keine JPG- oder PNG-Datei/, art);
    for (const n of gesendet.filter((x) => x !== 'kaputt.jpg')) {
      const j = JSON.parse(m.get(n));
      assert.match(j.bild_id || '', /^B[0-9A-F]{12}$/, `${art} ${n}: ${m.get(n)}`);
      assert.strictEqual(j.dateiname, t.sicherName(n), art);
    }
  };
  try {
    leeren();
    if (bashOk) {
      const url = `http://127.0.0.1:${port}/upload/bild/${link('echt', { anzahl: 50 }).token}/`;
      const b = t.uploadBefehle(url);
      const seq = await laufen('bash', ['-c', mitBashOrdner(b.bash, dir)]);
      assert.strictEqual(seq.code, 0, seq.err);
      pruefeAntworten(zeilenMap(seq.out, '\t'), 'bash');
      assert.deepStrictEqual(bu.listeBilder('echt').map((x) => x.dateiname).sort(), ['Größe Süd.jpg', 'Sofa _1_.jpg', 'Sofa _grau_.png', 'it_s.JPG']);
      const par = await laufen('bash', ['-c', mitBashOrdner(b.bash_parallel, dir)]);
      assert.strictEqual(par.code, 0, par.err);
      const mp = zeilenMap(par.out, '\t');
      pruefeAntworten(mp, 'bash_parallel');
      assert.strictEqual(JSON.parse(mp.get('Sofa [1].jpg')).doppelt, true); // dieselben Dateien: erkannt
      // Verbindungsfehler: Datei vorn, Meldung in einer Zeile
      const f = await laufen('bash', ['-c', mitBashOrdner(t.uploadBefehle(totUrl).bash, dir)]);
      const mf = zeilenMap(f.out, '\t');
      assert.deepStrictEqual([...mf.keys()].sort(), alleBilder, f.out);
      for (const n of gesendet) assert.match(mf.get(n), /^nicht gesendet - curl: \(\d+\) /, `${n}: ${mf.get(n)}`);
      assert.strictEqual(mf.get('riesig.jpg'), ZU_GROSS);
    } else {
      console.log('Hinweis: bash mit curl nicht verfügbar – bash-Befehle nicht echt geprüft');
    }
    if (psOk) {
      leeren();
      const ps = async (cmd) => {
        const skript = path.join(tmp, `upload-${Date.now()}.ps1`);
        // wie eine Eingabe in der Konsole; Ausgabe als UTF-8, damit die Umlaute im Test lesbar ankommen
        fs.writeFileSync(skript, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${mitPsOrdner(cmd, dir)}\n`, 'utf8')]));
        try {
          return await laufen('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', skript]);
        } finally {
          fs.unlinkSync(skript);
        }
      };
      const url = `http://127.0.0.1:${port}/upload/bild/${link('echt', { anzahl: 50 }).token}/`;
      const r = await ps(t.uploadBefehle(url).powershell);
      assert.ok(!r.fehler && r.code === 0, `${r.fehler || ''} ${r.err}`);
      pruefeAntworten(zeilenMap(r.out, ': '), 'powershell');
      assert.deepStrictEqual(bu.listeBilder('echt').map((x) => x.dateiname).sort(), ['Größe Süd.jpg', 'Sofa _1_.jpg', 'Sofa _grau_.png', 'it_s.JPG']);
      const f = await ps(t.uploadBefehle(totUrl).powershell);
      const mf = zeilenMap(f.out, ': ');
      assert.deepStrictEqual([...mf.keys()].sort(), alleBilder, f.out);
      for (const n of gesendet) assert.match(mf.get(n), /^nicht gesendet - \S/, `${n}: ${mf.get(n)}`);
      assert.strictEqual(mf.get('riesig.jpg'), ZU_GROSS);
    }
  } finally {
    await new Promise((r) => tot.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
    leeren();
  }
}

(async () => {
  await check('Konstanten', () => {
    assert.strictEqual(bu.MAX_BILD_UPLOAD_BYTES, 10 * 1024 * 1024);
    assert.strictEqual(bu.BILD_TTL_MS, 24 * 60 * 60 * 1000);
    assert.strictEqual(bu.MIN_KANTE_PX, 800);
  });

  // --- Links ---
  await check('Link: Format, Standardanzahl, Gültigkeit', () => {
    const r = bu.neuesBildTicket('a');
    assert.match(r.token, /^[A-Za-z0-9_-]{43}$/);
    assert.strictEqual(r.max, 400);
    assert.ok(Math.abs(r.ablauf - (Date.now() + 60 * 60 * 1000)) < 2000);
    assert.strictEqual(t.tickets.get(r.token).login, 'a');
    assert.strictEqual(bu.neuesBildTicket('a', { anzahl: 1000 }).max, 1000);
    leeren();
  });
  await check('Link: anzahl geprüft', () => {
    for (const anzahl of [0, 1001, 1.5, 'x', -1, null]) assert.throws(() => bu.neuesBildTicket('a', { anzahl }), /anzahl/, String(anzahl));
    assert.throws(() => bu.neuesBildTicket('', {}), /Login/);
  });
  await check('Link: höchstens 5 offene je Login, verbrauchte zählen nicht', () => {
    const tokens = [];
    for (let i = 0; i < 5; i++) tokens.push(bu.neuesBildTicket('a', { anzahl: 1 }).token);
    assert.throws(() => bu.neuesBildTicket('a'), /Zu viele offene/);
    // Text ehrlich: gilt für alle Kollegen am Login, nur einen Link aus DIESEM Chat weiter benutzen
    // (fremde Links kennt man nicht), Uhrzeit des nächsten Ablaufs, dringend Administrator
    let text = '';
    try { bu.neuesBildTicket('a'); } catch (e) { text = e.message; }
    assert.match(text, /für den Login a \(alle Kollegen mit diesem Login zusammen\)/);
    assert.match(text, /in diesem Chat schon ein Link ausgegeben/);
    assert.match(text, /bis \d\d:\d\d Uhr warten/);
    assert.match(text, /dringend: den Administrator des Connectors informieren/);
    assert.ok(!/einen vorhandenen weiter benutzen/.test(text), text);
    assert.doesNotThrow(() => bu.neuesBildTicket('b'));
    t.tickets.get(tokens[0]).angenommen = 1; // verbraucht
    assert.doesNotThrow(() => bu.neuesBildTicket('a'));
    t.tickets.get(tokens[1]).ablauf = Date.now() - 1; // abgelaufen
    assert.doesNotThrow(() => bu.neuesBildTicket('a'));
    leeren();
  });

  // --- Annahme ---
  await check('Annahme: JPG ohne Hinweise, Datei atomar in der Ablage', async () => {
    const { token } = link('a');
    const daten = await jpg(1200, 900);
    const r = await bu.nimmBildAn(token, 'Sofa grau.jpg', daten);
    assert.strictEqual(r.status, 200, r.fehler);
    const e = r.ergebnis;
    assert.match(e.bild_id, /^B[0-9A-F]{12}$/);
    assert.deepStrictEqual(
      { ...e, bild_id: 'X' },
      { bild_id: 'X', dateiname: 'Sofa grau.jpg', groesse: daten.length, breite: 1200, hoehe: 900, format: 'jpg', sha256: require('crypto').createHash('sha256').update(daten).digest('hex'), hinweise: [] }
    );
    assert.deepStrictEqual(dateienInAblage(), [`${e.bild_id}.jpg`]); // keine Temp-Datei übrig
    assert.ok(fs.readFileSync(path.join(ablage, `${e.bild_id}.jpg`)).equals(daten));
    assert.strictEqual(t.tickets.get(token).angenommen, 1);
  });
  await check('Annahme: Hinweise klein und was die Aufbereitung für WinMAX ändert (verkleinern, komprimieren, EXIF, CMYK, Profil, PNG)', async () => {
    const { token } = link('a');
    const klein = await bu.nimmBildAn(token, 'klein.jpg', await jpg(799, 500));
    assert.deepStrictEqual(klein.ergebnis.hinweise, ['kleiner als 800 px an der längeren Kante – für den Webshop zu klein']);
    const grenze = await bu.nimmBildAn(token, 'grenze.jpg', await jpg(800, 300));
    assert.deepStrictEqual(grenze.ergebnis.hinweise, []);
    const exif = await bu.nimmBildAn(token, 'exif.jpg', await sharp({ create: { width: 1000, height: 900, channels: 3, background: naechsteFarbe() } }).jpeg().withMetadata({ orientation: 6 }).toBuffer());
    assert.deepStrictEqual(exif.ergebnis.hinweise, ['wird für WinMAX gerade gedreht (EXIF 6)']);
    assert.strictEqual(exif.ergebnis.breite, 1000); // wie gespeichert
    const breit = await jpg(2400, 1600);
    const v = await bu.nimmBildAn(token, 'breit.jpg', breit);
    assert.deepStrictEqual(v.ergebnis.hinweise, [`wird für WinMAX verkleinert (2400x1600, ${Math.round(breit.length / 1024)} KB)`]);
    // PNG ohne Alphakanal über 5 MB: kein "größer als 5 MB" mehr – wird neu komprimiert und als JPG gespeichert
    const gross = await rauschen(1500, 1300).png({ compressionLevel: 0 }).toBuffer();
    assert.ok(gross.length > 5 * 1024 * 1024 && gross.length <= bu.MAX_BILD_UPLOAD_BYTES, String(gross.length));
    const g = await bu.nimmBildAn(token, 'gross.png', gross);
    assert.strictEqual(g.status, 200, g.fehler);
    assert.deepStrictEqual(g.ergebnis.hinweise, [t.HINWEIS.komprimieren(gross.length), t.HINWEIS.alsJpg]);
    assert.match(g.ergebnis.hinweise[0], /^wird für WinMAX neu komprimiert \(\d,\d MB\)$/);
    assert.strictEqual(g.ergebnis.format, 'png');
    // PNG mit Alphakanal über 5 MB: bleibt evtl. PNG über 5 MB – die Vorschau prüft das
    const roh = Buffer.alloc(1500 * 1300 * 4);
    for (let i = 0; i < roh.length; i++) roh[i] = (Math.random() * 256) | 0;
    const grossAlpha = await sharp(roh, { raw: { width: 1500, height: 1300, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
    const ga = await bu.nimmBildAn(token, 'gross-alpha.png', grossAlpha);
    assert.deepStrictEqual(ga.ergebnis.hinweise, [t.HINWEIS.komprimieren(grossAlpha.length), t.HINWEIS.gross]);
    const cmyk = await bu.nimmBildAn(token, 'cmyk.jpg', await sharp({ create: { width: 900, height: 900, channels: 3, background: naechsteFarbe() } }).toColourspace('cmyk').jpeg().toBuffer());
    assert.deepStrictEqual(cmyk.ergebnis.hinweise, [t.HINWEIS.cmyk]);
    assert.match(t.HINWEIS.cmyk, /wird für WinMAX in sRGB umgewandelt/);
    const p3 = await bu.nimmBildAn(token, 'p3.jpg', await sharp({ create: { width: 900, height: 900, channels: 3, background: naechsteFarbe() } }).withIccProfile('p3').jpeg().toBuffer());
    assert.deepStrictEqual(p3.ergebnis.hinweise, [t.HINWEIS.farbprofil('sP3C')]);
    const opak = await bu.nimmBildAn(token, 'opak.png', await sharp({ create: { width: 900, height: 900, channels: 3, background: naechsteFarbe() } }).png().toBuffer());
    assert.deepStrictEqual(opak.ergebnis.hinweise, ['PNG ohne Transparenz – wird für WinMAX als JPG gespeichert']);
    // nie mehr die alte Warnung "WinMAX nimmt nur bis 5 MB"
    for (const r of [g, ga, v]) assert.ok(!r.ergebnis.hinweise.some((h) => /nimmt Bilder nur bis 5 MB/.test(h)));
  });
  await check('Annahme: PNG mit Transparenz', async () => {
    const r = await bu.nimmBildAn(link('a').token, 'frei.png', await png());
    assert.strictEqual(r.status, 200, r.fehler);
    assert.strictEqual(r.ergebnis.format, 'png');
    assert.ok(fs.existsSync(path.join(ablage, `${r.ergebnis.bild_id}.png`)));
  });
  await check('Annahme: unbekannter und abgelaufener Link 404', async () => {
    assert.strictEqual((await bu.nimmBildAn('gibtsnicht', 'a.jpg', await jpg())).status, 404);
    assert.strictEqual((await bu.nimmBildAn(undefined, 'a.jpg', await jpg())).status, 404);
    const { token } = link('a');
    t.tickets.get(token).ablauf = Date.now() - 1;
    assert.strictEqual((await bu.nimmBildAn(token, 'a.jpg', await jpg())).status, 404);
    assert.ok(!t.tickets.has(token)); // aufgeräumt
  });
  await check('Annahme: leer 400, zu groß 413', async () => {
    const { token } = link('a');
    assert.strictEqual((await bu.nimmBildAn(token, 'a.jpg', Buffer.alloc(0))).status, 400);
    assert.strictEqual((await bu.nimmBildAn(token, 'a.jpg', null)).status, 400);
    const riesig = Buffer.alloc(bu.MAX_BILD_UPLOAD_BYTES + 1);
    riesig[0] = 0xff; riesig[1] = 0xd8; riesig[2] = 0xff;
    assert.strictEqual((await bu.nimmBildAn(token, 'a.jpg', riesig)).status, 413);
    assert.strictEqual(t.tickets.get(token).angenommen, 0);
  });
  await check('Annahme: falscher Typ 415 (nur nach den ersten Bytes)', async () => {
    const { token } = link('a');
    const faelle = [
      [await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).webp().toBuffer(), /WebP/],
      [await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).gif().toBuffer(), /GIF/],
      [Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)]), /HEIC/],
      [Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypavif'), Buffer.alloc(40)]), /AVIF/],
      [Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj'), /PDF/],
      [Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'), /SVG/],
      [Buffer.from('PK\u0003\u0004 zip zip zip zip'), /ZIP/],
      [Buffer.from('BM' + 'x'.repeat(40)), /BMP/],
      [Buffer.from('nur Text, kein Bild'), /keine JPG- oder PNG-Datei/],
    ];
    for (const [daten, re] of faelle) {
      const r = await bu.nimmBildAn(token, 'x.jpg', daten); // Endung .jpg zählt nicht
      assert.strictEqual(r.status, 415, String(re));
      assert.match(r.fehler, re);
      assert.match(r.fehler, /nur JPG und PNG/);
    }
  });
  await check('Annahme: kaputt bzw. zu groß in Pixeln 422', async () => {
    const { token } = link('a');
    const voll = await rauschen(600, 400).jpeg({ quality: 90 }).toBuffer();
    const ab = await bu.nimmBildAn(token, 'ab.jpg', voll.subarray(0, Math.floor(voll.length / 2)));
    assert.strictEqual(ab.status, 422);
    assert.match(ab.fehler, /^ab\.jpg: Bild nicht lesbar – Datei beschädigt oder unvollständig/);
    const pngVoll = await rauschen(300, 300).png().toBuffer();
    assert.strictEqual((await bu.nimmBildAn(token, 'ab.png', pngVoll.subarray(0, 2000))).status, 422);
    assert.strictEqual((await bu.nimmBildAn(token, 'muell.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(300, 0x41)]))).status, 422);
    const riesig = await bu.nimmBildAn(token, 'riesig.jpg', await jpgMitMassen(9000, 9000));
    assert.strictEqual(riesig.status, 422);
    assert.match(riesig.fehler, /zu groß in Pixeln \(9000 x 9000 px/);
    const lang = await bu.nimmBildAn(token, 'lang.jpg', await jpgMitMassen(12000, 100));
    assert.strictEqual(lang.status, 422);
    assert.match(lang.fehler, /höchstens 10000 px Kante/);
    assert.strictEqual(t.tickets.get(token).angenommen, 0);
  });
  await check('Annahme: Dateiname ist nur Angabe (kein Pfad), sicher gekürzt', async () => {
    const { token } = link('a');
    const vorher = dateienInAblage().length;
    const name = async (n) => (await bu.nimmBildAn(token, n, await jpg(900, 900))).ergebnis.dateiname;
    assert.strictEqual(await name('../../etc/passwd.jpg'), 'passwd.jpg');
    assert.strictEqual(await name('..\\..\\Windows\\win.ini.jpg'), 'win.ini.jpg');
    assert.strictEqual(await name('<script>alert(1)</script>.jpg'), 'script_.jpg'); // Basisname nach "/" in </script>
    assert.strictEqual(await name('a<b>"c"|d?.jpg'), 'a_b__c__d_.jpg');
    assert.strictEqual(await name('...'), 'bild');
    assert.strictEqual(await name('a\u0000b\nc.jpg'), 'abc.jpg');
    assert.strictEqual(await name('Größe.jpg'), 'Größe.jpg'); // macOS-Schreibweise (NFD) -> NFC
    const lang = await name(`${'x'.repeat(300)}.jpeg`);
    assert.strictEqual(lang.length, 120);
    assert.ok(lang.endsWith('.jpeg'));
    assert.strictEqual(lang, `${'x'.repeat(60)}…${'x'.repeat(54)}.jpeg`);
    const neu = dateienInAblage();
    assert.strictEqual(neu.length, vorher + 8);
    assert.ok(neu.every((d) => /^B[0-9A-F]{12}\.(jpg|png)$/.test(d)), neu.join(','));
    assert.deepStrictEqual(fs.readdirSync(tmp), ['bilder']); // nichts außerhalb der Ablage
  });
  await check('Dateiname: Kürzung behält Anfang und Ende (Varianten erst am Ende verschieden)', () => {
    const stamm = `Polstergarnitur_Montana_XXL_3-2-1_Stoff_Velours_anthrazit_Frontansicht_freigestellt_${'hochaufloesend_'.repeat(3)}`;
    const v2 = t.sicherName(`${stamm}V2.jpg`);
    const v3 = t.sicherName(`${stamm}V3.jpg`);
    assert.ok(`${stamm}V2.jpg`.length > 120);
    assert.notStrictEqual(v2, v3);
    for (const [n, ende] of [[v2, '_V2.jpg'], [v3, '_V3.jpg']]) {
      assert.strictEqual(n.length, 120, n);
      assert.ok(n.endsWith(ende), n);
      assert.ok(n.startsWith(stamm.slice(0, 60)), n);
      assert.strictEqual(n.split('…').length, 2, n);
    }
    assert.strictEqual(t.sicherName('x'.repeat(120)), 'x'.repeat(120)); // genau 120: ungekürzt
    assert.strictEqual(t.sicherName(`${'a'.repeat(100)}/kurz.png`), 'kurz.png');
  });
  await check('Dateiname aus der Adresse: UTF-8, sonst Latin-1', () => {
    assert.strictEqual(t.nameAusAdresse('Gr%C3%B6%C3%9Fe%20(2).jpg'), 'Größe (2).jpg');
    assert.strictEqual(t.nameAusAdresse('Gr%F6%DFe.jpg'), 'Größe.jpg');
    assert.strictEqual(t.nameAusAdresse('100%.jpg'), '100%.jpg');
    assert.strictEqual(t.nameAusAdresse('..%2F..%2Fx.jpg'), '../../x.jpg'); // Pfad fällt erst in sicherName weg
    assert.strictEqual(t.sicherName(t.nameAusAdresse('..%2F..%2Fx.jpg')), 'x.jpg');
    assert.strictEqual(t.nameAusAdresse(undefined), '');
  });
  await check('Doppelt: gleiche Datei nicht erneut gespeichert, weiterer Name gemerkt', async () => {
    const t1 = link('a', { anzahl: 5 }).token;
    const t2 = link('a').token;
    const daten = await jpg();
    const r1 = await bu.nimmBildAn(t1, 'eins.jpg', daten);
    const anzahlDateien = dateienInAblage().length;
    const r2 = await bu.nimmBildAn(t2, 'zwei.jpg', daten);
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.ergebnis.bild_id, r1.ergebnis.bild_id);
    assert.strictEqual(r2.ergebnis.doppelt, true);
    assert.strictEqual(r2.ergebnis.dateiname, 'zwei.jpg');
    assert.strictEqual(r2.ergebnis.hinweis, `schon hochgeladen als ${r1.ergebnis.bild_id} (eins.jpg) – nicht erneut gespeichert`);
    assert.strictEqual(dateienInAblage().length, anzahlDateien);
    assert.deepStrictEqual(bu.holeBildMeta(r1.ergebnis.bild_id, 'a').namen, ['eins.jpg', 'zwei.jpg']);
    assert.strictEqual(t.tickets.get(t2).angenommen, 0); // Doppel zählt nicht
    const r3 = await bu.nimmBildAn(t1, 'eins.jpg', daten);
    assert.strictEqual(r3.ergebnis.hinweis, `schon hochgeladen als ${r1.ergebnis.bild_id} – nicht erneut gespeichert`);
    // anderer Login: eigenes Bild
    const r4 = await bu.nimmBildAn(link('b').token, 'eins.jpg', daten);
    assert.notStrictEqual(r4.ergebnis.bild_id, r1.ergebnis.bild_id);
    assert.ok(!r4.ergebnis.doppelt);
  });
  await check('Doppelt: fehlt die Datei, wird neu abgelegt', async () => {
    const tok = link('a').token;
    const daten = await jpg();
    const r1 = await bu.nimmBildAn(tok, 'x.jpg', daten);
    fs.unlinkSync(path.join(ablage, `${r1.ergebnis.bild_id}.jpg`));
    const r2 = await bu.nimmBildAn(tok, 'x.jpg', daten);
    assert.ok(!r2.ergebnis.doppelt);
    assert.notStrictEqual(r2.ergebnis.bild_id, r1.ergebnis.bild_id);
    assert.throws(() => bu.holeBildMeta(r1.ergebnis.bild_id, 'a'), /unbekannt/);
  });
  await check('Doppelt: dieselbe Datei parallel nur einmal abgelegt', async () => {
    const tok = link('a').token;
    const daten = await jpg();
    const vorher = dateienInAblage().length;
    const r = await Promise.all([1, 2, 3, 4].map((i) => bu.nimmBildAn(tok, `p${i}.jpg`, daten)));
    assert.ok(r.every((x) => x.status === 200));
    assert.strictEqual(new Set(r.map((x) => x.ergebnis.bild_id)).size, 1);
    assert.strictEqual(dateienInAblage().length, vorher + 1);
    assert.strictEqual(t.tickets.get(tok).angenommen, 1);
    assert.strictEqual(bu.holeBildMeta(r[0].ergebnis.bild_id, 'a').namen.length, 4);
  });
  await check('name_doppelt: gleicher Name, anderer Inhalt – Hinweis im Ergebnis und an beiden Bildern', async () => {
    leeren();
    const tok = link('a', { anzahl: 50 }).token;
    const r1 = await bu.nimmBildAn(tok, 'front.jpg', await jpg());
    assert.ok(!('name_doppelt' in r1.ergebnis));
    assert.deepStrictEqual(r1.ergebnis.hinweise, []);
    const r2 = await bu.nimmBildAn(tok, 'FRONT.jpg', await jpg()); // anderer Inhalt; Groß-/Kleinschreibung zählt nicht
    assert.strictEqual(r2.status, 200, r2.fehler);
    assert.strictEqual(r2.ergebnis.name_doppelt, true);
    const bei1 = `Name auch bei ${r1.ergebnis.bild_id} (anderer Inhalt) – Zuordnung nur über bild_id`;
    const bei2 = `Name auch bei ${r2.ergebnis.bild_id} (anderer Inhalt) – Zuordnung nur über bild_id`;
    assert.deepStrictEqual(r2.ergebnis.hinweise, [bei1]);
    // Angaben für bildTools: Feld name_doppelt (Text) und Eintrag unter hinweise – beide Bilder sind betroffen
    const m2 = bu.holeBildMeta(r2.ergebnis.bild_id, 'a');
    assert.strictEqual(m2.name_doppelt, bei1);
    assert.deepStrictEqual(m2.hinweise, [bei1]);
    assert.strictEqual(bu.holeBildMeta(r1.ergebnis.bild_id, 'a').name_doppelt, bei2);
    assert.deepStrictEqual(bu.listeBilder('a').map((m) => m.name_doppelt), [bei2, bei1]);
    assert.strictEqual(bu.nameDoppeltHinweis(r2.ergebnis.bild_id.toLowerCase(), 'a'), bei1);
    assert.strictEqual(bu.nameDoppeltHinweis(r2.ergebnis.bild_id, 'b'), undefined); // fremder Login
    assert.strictEqual(bu.nameDoppeltHinweis('B000000000000', 'a'), undefined);
    // gleicher Name bei einem anderen Login: kein Konflikt
    const rb = await bu.nimmBildAn(link('b').token, 'front.jpg', await jpg());
    assert.ok(!('name_doppelt' in rb.ergebnis));
    // gleicher Inhalt unter gleichem Namen erneut: kein Konflikt
    const solo = await jpg();
    await bu.nimmBildAn(tok, 'solo.jpg', solo);
    const soloNochmal = await bu.nimmBildAn(tok, 'solo.jpg', solo);
    assert.strictEqual(soloNochmal.ergebnis.doppelt, true);
    assert.ok(!('name_doppelt' in soloNochmal.ergebnis));
    // schon vorhandener Inhalt kommt unter einem Namen, den andere Bilder führen -> Hinweis auch beim Doppel
    const r3 = await bu.nimmBildAn(tok, 'Front.JPG', solo);
    assert.strictEqual(r3.ergebnis.doppelt, true);
    assert.strictEqual(r3.ergebnis.name_doppelt, true);
    assert.deepStrictEqual(r3.ergebnis.hinweise, [`Name auch bei ${r1.ergebnis.bild_id}, ${r2.ergebnis.bild_id} (anderer Inhalt) – Zuordnung nur über bild_id`]);
    // Ist das andere Bild weg, verschwindet der Hinweis von selbst
    bu.loescheBilder('a', { ids: [r2.ergebnis.bild_id, r3.ergebnis.bild_id] });
    assert.strictEqual(bu.holeBildMeta(r1.ergebnis.bild_id, 'a').name_doppelt, undefined);
    assert.deepStrictEqual(bu.holeBildMeta(r1.ergebnis.bild_id, 'a').hinweise, []);
  });
  await check('name_doppelt: lange Namen, die gekürzt gleich werden', async () => {
    const tok = link('a').token;
    const n1 = `${'A'.repeat(60)}${'mitte1'.repeat(10)}${'E'.repeat(55)}.jpg`;
    const n2 = `${'A'.repeat(60)}${'mitte2'.repeat(10)}${'E'.repeat(55)}.jpg`;
    assert.strictEqual(t.sicherName(n1), t.sicherName(n2));
    const r1 = await bu.nimmBildAn(tok, n1, await jpg());
    const r2 = await bu.nimmBildAn(tok, n2, await jpg());
    assert.strictEqual(r1.ergebnis.dateiname, r2.ergebnis.dateiname);
    assert.strictEqual(r2.ergebnis.name_doppelt, true);
    assert.match(r2.ergebnis.hinweise[0], new RegExp(`^Name auch bei ${r1.ergebnis.bild_id} \\(anderer Inhalt\\)`));
  });
  await check('Link: mehr Dateien als erlaubt 429, auch parallel', async () => {
    const tok = link('a', { anzahl: 2 }).token;
    const bilder = await Promise.all([jpg(), jpg(), jpg(), jpg()]);
    const r = await Promise.all(bilder.map((b, i) => bu.nimmBildAn(tok, `${i}.jpg`, b)));
    assert.deepStrictEqual(r.map((x) => x.status).sort(), [200, 200, 429, 429]);
    assert.match(r.find((x) => x.status === 429).fehler, /schon 2 Bilder angenommen/);
    assert.strictEqual(t.tickets.get(tok).angenommen, 2);
  });
  await check('Link: Fehlversuche zählen nicht als Bild, aber gegen die Anfragegrenze', async () => {
    const tok = link('a', { anzahl: 1 }).token;
    for (let i = 0; i < 52; i++) assert.strictEqual((await bu.nimmBildAn(tok, 'x.jpg', Buffer.from('kein Bild'))).status, 415);
    const r = await bu.nimmBildAn(tok, 'x.jpg', await jpg());
    assert.strictEqual(r.status, 429);
    assert.match(r.fehler, /Zu viele Anfragen/);
  });

  // --- Kontingente ---
  await check('Kontingent: höchstens 1000 Bilder je Login', async () => {
    const tok = link('voll').token;
    const fremd = [];
    for (let i = 0; i < t.MAX_BILDER_JE_LOGIN; i++) {
      const id = `BF${String(i).padStart(11, '0')}`;
      fremd.push(id);
      t.bilder.set(id, { id, login: 'voll', groesse: 1, sha256: `x${i}`, datei: path.join(tmp, 'gibtsnicht'), namen: [], hinweise: [], arten: [], ablauf: Date.now() + 60000 });
    }
    try {
      const r = await bu.nimmBildAn(tok, 'a.jpg', await jpg());
      assert.strictEqual(r.status, 429);
      assert.match(r.fehler, /schon 1000 hochgeladene Bilder/);
      // ehrlicher Text: gemeinsamer Login, Abhilfe bilder_loeschen bzw. 24 Stunden, dringend Administrator
      assert.match(r.fehler, /für den Login voll \(alle Kollegen mit diesem Login zusammen\)/);
      assert.match(r.fehler, /mit bilder_loeschen entfernen oder bis zu 24 Stunden warten/);
      assert.match(r.fehler, /dringend: den Administrator des Connectors informieren/);
      assert.ok(!/vorhandenen verarbeiten/.test(r.fehler), r.fehler);
      // anderer Login nicht betroffen
      assert.strictEqual((await bu.nimmBildAn(link('b').token, 'a.jpg', await jpg())).status, 200);
      // bilder_loeschen schafft Platz
      const weg = bu.loescheBilder('voll', { ids: fremd.slice(0, 2) });
      assert.strictEqual(weg.geloescht.length, 2);
      assert.strictEqual((await bu.nimmBildAn(tok, 'a.jpg', await jpg())).status, 200);
    } finally {
      for (const id of fremd) t.bilder.delete(id);
    }
  });
  await check('Kontingent: 3 GB je Login, 4 GB gesamt, freier Platz', async () => {
    const id = 'BFFFFFFFFFFFF';
    const platzhalter = (login, groesse) => t.bilder.set(id, { id, login, groesse, sha256: 'y', datei: path.join(tmp, 'gibtsnicht'), namen: [], hinweise: [], arten: [], ablauf: Date.now() + 60000 });
    try {
      platzhalter('voll', t.MAX_BYTES_JE_LOGIN - 1000);
      let r = await bu.nimmBildAn(link('voll').token, 'a.jpg', await jpg());
      assert.strictEqual(r.status, 507);
      assert.match(r.fehler, /Speicher für den Login voll \(alle Kollegen mit diesem Login zusammen\) voll \(höchstens 3 GB/);
      assert.match(r.fehler, /mit bilder_loeschen entfernen oder bis zu 24 Stunden warten.*dringend: den Administrator des Connectors informieren/);
      platzhalter('anderer', t.MAX_BYTES_GESAMT - 1000);
      r = await bu.nimmBildAn(link('c').token, 'a.jpg', await jpg());
      assert.strictEqual(r.status, 507);
      assert.match(r.fehler, /für alle Logins/);
      assert.match(r.fehler, /bilder_loeschen/);
      t.bilder.delete(id);
      t.setzeFreierPlatz(() => t.MIN_FREI_BYTES + 10);
      r = await bu.nimmBildAn(link('c').token, 'a.jpg', await jpg());
      assert.strictEqual(r.status, 507);
      assert.match(r.fehler, /Speicherplatz auf dem Server knapp/);
      t.setzeFreierPlatz(() => { throw new Error('statfs geht nicht'); });
      assert.strictEqual((await bu.nimmBildAn(link('c').token, 'a.jpg', await jpg())).status, 200);
    } finally {
      t.bilder.delete(id);
      t.setzeFreierPlatz((dir) => { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); });
    }
    assert.strictEqual(t.reserviert.gesamt, 0);
    assert.strictEqual(t.reserviert.je.size, 0);
  });

  // --- Zugriff, Ablauf, Prüfsumme ---
  await check('listeBilder, holeBildMeta: nur eigene, ältestes zuerst', async () => {
    leeren();
    const tok = link('a', { notiz: 'MDB\nSofas' }).token;
    const r1 = await bu.nimmBildAn(tok, 'eins.jpg', await jpg());
    const r2 = await bu.nimmBildAn(tok, 'zwei.png', await png());
    await bu.nimmBildAn(link('b').token, 'fremd.jpg', await jpg());
    const liste = bu.listeBilder('a');
    assert.deepStrictEqual(liste.map((b) => b.id), [r1.ergebnis.bild_id, r2.ergebnis.bild_id]);
    const m = liste[1];
    for (const f of ['id', 'dateiname', 'groesse', 'breite', 'hoehe', 'format', 'sha256', 'orientierung', 'zeit', 'hinweise']) assert.ok(f in m, f);
    assert.strictEqual(m.notiz, 'MDB Sofas');
    assert.ok(!('login' in m) && !('datei' in m)); // keine Interna
    assert.strictEqual(bu.holeBildMeta(r1.ergebnis.bild_id.toLowerCase(), 'a').dateiname, 'eins.jpg');
    assert.throws(() => bu.holeBildMeta(r1.ergebnis.bild_id, 'b'), /anderen Login/);
    assert.throws(() => bu.holeBildMeta('B000000000000', 'a'), /unbekannt oder abgelaufen/);
    assert.throws(() => bu.holeBildMeta('../../etc/passwd', 'a'), /unbekannt oder abgelaufen/);
    m.hinweise.push('verändert'); // Kopie
    assert.deepStrictEqual(bu.holeBildMeta(r2.ergebnis.bild_id, 'a').hinweise, []);
  });
  await check('leseBildDaten: Originalbytes, Prüfsumme, fehlende Datei', async () => {
    const tok = link('a').token;
    const daten = await jpg();
    const { bild_id: id } = (await bu.nimmBildAn(tok, 'x.jpg', daten)).ergebnis;
    assert.ok((await bu.leseBildDaten(id, 'a')).equals(daten));
    await assert.rejects(bu.leseBildDaten(id, 'b'), /anderen Login/);
    const datei = path.join(ablage, `${id}.jpg`);
    const kaputt = Buffer.from(daten);
    kaputt[kaputt.length - 10] ^= 0xff;
    fs.writeFileSync(datei, kaputt);
    await assert.rejects(bu.leseBildDaten(id, 'a'), /beschädigt \(Prüfsumme weicht ab\)/);
    assert.ok(!fs.existsSync(datei)); // verworfen
    assert.throws(() => bu.holeBildMeta(id, 'a'), /unbekannt/);
    const { bild_id: id2 } = (await bu.nimmBildAn(tok, 'y.jpg', await jpg())).ergebnis;
    fs.unlinkSync(path.join(ablage, `${id2}.jpg`));
    await assert.rejects(bu.leseBildDaten(id2, 'a'), /fehlt auf dem Server/);
  });
  // --- WinMAX-Fassung ---
  const sha256 = (b) => require('crypto').createHash('sha256').update(b).digest('hex');
  const WINMAX_DATEI = /^B[0-9A-F]{12}\.winmax-[0-9a-f]{8}\.(jpg|png)$/;
  await check('WinMAX-Fassung: Bild innerhalb der Grenzen = Original, keine weitere Datei', async () => {
    leeren();
    const daten = await jpg(1200, 900);
    const { bild_id: id } = (await bu.nimmBildAn(link('a').token, 'klein.jpg', daten)).ergebnis;
    const w = await bu.winmaxFassung(id, 'a');
    assert.deepStrictEqual({ ...w, grund: w.grund }, {
      format: 'jpg', breite: 1200, hoehe: 900, groesse: daten.length, sha256: sha256(daten), veraendert: false, grund: [],
      original: { format: 'jpg', breite: 1200, hoehe: 900, groesse: daten.length },
    });
    assert.ok(!('daten' in w) && !('datei' in w) && !('schluessel' in w), 'ohne Bilddaten und Interna');
    assert.deepStrictEqual(dateienInAblage(), [`${id}.jpg`]);
    assert.ok((await bu.leseWinmaxDaten(id, 'a', { sha256: w.sha256, groesse: w.groesse })).equals(daten));
    assert.ok((await bu.winmaxFassung(id, 'a', { mitDaten: true })).daten.equals(daten));
    await assert.rejects(bu.winmaxFassung(id, 'b'), /anderen Login/);
  });
  let grossId;
  let grossW;
  await check('WinMAX-Fassung: großes Bild verkleinert, neben dem Original abgelegt, wiederverwendet, zählt zur Belegung', async () => {
    leeren();
    const daten = await jpg(2400, 1600);
    grossId = (await bu.nimmBildAn(link('a').token, 'gross.jpg', daten)).ergebnis.bild_id;
    const vorher = t.belegung('a').bytes;
    grossW = await bu.winmaxFassung(grossId, 'a', { mitDaten: true });
    assert.deepStrictEqual([grossW.format, grossW.breite, grossW.hoehe, grossW.veraendert], ['jpg', 2000, 1333, true]);
    assert.deepStrictEqual(grossW.grund, ['verkleinert 2400x1600 → 2000x1333']);
    assert.strictEqual(grossW.sha256, sha256(grossW.daten));
    const namen = dateienInAblage();
    assert.strictEqual(namen.length, 2, namen.join(', '));
    const abgeleitet = namen.find((n) => WINMAX_DATEI.test(n));
    assert.ok(abgeleitet && abgeleitet.startsWith(`${grossId}.winmax-${kb.winmaxSchluessel()}.`), abgeleitet);
    const datei = path.join(ablage, abgeleitet);
    assert.ok(fs.readFileSync(datei).equals(grossW.daten));
    assert.strictEqual(t.belegung('a').bytes, vorher + grossW.groesse);
    // zweiter Aufruf: dieselbe Datei, nicht neu geschrieben
    const zeit = fs.statSync(datei).mtimeMs;
    await warte(20);
    const zweit = await bu.winmaxFassung(grossId, 'a');
    assert.strictEqual(zweit.sha256, grossW.sha256);
    assert.strictEqual(fs.statSync(datei).mtimeMs, zeit);
    // andere Einstellungen ergeben einen anderen Schlüssel (nie eine veraltete Datei)
    assert.notStrictEqual(kb.winmaxSchluessel({ maxKante: 1600 }), kb.winmaxSchluessel());
    assert.strictEqual(kb.winmaxSchluessel({ maxKante: 2000, jpegQualitaet: 85 }), kb.winmaxSchluessel());
  });
  await check('WinMAX-Fassung: fehlt die Datei, wird sie mit gleicher Prüfsumme neu berechnet', async () => {
    const datei = path.join(ablage, dateienInAblage().find((n) => WINMAX_DATEI.test(n)));
    fs.unlinkSync(datei);
    const d = await bu.leseWinmaxDaten(grossId, 'a', { sha256: grossW.sha256, groesse: grossW.groesse });
    assert.strictEqual(sha256(d), grossW.sha256);
    assert.ok(fs.existsSync(datei), 'wieder abgelegt');
    // falsche Erwartung (z. B. andere Einstellungen bei der Vorschau): abgelehnt
    fs.unlinkSync(datei);
    await assert.rejects(bu.leseWinmaxDaten(grossId, 'a', { sha256: 'a'.repeat(64), groesse: grossW.groesse }), /weicht von der Vorschau ab \(Prüfsumme, neu berechnet\)/);
  });
  await check('WinMAX-Fassung: veränderte Datei -> Fehler, Datei verworfen, nächste Vorschau berechnet neu', async () => {
    await bu.winmaxFassung(grossId, 'a');
    const datei = path.join(ablage, dateienInAblage().find((n) => WINMAX_DATEI.test(n)));
    const kaputt = fs.readFileSync(datei);
    kaputt[kaputt.length - 20] ^= 0xff;
    fs.writeFileSync(datei, kaputt);
    await assert.rejects(bu.leseWinmaxDaten(grossId, 'a', { sha256: grossW.sha256, groesse: grossW.groesse }), /auf dem Server verändert \(Prüfsumme weicht ab\) – nicht hochgeladen/);
    assert.ok(!fs.existsSync(datei), 'verworfen');
    assert.strictEqual(t.bilder.get(grossId).winmax, null);
    assert.ok(t.bilder.has(grossId), 'Original bleibt');
    const neu = await bu.winmaxFassung(grossId, 'a');
    assert.strictEqual(neu.sha256, grossW.sha256);
    assert.ok(fs.existsSync(datei));
    // gleich große, veränderte Datei: eine Vorschau ohne Daten merkt es nicht, mit Daten schon (dann neu berechnet)
    fs.writeFileSync(datei, kaputt);
    assert.strictEqual((await bu.winmaxFassung(grossId, 'a', { mitDaten: true })).sha256, grossW.sha256);
    assert.strictEqual(sha256(fs.readFileSync(datei)), grossW.sha256);
  });
  await check('WinMAX-Fassung: verschwindet mit dem Original (löschen, Ablauf, verwaist)', async () => {
    const tok = link('a').token;
    const b2 = (await bu.nimmBildAn(tok, 'gross2.jpg', await jpg(2100, 900))).ergebnis.bild_id;
    await bu.winmaxFassung(b2, 'a');
    const b3 = (await bu.nimmBildAn(tok, 'gross3.jpg', await jpg(2200, 900))).ergebnis.bild_id;
    await bu.winmaxFassung(b3, 'a');
    const zuId = (id) => dateienInAblage().filter((n) => n.startsWith(id));
    assert.strictEqual(zuId(b2).length, 2);
    const bytesB2 = zuId(b2).reduce((n, x) => n + fs.statSync(path.join(ablage, x)).size, 0);
    const r = bu.loescheBilder('a', { ids: [b2] });
    assert.strictEqual(r.bytes, bytesB2, 'frei gewordene Bytes enthalten die Fassung');
    assert.deepStrictEqual(zuId(b2), []);
    t.bilder.get(b3).ablauf = Date.now() - 1;
    t.aufraeumen();
    assert.deepStrictEqual(zuId(b3), []);
    // verwaist: Fassungen unbekannter Bilder, Temp-Dateien und Fassungen mit anderem Schlüssel weg; die gültige bleibt
    const gueltig = dateienInAblage().find((n) => n.startsWith(`${grossId}.winmax-`));
    const fremderSchluessel = `${grossId}.winmax-00000000.jpg`;
    for (const n of ['BAAAAAAAAAAAA.winmax-1234abcd.jpg', `${grossId}.winmax-1234abcd.png.0a1b2c3d.tmp`, fremderSchluessel, 'Bxyz.winmax-1234abcd.jpg']) fs.writeFileSync(path.join(ablage, n), 'x');
    t.setzeAblage(ablage);
    t.aufraeumen();
    assert.deepStrictEqual(dateienInAblage(), [`${grossId}.jpg`, gueltig, 'Bxyz.winmax-1234abcd.jpg'].sort());
    fs.unlinkSync(path.join(ablage, 'Bxyz.winmax-1234abcd.jpg'));
    leeren();
    assert.deepStrictEqual(dateienInAblage(), []);
  });
  await check('WinMAX-Fassung: ohne sharp Fehler, nichts abgelegt', async () => {
    const { bild_id: id } = (await bu.nimmBildAn(link('a').token, 'ohne.jpg', await jpg(2300, 900))).ergebnis;
    kb._test.setzeSharp(null);
    try {
      await assert.rejects(bu.winmaxFassung(id, 'a'), (e) => e.message === kb.FEHLER_SHARP);
      assert.deepStrictEqual(dateienInAblage(), [`${id}.jpg`]);
    } finally {
      kb._test.setzeSharp(undefined);
    }
    leeren();
  });

  await check('Ablauf: Bilder nach 24 Stunden samt Datei weg, Links nach 60 Minuten', async () => {
    const tok = link('a').token;
    const { bild_id: id } = (await bu.nimmBildAn(tok, 'alt.jpg', await jpg())).ergebnis;
    const datei = path.join(ablage, `${id}.jpg`);
    assert.ok(fs.existsSync(datei));
    t.aufraeumen(Date.now() + bu.BILD_TTL_MS - 60000);
    assert.ok(fs.existsSync(datei) && t.bilder.has(id) && !t.tickets.has(tok));
    t.aufraeumen(Date.now() + bu.BILD_TTL_MS + 1000);
    assert.ok(!fs.existsSync(datei) && !t.bilder.has(id));
    assert.throws(() => bu.holeBildMeta(id, 'a'), /abgelaufen/);
  });
  await check('Ablauf: erneuter Upload derselben Datei verlängert', async () => {
    const tok = link('a').token;
    const daten = await jpg();
    const { bild_id: id } = (await bu.nimmBildAn(tok, 'a.jpg', daten)).ergebnis;
    t.bilder.get(id).ablauf = Date.now() + 1000;
    await bu.nimmBildAn(tok, 'a.jpg', daten);
    assert.ok(t.bilder.get(id).ablauf > Date.now() + bu.BILD_TTL_MS - 5000);
  });
  await check('Verwaiste Dateien beim ersten Zugriff gelöscht, fremde bleiben', async () => {
    leeren();
    const tok = link('a').token;
    const { bild_id: id } = (await bu.nimmBildAn(tok, 'bleibt.jpg', await jpg())).ergebnis;
    for (const n of ['BAAAAAAAAAAAA.jpg', 'B0123456789AB.png.1a2b3c4d.tmp', 'fremd.txt', 'Bxyz.jpg']) fs.writeFileSync(path.join(ablage, n), 'x');
    t.setzeAblage(ablage); // wie Neustart: Ablage wird erneut geprüft
    t.aufraeumen();
    assert.deepStrictEqual(dateienInAblage(), [`${id}.jpg`, 'Bxyz.jpg', 'fremd.txt'].sort());
    // neue Ablage wird angelegt
    const neu = path.join(tmp, 'neu', 'bilder');
    t.setzeAblage(neu);
    t.aufraeumen();
    assert.ok(fs.statSync(neu).isDirectory());
    t.setzeAblage(ablage);
    fs.unlinkSync(path.join(ablage, 'fremd.txt'));
    fs.unlinkSync(path.join(ablage, 'Bxyz.jpg'));
  });
  await check('Ohne sharp: 503, nichts abgelegt', async () => {
    kb._test.setzeSharp(null);
    try {
      const vorher = dateienInAblage().length;
      const r = await bu.nimmBildAn(link('a').token, 'a.jpg', await jpg());
      assert.strictEqual(r.status, 503);
      assert.match(r.fehler, /Bildbibliothek/);
      assert.strictEqual(dateienInAblage().length, vorher);
    } finally {
      kb._test.setzeSharp(undefined);
    }
  });

  // --- HTTP ---
  leeren();
  const app = express();
  app.use(express.json()); // wie createMcpExpressApp
  app.use(bu.bildUploadRouter());
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const port = server.address().port;
  let geschlossen = 0; // vom Server bemerkte Verbindungsabbrüche
  server.on('connection', (s) => s.on('close', () => { geschlossen++; }));
  try {
    await check('HTTP: Seite nur mit gültigem Link, mit CSP, ohne Geheimnisse', async () => {
      const { token } = link('a', { anzahl: 7 });
      const r = await anfrage(port, 'GET', `/upload/bild/${token}`);
      assert.strictEqual(r.status, 200);
      assert.match(r.headers['content-security-policy'], /default-src 'none'/);
      assert.strictEqual(r.headers['x-frame-options'], 'DENY');
      assert.strictEqual(r.headers['cache-control'], 'no-store');
      assert.match(r.text, /<input type="file" id="dateien" multiple/);
      assert.match(r.text, /bis zu 7 Bilder/);
      assert.ok(!r.text.includes(token));
      assert.strictEqual((await anfrage(port, 'GET', `/upload/bild/${token}/`)).status, 200); // Adresse mit Schrägstrich
      const u = await anfrage(port, 'GET', '/upload/bild/gibtsnicht');
      assert.strictEqual(u.status, 404);
      assert.match(u.text, /unbekannt oder abgelaufen/);
    });
    await check('HTTP: PUT wie curl -T (Name URL-kodiert angehängt)', async () => {
      const { token } = link('a');
      const daten = await jpg();
      const r = await anfrage(port, 'PUT', `/upload/bild/${token}/${encodeURIComponent('Sofa grau (2) Größe.jpg')}`, { body: daten });
      assert.strictEqual(r.status, 200, r.text);
      assert.match(r.json.bild_id, /^B[0-9A-F]{12}$/);
      assert.strictEqual(r.json.dateiname, 'Sofa grau (2) Größe.jpg');
      assert.ok((await bu.leseBildDaten(r.json.bild_id, 'a')).equals(daten));
      const p = await anfrage(port, 'PUT', `/upload/bild/${token}/..%2F..%2Fetc%2Fpasswd.jpg`, { body: await jpg() });
      assert.strictEqual(p.json.dateiname, 'passwd.jpg');
      const ohne = await anfrage(port, 'PUT', `/upload/bild/${token}`, { body: await jpg() });
      assert.strictEqual(ohne.json.dateiname, 'bild');
      // curl unter Windows: Umlaute in der ANSI-Codepage kodiert (kein gültiges UTF-8) -> trotzdem angenommen
      const ansi = await anfrage(port, 'PUT', `/upload/bild/${token}/Gr%F6%DFe%20S%FCd.jpg`, { body: await jpg() });
      assert.strictEqual(ansi.status, 200, ansi.text);
      assert.strictEqual(ansi.json.dateiname, 'Größe Süd.jpg');
      const kaputt = await anfrage(port, 'PUT', `/upload/bild/${token}/%E0%A4%A`, { body: await jpg() });
      assert.strictEqual(kaputt.status, 200, kaputt.text);
      assert.strictEqual(kaputt.json.dateiname, '___A');
      assert.strictEqual((await anfrage(port, 'PUT', `/upload/bild/${token}/a/b.jpg`, { body: await jpg() })).status, 404); // mehr Ebenen: keine Route
      const typ = await anfrage(port, 'PUT', `/upload/bild/${token}/x.webp`, { body: await sharp({ create: { width: 9, height: 9, channels: 3, background: 'red' } }).webp().toBuffer() });
      assert.strictEqual(typ.status, 415);
      assert.strictEqual(typ.json.dateiname, 'x.webp');
    });
    await check('HTTP: unbekannter Link 404 ohne Lesen, Verbindung wird geschlossen', async () => {
      const r = await anfrage(port, 'PUT', '/upload/bild/gibtsnicht/a.jpg', { body: Buffer.alloc(1000) });
      assert.strictEqual(r.status, 404);
      assert.strictEqual(r.headers.connection, 'close');
      assert.match(r.json.fehler, /unbekannt oder abgelaufen/);
    });
    await check('HTTP: zu groß 413 (Content-Length und ohne Längenangabe)', async () => {
      const { token } = link('a');
      const kopf = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: `/upload/bild/${token}/g.jpg`, headers: { 'Content-Length': bu.MAX_BILD_UPLOAD_BYTES + 1 } }, (res) => {
          const teile = [];
          res.on('data', (c) => teile.push(c));
          res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(teile).toString()) }); });
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      assert.strictEqual(kopf.status, 413);
      assert.match(kopf.json.fehler, /größer als 10 MB/);
      // ohne Content-Length (chunked): express.raw bricht bei 10 MB ab
      const gestueckelt = await new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: `/upload/bild/${token}/g.jpg`, headers: { 'Transfer-Encoding': 'chunked' } }, (res) => {
          const teile = [];
          res.on('data', (c) => teile.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(teile).toString() }));
        });
        req.on('error', (e) => resolve({ fehler: e.code }));
        const stueck = Buffer.alloc(1024 * 1024, 1);
        for (let i = 0; i < 11; i++) req.write(stueck);
        req.end();
      });
      if (gestueckelt.status !== undefined) {
        assert.strictEqual(gestueckelt.status, 413);
        assert.match(gestueckelt.text, /größer als 10 MB/);
      } else {
        assert.ok(['ECONNRESET', 'EPIPE'].includes(gestueckelt.fehler), gestueckelt.fehler); // Server hat abgebrochen
      }
      await bisWahr(() => t.parallelGesamt() === 0);
      assert.strictEqual(t.tickets.get(token).angenommen, 0);
    });
    await check('HTTP: als JSON gesendet -> 415, Originalbytes fehlen', async () => {
      const { token } = link('a');
      const r = await anfrage(port, 'PUT', `/upload/bild/${token}/a.jpg`, { body: Buffer.from('{"bild":"abc"}'), headers: { 'Content-Type': 'application/json' } });
      assert.strictEqual(r.status, 415);
      assert.match(r.json.fehler, /unverändert/);
    });
    await check('HTTP: höchstens 4 Uploads gleichzeitig je Link, danach wieder frei', async () => {
      const { token } = link('a');
      const tk = t.tickets.get(token);
      const haengend = [1, 2, 3, 4].map((i) => haengenderUpload(port, `/upload/bild/${token}/h${i}.jpg`));
      await bisWahr(() => tk.laufend === 4);
      const r = await anfrage(port, 'PUT', `/upload/bild/${token}/fuenf.jpg`, { body: await jpg() });
      assert.strictEqual(r.status, 429);
      assert.match(r.json.fehler, /Höchstens 4 Uploads gleichzeitig/);
      assert.strictEqual(r.headers.connection, 'close');
      for (const req of haengend) req.destroy();
      await bisWahr(() => tk.laufend === 0 && t.parallelGesamt() === 0);
      assert.strictEqual((await anfrage(port, 'PUT', `/upload/bild/${token}/fuenf.jpg`, { body: await jpg() })).status, 200);
    });
    await check('HTTP: laufende Uploads zählen gegen die Anzahl des Links', async () => {
      const { token } = link('a', { anzahl: 1 });
      const h = haengenderUpload(port, `/upload/bild/${token}/h.jpg`);
      await bisWahr(() => t.tickets.get(token).laufend === 1);
      const r = await anfrage(port, 'PUT', `/upload/bild/${token}/zwei.jpg`, { body: await jpg() });
      assert.strictEqual(r.status, 429);
      h.destroy();
      await bisWahr(() => t.parallelGesamt() === 0);
    });
    await check('HTTP: höchstens 8 Uploads gleichzeitig insgesamt (503 mit Retry-After)', async () => {
      t.tickets.clear();
      const a = link('a').token;
      const b = link('b').token;
      const c = link('c').token;
      const haengend = [...[1, 2, 3, 4].map((i) => haengenderUpload(port, `/upload/bild/${a}/${i}.jpg`)), ...[1, 2, 3, 4].map((i) => haengenderUpload(port, `/upload/bild/${b}/${i}.jpg`))];
      await bisWahr(() => t.parallelGesamt() === 8);
      const r = await anfrage(port, 'PUT', `/upload/bild/${c}/x.jpg`, { body: await jpg() });
      assert.strictEqual(r.status, 503);
      assert.strictEqual(r.headers['retry-after'], '5');
      for (const req of haengend) req.destroy();
      await bisWahr(() => t.parallelGesamt() === 0);
      assert.strictEqual((await anfrage(port, 'PUT', `/upload/bild/${c}/x.jpg`, { body: await jpg() })).status, 200);
    });
    await check('HTTP: abgebrochener Upload legt nichts ab', async () => {
      leeren();
      const { token } = link('a');
      const h = haengenderUpload(port, `/upload/bild/${token}/h.jpg`);
      await bisWahr(() => t.tickets.get(token).laufend === 1);
      h.destroy();
      await bisWahr(() => t.parallelGesamt() === 0);
      await warte(50);
      assert.deepStrictEqual(dateienInAblage(), []);
      assert.strictEqual(t.bilder.size, 0);
    });
    // Trennte der Client nach dem Senden, gab 'close' den Platz frei, obwohl nimmBildAn den Inhalt
    // noch hielt – durch Abbrechen ließen sich beliebig viele Inhalte gleichzeitig in die Annahme schieben.
    await check('HTTP: Verbindungsabbruch während der Annahme gibt den Platz erst nach der Annahme frei', async () => {
      leeren();
      const { token } = link('a');
      const tk = t.tickets.get(token);
      const echt = kb.bildInfo;
      let oeffnen;
      const tor = new Promise((r) => { oeffnen = r; });
      kb.bildInfo = async (...a) => { await tor; return echt(...a); }; // belegte sharp-Warteschlange nachbilden
      try {
        const daten = await Promise.all([jpg(), jpg(), jpg(), jpg()]);
        const vorher = geschlossen;
        const reqs = daten.map((d, i) => {
          const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: `/upload/bild/${token}/abbruch${i}.jpg`, headers: { 'Content-Length': d.length } });
          req.on('error', () => {});
          req.end(d);
          return req;
        });
        await bisWahr(() => tk.inArbeit === 4);
        for (const req of reqs) req.destroy();
        await bisWahr(() => geschlossen >= vorher + 4); // der Server hat die Abbrüche bemerkt
        await warte(20);
        assert.strictEqual(tk.laufend, 4);
        assert.strictEqual(t.parallelGesamt(), 4);
        const fuenf = await anfrage(port, 'PUT', `/upload/bild/${token}/fuenf.jpg`, { body: await jpg() });
        assert.strictEqual(fuenf.status, 429);
        assert.match(fuenf.json.fehler, /Höchstens 4 Uploads gleichzeitig/);
        oeffnen();
        await bisWahr(() => tk.inArbeit === 0 && tk.laufend === 0 && t.parallelGesamt() === 0);
        assert.strictEqual(tk.angenommen, 4); // angenommen, auch wenn niemand mehr auf die Antwort wartet
        assert.strictEqual(dateienInAblage().length, 4);
      } finally {
        kb.bildInfo = echt;
        oeffnen();
      }
      assert.strictEqual((await anfrage(port, 'PUT', `/upload/bild/${token}/fuenf.jpg`, { body: await jpg() })).status, 200);
    });
    await check('Befehle: echt mit bash/curl und PowerShell (Leerzeichen, Umlaute, \', [ ], { }, > 10 MB, Verbindungsfehler)', async () => {
      await befehleEcht(port);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }

  // --- Werkzeuge ---
  await check('Werkzeuge: bilder_upload_anfordern und bilder_liste', async () => {
    leeren();
    const werkzeuge = {};
    bu.registerBildUploadTools({ registerTool: (name, def, fn) => { werkzeuge[name] = { def, fn }; } }, { userId: 'a', publicUrl: 'https://mcp.test/' });
    assert.deepStrictEqual(Object.keys(werkzeuge).sort(), ['bilder_liste', 'bilder_loeschen', 'bilder_upload_anfordern']);
    const beschreibung = werkzeuge.bilder_upload_anfordern.def.description;
    for (const s of ['NIE abtippen', 'Originaldateien', 'EINEN Upload-Link für viele Dateien', 'bilder_liste', 'bilder_stapel_vorschau', 'vollständig nennen']) assert.ok(beschreibung.includes(s), s);

    const r = await werkzeuge.bilder_upload_anfordern.fn({ anzahl: 780, hinweis: 'MDB' });
    assert.ok(!r.isError, r.content[0].text);
    const j = JSON.parse(r.content[0].text);
    const token = /\/upload\/bild\/([A-Za-z0-9_-]{43})\/$/.exec(j.upload_url)[1];
    assert.strictEqual(j.upload_url, `https://mcp.test/upload/bild/${token}/`);
    assert.strictEqual(j.max_dateien, 780);
    // bash: Ordner als Variable in einfachen Anführungszeichen, curl -g, > 10 MB vorher melden, Datei vor jeder Zeile,
    // curl-Fehler mit Datei (echt geprüft in "Befehle: echt …")
    assert.ok(j.bash.startsWith(`DIR='/pfad'; (cd -- "$DIR" && shopt -s nullglob nocaseglob && for f in *.jpg *.jpeg *.png; do `), j.bash);
    assert.ok(j.bash.includes(`if [ "$(wc -c < "$f")" -gt 10485760 ]; then printf '%s\\tuebersprungen: groesser als 10 MB, nicht gesendet\\n' "$f"; continue; fi`));
    assert.ok(j.bash.includes(`r=$(curl -g -sS -T "$f" "${j.upload_url}" 2>&1) || r="nicht gesendet - `));
    assert.ok(j.bash.includes(`printf '%s\\t%s\\n' "$f" "$r"; done)`));
    assert.ok(j.bash_parallel.startsWith(`DIR='/pfad'; (cd -- "$DIR" && find . -maxdepth 1 -type f `));
    assert.ok(j.bash_parallel.includes('-size +10485760c -exec sh -c'));
    assert.ok(j.bash_parallel.includes(`-size -10485761c -print0 | xargs -0 -n 1 -P 4 sh -c 'f="\${1#./}"; r=$(curl -g -sS -T "$f" "${j.upload_url}" 2>&1)`));
    assert.ok(j.bash_parallel.endsWith(`printf "%s\\t%s\\n" "$f" "$r"' _)`));
    // PowerShell: [ ] im Namen kein Platzhalter, Fehlertext nie leer, > 10 MB vorher melden
    assert.ok(j.powershell.startsWith(`$Dir = 'C:\\Pfad'; Get-ChildItem -LiteralPath $Dir -File`));
    assert.ok(j.powershell.includes(`-Uri ('${j.upload_url}' + [uri]::EscapeDataString($f.Name))`));
    assert.ok(j.powershell.includes('-Method Put') && j.powershell.includes('-InFile ([Management.Automation.WildcardPattern]::Escape($f.FullName))'));
    assert.ok(j.powershell.includes("if (-not $m) { $m = 'nicht gesendet - ' + $_.Exception.Message }"));
    assert.ok(j.powershell.includes('if ($f.Length -gt 10485760) {'));
    assert.match(j.hinweis, /VOLLSTÄNDIG nennen/);
    assert.match(j.hinweis, /DIR='\/pfad' \(Pfad in einfachen Anführungszeichen/);
    assert.ok(j.browser.includes(j.upload_url));
    assert.strictEqual(t.tickets.get(token).notiz, 'MDB');

    // ohne sharp: kein Link
    kb._test.setzeSharp(null);
    try {
      const f = await werkzeuge.bilder_upload_anfordern.fn({});
      assert.strictEqual(f.isError, true);
      assert.match(f.content[0].text, /Bildbibliothek/);
    } finally {
      kb._test.setzeSharp(undefined);
    }
    // Grenze offene Links
    for (let i = 0; i < 4; i++) await werkzeuge.bilder_upload_anfordern.fn({});
    assert.match((await werkzeuge.bilder_upload_anfordern.fn({})).content[0].text, /Zu viele offene/);

    // Liste mit Seiten und Filter
    for (let i = 0; i < 5; i++) await bu.nimmBildAn(token, `b${i}.jpg`, await jpg(i === 2 ? 500 : 1000, 700));
    await bu.nimmBildAn(bu.neuesBildTicket('b').token, 'fremd.jpg', await jpg());
    const liste = async (args) => JSON.parse((await werkzeuge.bilder_liste.fn(args)).content[0].text);
    const l = await liste({ anzahl: 2 });
    assert.strictEqual(l.gesamt.bilder, 5);
    assert.strictEqual(l.gesamt.kleiner_als_800px, 1);
    assert.strictEqual(l.gesamt.mit_hinweisen, 1);
    assert.strictEqual(l.gesamt.frei, 995);
    assert.deepStrictEqual(l.bilder.map((b) => b.dateiname), ['b0.jpg', 'b1.jpg']);
    assert.deepStrictEqual(l.weiter, { ab: 2 });
    assert.strictEqual(l.bilder[0].masse, '1000 x 700');
    assert.strictEqual(l.bilder[0].notiz, 'MDB');
    const l2 = await liste({ ab: 4, anzahl: 2 });
    assert.deepStrictEqual(l2.bilder.map((b) => b.dateiname), ['b4.jpg']);
    assert.strictEqual(l2.weiter, undefined);
    const h = await liste({ nur_hinweise: true });
    assert.deepStrictEqual(h.bilder.map((b) => [b.dateiname, b.hinweise]), [['b2.jpg', ['kleiner als 800 px an der längeren Kante – für den Webshop zu klein']]]);
    const text = (await werkzeuge.bilder_liste.fn({})).content[0].text;
    assert.ok(!text.includes('fremd.jpg') && !/[A-Za-z0-9+/]{200}/.test(text)); // nur eigene, keine Bilddaten
    assert.ok(text.length < 20000);
    assert.strictEqual(l.gesamt.name_doppelt, 0);

    // gleicher Name, anderer Inhalt: in der Liste gezählt, als Hinweis und mit nur_hinweise sichtbar
    const nd = await bu.nimmBildAn(token, 'b1.jpg', await jpg());
    assert.strictEqual(nd.ergebnis.name_doppelt, true);
    const l3 = await liste({});
    assert.strictEqual(l3.gesamt.name_doppelt, 2);
    assert.strictEqual(l3.gesamt.mit_hinweisen, 3);
    const zuB1 = l3.bilder.filter((b) => b.dateiname === 'b1.jpg');
    assert.strictEqual(zuB1.length, 2);
    for (const b of zuB1) {
      const anderer = zuB1.find((x) => x !== b).bild_id;
      assert.strictEqual(b.name_doppelt, true);
      assert.deepStrictEqual(b.hinweise, [`Name auch bei ${anderer} (anderer Inhalt) – Zuordnung nur über bild_id`]);
    }
    assert.ok(!('name_doppelt' in l3.bilder.find((b) => b.dateiname === 'b0.jpg')));
    assert.deepStrictEqual((await liste({ nur_hinweise: true })).bilder.map((b) => b.dateiname).sort(), ['b1.jpg', 'b1.jpg', 'b2.jpg']);
    assert.match(werkzeuge.bilder_liste.def.description, /NIE über den Namen zuordnen, nur über bild_id/);
  });

  await check('Werkzeug bilder_loeschen: eigene Bilder samt Datei, fremde und unbekannte bleiben', async () => {
    leeren();
    const werkzeuge = {};
    bu.registerBildUploadTools({ registerTool: (name, def, fn) => { werkzeuge[name] = { def, fn }; } }, { userId: 'a', publicUrl: 'https://mcp.test' });
    const loeschen = async (args) => {
      const r = await werkzeuge.bilder_loeschen.fn(args);
      return r.isError ? { fehler: r.content[0].text } : JSON.parse(r.content[0].text);
    };
    const beschreibung = werkzeuge.bilder_loeschen.def.description;
    for (const s of ['alle Kollegen zusammen', 'NICHT automatisch nach dem Anhängen', 'ausdrücklich fragen', 'WinMAX und die dort schon angehängten Bilder bleiben unberührt']) assert.ok(beschreibung.includes(s), s);
    const tok = link('a').token;
    const daten = [await jpg(), await jpg(), await jpg()];
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await bu.nimmBildAn(tok, `l${i}.jpg`, daten[i])).ergebnis.bild_id);
    const fremd = (await bu.nimmBildAn(link('b').token, 'fremd.jpg', await jpg())).ergebnis.bild_id;
    assert.match((await loeschen({})).fehler, /bild_ids.*alle/);
    assert.match((await loeschen({ bild_ids: [ids[0]], alle: true })).fehler, /nicht beides/);
    assert.match((await loeschen({ alle: false })).fehler, /Nichts gelöscht/);
    assert.strictEqual(dateienInAblage().length, 4); // nichts passiert

    const r = await loeschen({ bild_ids: [ids[0].toLowerCase(), ids[0], 'B000000000000', 'quatsch', fremd] });
    assert.strictEqual(r.geloescht, 1);
    assert.deepStrictEqual(r.bilder, [{ bild_id: ids[0], dateiname: 'l0.jpg' }]);
    assert.deepStrictEqual(r.unbekannt.bild_ids, ['B000000000000', 'quatsch']);
    assert.deepStrictEqual(r.anderer_login.bild_ids, [fremd]);
    assert.ok(r.frei_geworden_mb >= 0);
    assert.deepStrictEqual(r.jetzt, { bilder: 2, mb: r.jetzt.mb, frei: 998 });
    assert.ok(!fs.existsSync(path.join(ablage, `${ids[0]}.jpg`)));
    assert.throws(() => bu.holeBildMeta(ids[0], 'a'), /unbekannt/);
    assert.ok(bu.holeBildMeta(fremd, 'b'));
    // gelöschtes Bild erneut hochgeladen: neue bild_id, wieder abgelegt
    const neu = await bu.nimmBildAn(tok, 'l0.jpg', daten[0]);
    assert.ok(!neu.ergebnis.doppelt);
    assert.notStrictEqual(neu.ergebnis.bild_id, ids[0]);

    const alle = await loeschen({ alle: true });
    assert.strictEqual(alle.geloescht, 3);
    assert.strictEqual(alle.jetzt.bilder, 0);
    assert.deepStrictEqual(bu.listeBilder('a'), []);
    assert.deepStrictEqual(dateienInAblage(), [`${fremd}.jpg`]); // nur das Bild des anderen Logins bleibt
    assert.strictEqual((await loeschen({ alle: true })).geloescht, 0);
    assert.ok(t.tickets.has(tok)); // Links bleiben
  });

  leeren();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${ok} Tests ok`);
})().catch((e) => {
  console.error('FEHLER', e.stack || e.message);
  process.exitCode = 1;
});
