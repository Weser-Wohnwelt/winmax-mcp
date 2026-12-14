// Kontrollbilder für die Bildpflege (Phase D): Bildangaben, verkleinerte Vorschau und Kontaktabzüge
// (mehrere Bilder mit Beschriftung auf einem Blatt), damit der Benutzer vor dem Schreiben sieht, welches Bild an
// welchen Artikel geht. Kontrollbilder sind Pflicht.
// Grundlage ist die native Bibliothek sharp (Abhängigkeit des Connectors). Sie wird erst bei der ersten
// Verwendung geladen; fehlt sie, lehnt jede Funktion mit FEHLER_SHARP ab – der übrige Connector läuft weiter.
// Speicher (Container 1 GB): Eingaben höchstens 60 Mio. Pixel, eine Bildoperation zur Zeit, libvips mit einem
// Thread je Bild und ohne Zwischenspeicher. Progressive JPEGs bzw. PNGs mit Interlace werden beim Dekodieren ganz im
// Speicher gehalten – sie werden vorher geschätzt und über MAX_DEKODIER_BYTES abgelehnt.
// Die Beschriftung der Kontaktabzüge braucht eine Schrift im System (Debian/Ubuntu: Paket fonts-dejavu-core). Ein einmaliger
// Selbsttest nach dem Laden von sharp prüft das; fehlt sie, lehnt kontaktabzug mit FEHLER_SCHRIFT ab (kein Code).
// Außerdem: fuerWinmax bereitet jedes neue Bild vor dem Schreiben für WinMAX auf (verkleinern,
// komprimieren, gerade drehen, sRGB), damit WinMAX nicht vollläuft. Bilder innerhalb der Grenzen bleiben bytegleich.
const crypto = require('crypto');

const FEHLER_SHARP = 'Bildbibliothek sharp nicht verfügbar – Kontrollbilder nicht möglich';
const FEHLER_SCHRIFT = 'Schrift für die Beschriftung fehlt – Kontrollbilder nicht möglich (Paket fonts-dejavu-core installieren)';
const MAX_EINGABE_PIXEL = 60e6;
const MAX_DEKODIER_BYTES = 120e6;
const SCHRIFT_MIN_VERHAELTNIS = 2;
const MAX_PARALLEL = 1;
const MAX_BLATT_BYTES = 900 * 1024;
const BLATT_QUALITAETEN = [80, 70, 60, 50, 40];
const SCHRIFT = 'DejaVu Sans, Liberation Sans, Arial, Helvetica, sans-serif';
const FARBE = { blatt: '#eeeeee', kachel: '#ffffff', rand: '#d0d0d0', grau: '#9e9e9e', text: '#222222', rot: '#d00000' };

// --- sharp laden ---

let sharpModul; // undefined = noch nicht versucht, null = nicht verfügbar

function ladeSharp() {
  if (sharpModul === undefined) {
    try {
      const s = require('sharp');
      s.concurrency(1);
      s.cache(false);
      sharpModul = s;
    } catch (e) {
      console.error('Kontrollbilder: sharp nicht ladbar:', e.message);
      sharpModul = null;
    }
    if (sharpModul) starteSchriftPruefung(sharpModul); // einmalig, gleich nach dem Laden
  }
  if (!sharpModul) throw new Error(FEHLER_SHARP);
  return sharpModul;
}

function verfuegbar() {
  try {
    ladeSharp();
    return true;
  } catch {
    return false;
  }
}

// --- Eine Bildoperation zur Zeit ---

let laufend = 0;
const warteschlange = [];

function begrenzt(fn) {
  return new Promise((resolve, reject) => {
    const frei = () => {
      laufend--;
      const naechster = warteschlange.shift();
      if (naechster) naechster();
    };
    const start = () => {
      laufend++;
      Promise.resolve()
        .then(fn)
        .then((wert) => {
          frei();
          resolve(wert);
        }, (e) => {
          frei();
          reject(e);
        });
    };
    if (laufend < MAX_PARALLEL) start();
    else warteschlange.push(start);
  });
}

// --- Selbsttest Schrift ---

// Fehlt die Schrift, zeichnet librsvg statt der Buchstaben gleich große Ersatzkästchen. Bloßes Zählen dunkler Pixel
// erkennt das nicht (Kästchen sind auch dunkel). Deshalb "MMMMMMMM" gegen "iiiiiiii" in derselben Schrift: mit Schrift
// rund 4,5- bis 5-mal so viele dunkle Pixel, mit Kästchen gleich viele (Verhältnis 1,0).
async function schriftVerhaeltnis(sharp) {
  const groesse = 20;
  const dunkel = async (text) => {
    const breite = groesse * text.length;
    const hoehe = groesse * 2;
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${breite}" height="${hoehe}"><text x="2" y="${Math.round(groesse * 1.4)}" font-family="${SCHRIFT}" font-size="${groesse}" fill="#000000">${text}</text></svg>`);
    const roh = await sharp({ create: { width: breite, height: hoehe, channels: 3, background: '#ffffff' } })
      .composite([{ input: svg, left: 0, top: 0 }])
      .greyscale()
      .raw()
      .toBuffer();
    let n = 0;
    for (const v of roh) if (v < 128) n++;
    return n;
  };
  const m = await dunkel('MMMMMMMM');
  const i = await dunkel('iiiiiiii');
  return m / Math.max(1, i);
}

let schriftPruefung; // undefined = noch nicht geprüft, sonst Promise<boolean>

// Ergebnis (ja/nein) gilt bis zum Neustart – nach dem Nachinstallieren der Schrift den Dienst neu starten.
// Scheitert der Test selbst (z. B. Speicher), wird beim nächsten Aufruf erneut geprüft.
function starteSchriftPruefung(sharp) {
  const p = begrenzt(() => schriftVerhaeltnis(sharp)).then((verhaeltnis) => {
    const ok = verhaeltnis >= SCHRIFT_MIN_VERHAELTNIS;
    if (!ok) console.error(`Kontrollbilder: ${FEHLER_SCHRIFT} (Selbsttest M/i ${verhaeltnis.toFixed(2)}, nötig ${SCHRIFT_MIN_VERHAELTNIS})`);
    return ok;
  }, (e) => {
    if (schriftPruefung === p) schriftPruefung = undefined;
    throw new Error(`Selbsttest der Schrift gescheitert (${kurzerFehler(e)}).`);
  });
  p.catch(() => {}); // wartet gerade niemand, keine "unhandled rejection"
  schriftPruefung = p;
  return p;
}

// true = Beschriftung lesbar, false = Schrift fehlt. Wirft FEHLER_SHARP ohne sharp. Für Diagnose und kontaktabzug.
async function schriftOk() {
  const sharp = ladeSharp();
  return schriftPruefung || starteSchriftPruefung(sharp);
}

// --- Eingaben prüfen ---

// Nur Bildformate, die libvips selbst liest. SVG, PDF und alles Unbekannte gehen nie an sharp.
function erkenneFormat(b) {
  if (!Buffer.isBuffer(b) || b.length < 3) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length < 12) return null;
  const kopf = b.subarray(0, 16).toString('latin1');
  if (kopf.startsWith('RIFF') && kopf.slice(8, 12) === 'WEBP') return 'webp';
  if (/^GIF8[79]a/.test(kopf)) return 'gif';
  if (kopf.startsWith('II*\0') || kopf.startsWith('MM\0*')) return 'tiff';
  if (kopf.slice(4, 8) === 'ftyp') return 'heif';
  return null;
}

function pruefeEingabe(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Keine Bilddaten.');
  if (!erkenneFormat(buffer)) throw new Error('Kein unterstütztes Bildformat (JPG, PNG, WebP, GIF, TIFF, HEIF).');
}

function kurzerFehler(e) {
  return String((e && e.message) || e).split('\n')[0].slice(0, 160);
}

function klemme(wert, min, max, standard) {
  const n = Number(wert);
  if (!Number.isFinite(n)) return standard;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const FORMAT_NAME = { jpeg: 'jpg', jpg: 'jpg', png: 'png' };

// Nach EXIF drehen (autoOrient gibt es erst ab sharp 0.34, rotate() ohne Winkel macht dasselbe)
function gedreht(pipeline) {
  return typeof pipeline.autoOrient === 'function' ? pipeline.autoOrient() : pipeline.rotate();
}

// --- Speicherbedarf progressiver Bilder ---

// Geschätzter Speicher in Bytes beim Dekodieren (rein, testbar); 0 = normales Bild, das libvips zeilenweise liest.
// Progressives JPEG: libjpeg hält alle DCT-Koeffizienten (2 Byte je Wert). Mit Farbunterabtastung meldet sharp "4:2:0"
// (auch für 4:2:2) – die beiden Farbkanäle zählen dann zusammen höchstens wie einer. Gemessen 6000 x 4000 px:
// 4:4:4 rund 6 Byte je Pixel, 4:2:0 rund 3 Byte je Pixel. PNG/GIF mit Interlace: das ganze Bild unkomprimiert
// (16-Bit-PNG 2 Byte je Wert).
function dekodierBedarf(m) {
  if (!m || !m.isProgressive) return 0;
  const pixel = Number(m.width) * Number(m.height);
  if (!(pixel > 0)) return 0;
  const kanaele = Number(m.channels) > 0 ? Number(m.channels) : 3;
  if (m.format === 'jpeg') {
    const unterabgetastet = kanaele >= 3 && String(m.chromaSubsampling || '').startsWith('4:2:0');
    return pixel * (unterabgetastet ? kanaele - 1 : kanaele) * 2;
  }
  return pixel * kanaele * (m.depth === 'ushort' ? 2 : 1);
}

function pruefeDekodierBedarf(m) {
  const bedarf = dekodierBedarf(m);
  if (bedarf <= MAX_DEKODIER_BYTES) return;
  const e = new Error(`Bild ist progressiv bzw. mit Interlace gespeichert und zu groß zum Prüfen (${m.width} x ${m.height} px, `
    + `ca. ${Math.ceil(bedarf / 1e6)} MB Speicher beim Dekodieren, höchstens ${MAX_DEKODIER_BYTES / 1e6} MB) – bitte als normales `
    + '(Baseline-)JPG bzw. PNG ohne Interlace herunterladen oder speichern.');
  e.kurz = 'progressiv, zu groß';
  throw e;
}

// Nur der Kopf (auch bei Riesenmaßen harmlos), danach die Schätzung – vor jedem Dekodieren
async function kopfPruefen(sharp, buffer) {
  let m;
  try {
    m = await sharp(buffer, { limitInputPixels: false }).metadata();
  } catch (e) {
    throw new Error(`Bild nicht lesbar (${kurzerFehler(e)}).`);
  }
  pruefeDekodierBedarf(m);
  return m;
}

// --- bildInfo ---

// Format, Abmessungen wie gespeichert (nicht gedreht) und EXIF-Orientierung. Das Bild wird dabei vollständig (verkleinert)
// dekodiert: Abgeschnittene oder beschädigte Dateien werden abgelehnt. maxKante/maxPixel und der Speicherbedarf
// progressiver Bilder werden vor dem Dekodieren geprüft.
async function bildInfo(buffer, { maxKante = Infinity, maxPixel = MAX_EINGABE_PIXEL } = {}) {
  const sharp = ladeSharp();
  pruefeEingabe(buffer);
  return begrenzt(async () => {
    let m;
    try {
      m = await sharp(buffer, { limitInputPixels: false }).metadata(); // nur der Kopf – auch bei Riesenmaßen harmlos
    } catch (e) {
      throw new Error(`Bild nicht lesbar (${kurzerFehler(e)}).`);
    }
    const breite = Number(m.width);
    const hoehe = Number(m.height);
    if (!(breite > 0 && hoehe > 0)) throw new Error('Bild nicht lesbar (keine Abmessungen).');
    const grenzePixel = Math.min(maxPixel, MAX_EINGABE_PIXEL);
    if (Math.max(breite, hoehe) > maxKante || breite * hoehe > grenzePixel) {
      const grenzen = [Number.isFinite(maxKante) ? `${maxKante} px Kante` : '', `${grenzePixel / 1e6} Mio. Pixel`].filter(Boolean).join(' bzw. ');
      throw new Error(`Bild ist zu groß in Pixeln (${breite} x ${hoehe} px, höchstens ${grenzen}) – bitte eine kleinere Fassung verwenden.`);
    }
    pruefeDekodierBedarf(m);
    try {
      await sharp(buffer, { limitInputPixels: MAX_EINGABE_PIXEL, failOn: 'error', sequentialRead: true })
        .resize(64, 64, { fit: 'inside' })
        .raw()
        .toBuffer();
    } catch (e) {
      throw new Error(`Bild nicht lesbar – Datei beschädigt oder unvollständig (${kurzerFehler(e)}).`);
    }
    const profil = m.space === 'cmyk' ? null : fremdesProfil(m);
    return {
      format: FORMAT_NAME[m.format] || String(m.format || 'unbekannt'),
      breite,
      hoehe,
      orientierung: orientierungVon(m),
      farbraum: m.space || undefined, // z. B. srgb, cmyk, b-w
      alpha: m.hasAlpha === true, // Alphakanal vorhanden (ob er wirklich Transparenz enthält, prüft erst fuerWinmax)
      ...(profil ? { farbprofil: profil } : {}), // Name eines Farbprofils, das nicht sRGB ist (z. B. Display P3)
    };
  });
}

function orientierungVon(m) {
  const o = Number(m && m.orientation);
  return Number.isInteger(o) && o >= 1 && o <= 8 ? o : 1;
}

// --- Farbprofil ---

// Primärfarben von sRGB im ICC-Profil (D50, wie in sRGB IEC61966-2.1 und dem sRGB-Profil von libvips)
const SRGB_PRIMAER = { rXYZ: [0.4361, 0.2225, 0.0139], gXYZ: [0.3851, 0.7169, 0.0971], bXYZ: [0.1431, 0.0606, 0.7141] };

// Beschreibung (Tag "desc") eines ICC-Profils: ICC v2 "desc" (ASCII) bzw. v4 "mluc" (UTF-16BE, erster Eintrag)
function profilName(icc, tag) {
  if (!tag || tag.off + 12 > icc.length) return '';
  const typ = icc.toString('latin1', tag.off, tag.off + 4);
  let s = '';
  if (typ === 'desc') {
    const n = icc.readUInt32BE(tag.off + 8);
    s = icc.toString('latin1', tag.off + 12, Math.min(icc.length, tag.off + 12 + Math.min(n, 200)));
  } else if (typ === 'mluc' && tag.off + 28 <= icc.length) {
    const len = icc.readUInt32BE(tag.off + 20);
    const off = icc.readUInt32BE(tag.off + 24);
    const roh = Buffer.from(icc.subarray(tag.off + off, Math.min(icc.length, tag.off + off + Math.min(len, 400))));
    if (roh.length % 2) return '';
    s = roh.swap16().toString('utf16le');
  }
  return s.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

// Name des eingebetteten Farbprofils, wenn es NICHT sRGB-tauglich ist (z. B. Adobe RGB, Display P3), sonst null.
// Maßgeblich sind die Primärfarben (rXYZ/gXYZ/bXYZ); ohne sie zählt der Name. Graustufen-Profile gelten als tauglich,
// CMYK erkennt der Aufrufer am Farbraum. Nicht auswertbare Profile gelten als tauglich (kein unnötiges Neukodieren).
function fremdesProfil(m) {
  const icc = m && m.icc;
  if (!m || !m.hasProfile || !Buffer.isBuffer(icc) || icc.length < 132) return null;
  try {
    if (icc.toString('latin1', 16, 20) !== 'RGB ') return null;
    const anzahl = icc.readUInt32BE(128);
    if (anzahl > 500 || 132 + anzahl * 12 > icc.length) return null;
    const tags = new Map();
    for (let i = 0; i < anzahl; i++) {
      const o = 132 + i * 12;
      tags.set(icc.toString('latin1', o, o + 4), { off: icc.readUInt32BE(o + 4), len: icc.readUInt32BE(o + 8) });
    }
    const name = profilName(icc, tags.get('desc'));
    const xyz = (sig) => {
      const t = tags.get(sig);
      if (!t || t.off + 20 > icc.length || icc.toString('latin1', t.off, t.off + 4) !== 'XYZ ') return null;
      return [0, 1, 2].map((k) => icc.readInt32BE(t.off + 8 + 4 * k) / 65536);
    };
    const primaer = Object.keys(SRGB_PRIMAER).map(xyz);
    if (primaer.every(Boolean)) {
      const passt = primaer.every((ist, i) => ist.every((v, k) => Math.abs(v - Object.values(SRGB_PRIMAER)[i][k]) <= 0.01));
      return passt ? null : name || 'unbekannt';
    }
    return !name || /srgb/i.test(name) ? null : name;
  } catch {
    return null;
  }
}

// Abweichung vom sRGB-Farbraum als Text ('CMYK', 'Farbprofil „Display P3“') oder null
function farbAbweichung(m) {
  if (m.space === 'cmyk') return 'CMYK';
  const p = fremdesProfil(m);
  return p ? `Farbprofil „${p}“` : null;
}

// --- Aufbereitung für WinMAX ---

// Einstellungen: längere Kante höchstens 2000 px (nie vergrößert), JPEG-Qualität 85, Dateien über 1 MB neu kodieren
const WINMAX = Object.freeze({ maxKante: 2000, jpegQualitaet: 85, maxBytes: 1024 * 1024 });
const WINMAX_VERSION = 1; // bei jeder Änderung am Verfahren erhöhen (Schlüssel der abgeleiteten Dateien)

function winmaxEinstellungen({ maxKante = WINMAX.maxKante, jpegQualitaet = WINMAX.jpegQualitaet, maxBytes = WINMAX.maxBytes } = {}) {
  return {
    maxKante: klemme(maxKante, 64, 10000, WINMAX.maxKante),
    jpegQualitaet: klemme(jpegQualitaet, 30, 100, WINMAX.jpegQualitaet),
    maxBytes: klemme(maxBytes, 1024, 100 * 1024 * 1024, WINMAX.maxBytes),
  };
}

// Kurzer Schlüssel für Verfahren und Einstellungen: abgeleitete Dateien anderer Einstellungen werden nie wiederverwendet
function winmaxSchluessel(opt) {
  const e = winmaxEinstellungen(opt);
  return crypto.createHash('sha256').update(JSON.stringify({ v: WINMAX_VERSION, ...e })).digest('hex').slice(0, 8);
}

const sha256Von = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Größe lesbar: ab 0,1 MB in MB mit einer Nachkommastelle, darunter in KB
function groesseText(bytes) {
  const n = Number(bytes) || 0;
  if (n < 0.1 * 1048576) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1048576).toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
}

// Eine Zeile je Bild für die Vorschauen: "Original 6,2 MB 6000×4000 JPG → WinMAX 0,6 MB 2000×1333 JPG (verkleinert …)"
// bzw. "unverändert (0,4 MB 1600×1200 JPG)"
function winmaxText(w) {
  const fmt = (f) => String(f || '').toUpperCase();
  if (!w.veraendert) {
    return `unverändert (${groesseText(w.groesse)} ${w.breite}×${w.hoehe} ${fmt(w.format)}${w.grund && w.grund.length ? `; ${w.grund.join(', ')}` : ''})`;
  }
  const o = w.original;
  return `Original ${groesseText(o.groesse)} ${o.breite}×${o.hoehe} ${fmt(o.format)} → WinMAX ${groesseText(w.groesse)} ${w.breite}×${w.hoehe} ${fmt(w.format)} (${w.grund.join(', ')})`;
}

// Bereitet ein JPG/PNG für WinMAX auf. Neu kodiert wird nur, wenn die längere Kante über maxKante liegt, die Datei
// größer als maxBytes ist, EXIF eine Drehung verlangt oder der Farbraum nicht sRGB-tauglich ist (CMYK, fremdes Profil);
// ein PNG ohne echte Transparenz wird JPEG. Sonst bleibt das Bild bytegleich (veraendert: false).
// - JPEG: Baseline, Farbunterabtastung 4:2:0, Qualität jpegQualitaet; Transparenz auf Weiß.
// - PNG mit echter Transparenz (ein Pixel nicht voll deckend, stats().isOpaque): bleibt PNG, verlustfrei mit höchster
//   Kompression, ohne Palette.
// - Metadaten werden entfernt (EXIF-Drehung wird vorher angewandt); nur nach einer Farbumwandlung bzw. bei 16-Bit-Bildern
//   mit Profil wird ein sRGB-Profil eingebettet.
// - Wäre das neu kodierte Bild nicht kleiner und war nichts zwingend zu ändern (nur Dateigröße bzw. PNG → JPEG), bleibt
//   das Original.
// Gleiche Eingabe ergibt gleiche Ausgabe (Prüfsumme). Grenzen wie bei bildInfo/vorschau: Pixel, Speicher beim Dekodieren,
// eine Bildoperation zur Zeit.
async function fuerWinmax(buffer, opt = {}) {
  const sharp = ladeSharp();
  pruefeEingabe(buffer);
  const e = winmaxEinstellungen(opt);
  return begrenzt(async () => {
    const m = await kopfPruefen(sharp, buffer);
    const format = FORMAT_NAME[m.format];
    if (format !== 'jpg' && format !== 'png') throw new Error(`Für WinMAX nur JPG oder PNG (Bild ist ${String(m.format || 'unbekannt').toUpperCase()}).`);
    const breite = Number(m.width);
    const hoehe = Number(m.height);
    if (!(breite > 0 && hoehe > 0)) throw new Error('Bild nicht lesbar (keine Abmessungen).');
    if (breite * hoehe > MAX_EINGABE_PIXEL) {
      throw new Error(`Bild ist zu groß in Pixeln (${breite} x ${hoehe} px, höchstens ${MAX_EINGABE_PIXEL / 1e6} Mio. Pixel).`);
    }
    const original = { format, breite, hoehe, groesse: buffer.length };
    const o = orientierungVon(m);
    const [b, h] = o >= 5 ? [hoehe, breite] : [breite, hoehe]; // so, wie das Bild angezeigt wird
    const eingabe = { limitInputPixels: MAX_EINGABE_PIXEL, failOn: 'error' };

    let transparent = false;
    if (format === 'png' && m.hasAlpha) {
      try {
        transparent = !(await sharp(buffer, eingabe).stats()).isOpaque;
      } catch (err) {
        throw new Error(`Bild nicht lesbar (${kurzerFehler(err)}).`);
      }
    }
    const ziel = format === 'png' && !transparent ? 'jpg' : format;
    const farbe = farbAbweichung(m);
    const verkleinern = Math.max(b, h) > e.maxKante;
    const zwingend = verkleinern || o !== 1 || !!farbe;
    const unveraendert = (grund = []) => ({
      daten: buffer, format, breite, hoehe, groesse: buffer.length, sha256: sha256Von(buffer), veraendert: false, grund, original,
    });
    if (!zwingend && ziel === format && buffer.length <= e.maxBytes) return unveraendert();

    // 16-Bit-Bilder mit Profil verarbeitet sharp in Display P3 – dann wie bei einer Farbumwandlung nach sRGB mit Profil
    const profilNoetig = !!farbe || (m.hasProfile && (m.depth === 'ushort' || /16/.test(String(m.space))));
    let p = gedreht(sharp(buffer, eingabe));
    if (verkleinern) p = p.resize(e.maxKante, e.maxKante, { fit: 'inside', withoutEnlargement: true });
    if (ziel === 'jpg') p = p.flatten({ background: '#ffffff' });
    p = p.toColourspace('srgb');
    if (profilNoetig) p = p.withIccProfile('srgb');
    p = ziel === 'jpg'
      ? p.jpeg({ quality: e.jpegQualitaet, progressive: false, chromaSubsampling: '4:2:0', optimiseCoding: true, mozjpeg: false })
      : p.png({ compressionLevel: 9, adaptiveFiltering: true, palette: false, progressive: false });
    let neu;
    try {
      neu = await p.toBuffer({ resolveWithObject: true });
    } catch (err) {
      throw new Error(`Bild für WinMAX nicht aufbereitet – Datei beschädigt oder unvollständig (${kurzerFehler(err)}).`);
    }
    if (!zwingend && neu.data.length >= buffer.length) {
      return unveraendert([`neu kodiert nicht kleiner (${groesseText(neu.data.length)}) – Original bleibt`]);
    }
    const grund = [];
    if (o !== 1) grund.push(`gerade gedreht (EXIF ${o})`);
    if (verkleinern) grund.push(`verkleinert ${b}x${h} → ${neu.info.width}x${neu.info.height}`);
    if (farbe) grund.push(`${farbe} → sRGB`);
    if (format === 'png' && ziel === 'jpg') grund.push('PNG ohne Transparenz → JPEG');
    if (!grund.length) {
      grund.push(ziel === 'png' ? `größer als ${groesseText(e.maxBytes)} → PNG verlustfrei neu komprimiert` : `größer als ${groesseText(e.maxBytes)} → neu komprimiert (JPEG ${e.jpegQualitaet})`);
    }
    return {
      daten: neu.data,
      format: ziel,
      breite: neu.info.width,
      hoehe: neu.info.height,
      groesse: neu.data.length,
      sha256: sha256Von(neu.data),
      veraendert: true,
      grund,
      original,
    };
  });
}

// --- vorschau ---

// Verkleinerte JPEG-Vorschau: nach EXIF gedreht, in kante x kante eingepasst (nie vergrößert), Transparenz auf Weiß.
// Zu große progressive Bilder (auch aus WinMAX) werden vor dem Dekodieren abgelehnt.
async function vorschau(buffer, { kante = 512 } = {}) {
  const sharp = ladeSharp();
  pruefeEingabe(buffer);
  const k = klemme(kante, 16, 2048, 512);
  return begrenzt(async () => {
    await kopfPruefen(sharp, buffer);
    try {
      return await gedreht(sharp(buffer, { limitInputPixels: MAX_EINGABE_PIXEL, failOn: 'none' }))
        .resize(k, k, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: FARBE.kachel })
        .toColourspace('srgb')
        .jpeg({ quality: 75 })
        .toBuffer();
    } catch (e) {
      throw new Error(`Bild nicht lesbar (${kurzerFehler(e)}).`);
    }
  });
}

// --- kontaktabzug ---

// Text für SVG: einzeilig, nur in XML erlaubte Zeichen, maskiert
function xmlText(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�')
    .replace(/[￾￿]/g, '�')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Kürzt nach Zeichen (nicht nach UTF-16-Einheiten), damit kein Zeichen halbiert wird
function kuerze(s, maxZeichen) {
  const zeichen = Array.from(String(s ?? '').replace(/\s+/g, ' ').trim());
  if (zeichen.length <= maxZeichen) return zeichen.join('');
  return `${zeichen.slice(0, Math.max(1, maxZeichen - 1)).join('')}…`;
}

// Raster eines Blatts (rein, testbar)
function blattMasse(anzahl, { spalten, kante }) {
  const schrift = Math.max(10, Math.round(kante / 17));
  const zeile = Math.round(schrift * 1.3);
  const innen = 8;
  const abstand = 10;
  const kachelB = kante + 2 * innen;
  const kachelH = innen + kante + 6 + 3 * zeile + innen;
  const sp = Math.max(1, Math.min(spalten, anzahl));
  const reihen = Math.max(1, Math.ceil(anzahl / sp));
  return {
    schrift, zeile, innen, abstand, kachelB, kachelH, spalten: sp, reihen,
    breite: abstand + sp * (kachelB + abstand),
    hoehe: abstand + reihen * (kachelH + abstand),
    maxZeichen: Math.max(4, Math.floor(kante / (schrift * 0.62))),
    pos: (i) => ({ x: abstand + (i % sp) * (kachelB + abstand), y: abstand + Math.floor(i / sp) * (kachelH + abstand) }),
  };
}

// Ein Bild als Kachel (Rohdaten RGB: { data, info }). Nicht lesbar: null bzw. { fehler: 'kurzer Grund' }, wenn das Bild
// wegen seines Speicherbedarfs gar nicht erst dekodiert wurde – wird nie geworfen.
async function kachelBild(sharp, buffer, kante) {
  try {
    pruefeEingabe(buffer);
    return await begrenzt(async () => {
      await kopfPruefen(sharp, buffer);
      return gedreht(sharp(buffer, { limitInputPixels: MAX_EINGABE_PIXEL, failOn: 'none' }))
        .resize(kante, kante, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: FARBE.kachel })
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
    });
  } catch (e) {
    return e && e.kurz ? { fehler: e.kurz } : null;
  }
}

async function blatt(sharp, kacheln, { spalten, kante }) {
  const m = blattMasse(kacheln.length, { spalten, kante });
  const bilder = [];
  for (const k of kacheln) bilder.push(await kachelBild(sharp, k && k.buffer, kante));

  const unten = [];
  const oben = [];
  const einfuegen = [];
  kacheln.forEach((k, i) => {
    const { x, y } = m.pos(i);
    const bx = x + m.innen;
    const by = y + m.innen;
    unten.push(`<rect x="${x}" y="${y}" width="${m.kachelB}" height="${m.kachelH}" fill="${FARBE.kachel}" stroke="${FARBE.rand}" stroke-width="1"/>`);
    const bild = bilder[i];
    if (bild && bild.data) {
      const left = bx + Math.floor((kante - bild.info.width) / 2);
      const top = by + Math.floor((kante - bild.info.height) / 2);
      einfuegen.push({ input: bild.data, raw: { width: bild.info.width, height: bild.info.height, channels: bild.info.channels }, left, top });
      // dünne Linie um das Bild: Freisteller auf Weiß bleiben als Fläche erkennbar
      oben.push(`<rect x="${left - 0.5}" y="${top - 0.5}" width="${bild.info.width + 1}" height="${bild.info.height + 1}" fill="none" stroke="${FARBE.rand}" stroke-width="1"/>`);
    } else {
      unten.push(`<rect x="${bx}" y="${by}" width="${kante}" height="${kante}" fill="${FARBE.grau}"/>`);
      const groesse = Math.min(m.schrift, Math.floor(kante / 10));
      oben.push(`<text x="${bx + kante / 2}" y="${by + kante / 2}" text-anchor="middle" font-family="${SCHRIFT}" font-size="${groesse}" font-weight="bold" fill="#ffffff">Bild nicht lesbar</text>`);
      if (bild && bild.fehler) {
        oben.push(`<text x="${bx + kante / 2}" y="${by + kante / 2 + Math.round(groesse * 1.4)}" text-anchor="middle" font-family="${SCHRIFT}" font-size="${groesse}" fill="#ffffff">(${xmlText(kuerze(bild.fehler, m.maxZeichen))})</text>`);
      }
    }
    const zeilen = Array.isArray(k && k.zeilen) ? k.zeilen.slice(0, 3) : [];
    zeilen.forEach((z, j) => {
      const text = xmlText(kuerze(z, m.maxZeichen));
      if (!text) return;
      const ty = by + kante + 6 + (j + 1) * m.zeile - Math.round((m.zeile - m.schrift) / 2);
      oben.push(`<text x="${bx}" y="${ty}" font-family="${SCHRIFT}" font-size="${m.schrift}"${j === 0 ? ' font-weight="bold"' : ''} fill="${FARBE.text}">${text}</text>`);
    });
    if (k && k.hervorheben === true) {
      oben.push(`<rect x="${x + 3}" y="${y + 3}" width="${m.kachelB - 6}" height="${m.kachelH - 6}" fill="none" stroke="${FARBE.rot}" stroke-width="6"/>`);
    }
  });
  const svg = (teile) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${m.breite}" height="${m.hoehe}">${teile.join('')}</svg>`);

  // Erst Rohbild des ganzen Blatts, dann JPEG – bei Bedarf mit geringerer Qualität bzw. verkleinert
  const roh = await begrenzt(() => sharp({ create: { width: m.breite, height: m.hoehe, channels: 3, background: FARBE.blatt } })
    .composite([{ input: svg(unten), left: 0, top: 0 }, ...einfuegen, { input: svg(oben), left: 0, top: 0 }])
    .raw()
    .toBuffer({ resolveWithObject: true }));
  const quelle = { raw: { width: roh.info.width, height: roh.info.height, channels: roh.info.channels } };
  let jpg = null;
  for (const q of BLATT_QUALITAETEN) {
    jpg = await begrenzt(() => sharp(roh.data, quelle).jpeg({ quality: q }).toBuffer());
    if (jpg.length <= MAX_BLATT_BYTES) return jpg;
  }
  let faktor = 1;
  for (let i = 0; i < 6 && jpg.length > MAX_BLATT_BYTES; i++) {
    faktor *= Math.max(0.5, Math.min(0.9, Math.sqrt(MAX_BLATT_BYTES / jpg.length) * 0.95));
    const b = Math.max(1, Math.round(roh.info.width * faktor));
    jpg = await begrenzt(() => sharp(roh.data, quelle).resize(b).jpeg({ quality: BLATT_QUALITAETEN[BLATT_QUALITAETEN.length - 1] }).toBuffer());
  }
  return jpg;
}

// kacheln = [{ buffer, zeilen: [bis zu 3 Texte], hervorheben? }] -> ein oder mehrere JPEG-Blätter. Ein nicht lesbares
// Bild wird als graue Kachel "Bild nicht lesbar" gezeichnet, statt den ganzen Abzug abzubrechen. Ohne Schrift (Selbsttest)
// wirft es FEHLER_SCHRIFT: ein Blatt ohne lesbare Beschriftung taugt nicht als Kontrollbild.
async function kontaktabzug(kacheln, { spalten = 5, kante = 220, maxJeBlatt = 25 } = {}) {
  const sharp = ladeSharp();
  if (!Array.isArray(kacheln)) throw new TypeError('kacheln muss eine Liste sein.');
  if (!(await schriftOk())) throw new Error(FEHLER_SCHRIFT);
  const opt = { spalten: klemme(spalten, 1, 8, 5), kante: klemme(kante, 64, 400, 220) };
  const jeBlatt = klemme(maxJeBlatt, 1, 40, 25);
  const blaetter = [];
  for (let i = 0; i < kacheln.length; i += jeBlatt) blaetter.push(await blatt(sharp, kacheln.slice(i, i + jeBlatt), opt));
  return blaetter;
}

module.exports = {
  bildInfo,
  vorschau,
  kontaktabzug,
  fuerWinmax,
  winmaxSchluessel,
  winmaxText,
  groesseText,
  verfuegbar,
  schriftOk,
  erkenneFormat,
  WINMAX,
  FEHLER_SHARP,
  FEHLER_SCHRIFT,
  MAX_EINGABE_PIXEL,
  MAX_DEKODIER_BYTES,
  MAX_BLATT_BYTES,
  _test: {
    xmlText,
    kuerze,
    blattMasse,
    begrenzt,
    dekodierBedarf,
    kachelBild,
    schriftVerhaeltnis,
    fremdesProfil,
    farbAbweichung,
    winmaxEinstellungen,
    // null = sharp fehlt (Test), undefined = beim nächsten Aufruf neu laden; der Schrift-Selbsttest läuft danach neu
    setzeSharp(modul) {
      sharpModul = modul;
      schriftPruefung = undefined;
    },
    laufend: () => laufend,
  },
};
