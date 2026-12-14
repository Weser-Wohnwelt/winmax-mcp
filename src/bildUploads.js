// Bild-Upload für die Bildpflege im Stapel (Phase D).
// Anlass: Eine Kollegin will ~780 Herstellerbilder (aus dem Portal "MDB", als Dateien auf ihrem Rechner) an
// WinMAX-Artikel hängen. claude.ai kann Chat-Dateien nicht an einen Connector übergeben, und Bilder dürfen nie von
// Claude abgetippt, umgewandelt oder neu kodiert werden. Deshalb: bilder_upload_anfordern gibt EINEN Link für viele
// Dateien aus (60 Minuten, an den Login gebunden); die Shell auf ihrem Rechner schickt die Originaldateien per curl bzw.
// PowerShell dorthin, ohne Shell lädt sie sie über dieselbe Adresse im Browser hoch.
// Die Bilder liegen auf der Platte (nie gesammelt im Speicher), 24 Stunden, mit Prüfsumme. Die Angaben dazu stehen nur
// im Speicher – nach einem Neustart werden die dann verwaisten Dateien beim Start bzw. ersten Zugriff gelöscht.
// Unbekannte Links werden abgewiesen, bevor der Inhalt gelesen wird (wie uploads.js). Eine IP-Bremse gibt es bewusst
// nicht: Hinter dem Reverse-Proxy haben alle Anfragen dieselbe Adresse.
// WinMAX-Fassung: Vor dem Schreiben bereitet der Connector jedes Bild für WinMAX auf
// (kontrollbilder.fuerWinmax: höchstens 2000 px, JPEG 85 …). Hochgeladen werden weiter die Originale. Die Fassung wird
// bei der ersten Vorschau berechnet und – falls sie vom Original abweicht – neben dem Original abgelegt
// (<bild_id>.winmax-<Schlüssel der Einstellungen>.<jpg|png>); sie verschwindet mit dem Original.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { z } = require('zod');
const kb = require('./kontrollbilder');
const { LOG_FILE, zeitText } = require('./vorgang');

const MAX_BILD_UPLOAD_BYTES = 10 * 1024 * 1024; // = client_max_body_size in nginx (10M)
const BILD_TTL_MS = 24 * 60 * 60 * 1000;
const TICKET_TTL_MS = 60 * 60 * 1000;
const MIN_KANTE_PX = 800; // darunter Warnung (warnen, nicht sperren)
const MAX_KANTE_PX = 10000;
const MAX_PIXEL = 50e6;
const WINMAX_MAX_BYTES = 5 * 1024 * 1024; // so viel nimmt die WinMAX-Schnittstelle an (bildTools MAX_BILD_BYTES)
const MAX_TICKETS_JE_LOGIN = 5;
const MAX_DATEIEN_JE_TICKET = 1000;
const STANDARD_DATEIEN_JE_TICKET = 400;
const MAX_PARALLEL_JE_TICKET = 4;
const MAX_PARALLEL_GESAMT = 8; // höchstens so viele Upload-Inhalte gleichzeitig im Speicher (je bis 10 MB)
const MAX_BILDER_JE_LOGIN = 1000;
const MAX_BYTES_JE_LOGIN = 3 * 1024 ** 3;
const MAX_BYTES_GESAMT = 4 * 1024 ** 3;
const MIN_FREI_BYTES = 512 * 1024 ** 2; // Reserve auf der Platte (Protokoll, Container)
const MAX_NAMEN_JE_BILD = 20;
const MAX_LISTE = 200;

const DATEI_RE = /^(B[0-9A-F]{12})\.(jpg|png)$/;
const TEMP_RE = /^(B[0-9A-F]{12})\.(jpg|png)\.[0-9a-f]+\.tmp$/;
const WINMAX_RE = /^(B[0-9A-F]{12})\.winmax-[0-9a-f]{8}\.(jpg|png)$/; // aufbereitete Fassung
const WINMAX_TEMP_RE = /^(B[0-9A-F]{12})\.winmax-[0-9a-f]{8}\.(jpg|png)\.[0-9a-f]+\.tmp$/;
const ID_RE = /^B[0-9A-F]{12}$/;
const PUT_RE = /^\/upload\/bild\/[^/]+(?:\/[^/]*)?\/?$/; // ohne Gruppen: Express dekodiert hier nichts
const PNG_SIGNATUR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const UNBEKANNT = 'Upload-Link unbekannt oder abgelaufen – bitte im Chat einen neuen anfordern (bilder_upload_anfordern).';

// Hinweise beim Upload: was die Aufbereitung für WinMAX voraussichtlich ändert (das Ergebnis steht in der Vorschau)
const HINWEIS = {
  klein: `kleiner als ${MIN_KANTE_PX} px an der längeren Kante – für den Webshop zu klein`,
  verkleinern: (b, h, bytes) => `wird für WinMAX verkleinert (${b}x${h}, ${kb.groesseText(bytes)})`,
  komprimieren: (bytes) => `wird für WinMAX neu komprimiert (${kb.groesseText(bytes)})`,
  gedreht: (o) => `wird für WinMAX gerade gedreht (EXIF ${o})`,
  cmyk: 'JPG im CMYK-Farbraum – wird für WinMAX in sRGB umgewandelt',
  farbprofil: (name) => `Farbprofil „${name}“ – wird für WinMAX in sRGB umgewandelt`,
  alsJpg: 'PNG ohne Transparenz – wird für WinMAX als JPG gespeichert',
  gross: `PNG mit Alphakanal und größer als ${WINMAX_MAX_BYTES / 1048576} MB – bleibt es mit Transparenz PNG (verlustfrei), nimmt WinMAX es evtl. nicht an (die Vorschau prüft das)`,
};

const tickets = new Map(); // token -> { login, ablauf, max, angenommen, inArbeit, laufend, anfragen, notiz }
// id -> { id, login, dateiname, namen, groesse, breite, hoehe, format, sha256, orientierung, farbraum, zeit, ablauf, hinweise, arten, notiz, datei,
//         winmax: Angaben der WinMAX-Fassung (nach der ersten Vorschau) }
const bilder = new Map();
const reserviert = { gesamt: 0, je: new Map() }; // Bytes/Anzahl der gerade geschriebenen Bilder je Login
let parallelGesamt = 0;

// --- Ablage auf der Platte ---

let ablageFest = null; // nur Tests (setzeAblage)
let ablageGeprueft = null; // Verzeichnis, in dem verwaiste Dateien schon gelöscht wurden
let ablageFehlerGemeldet = false;
let aufraeumTimer = null;
let freierPlatz = (dir) => {
  const s = fs.statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
};

function ablageVerzeichnis() {
  return ablageFest || process.env.BILDER_ABLAGE || path.join(path.dirname(LOG_FILE), 'bilder');
}

// Verzeichnis anlegen; beim ersten Zugriff (bzw. Start) verwaiste Dateien löschen – nur Dateien mit eigenem
// Namensmuster, nie fremde Dateien, falls BILDER_ABLAGE versehentlich auf einen anderen Ordner zeigt
function ablageBereit() {
  const dir = ablageVerzeichnis();
  if (ablageGeprueft === dir) return dir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const m = DATEI_RE.exec(name) || TEMP_RE.exec(name) || WINMAX_RE.exec(name) || WINMAX_TEMP_RE.exec(name);
    if (!m) continue;
    const b = bilder.get(m[1]);
    if (b && path.basename(b.datei) === name) continue;
    if (b && b.winmax && b.winmax.datei && path.basename(b.winmax.datei) === name) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch {
      /* schon weg */
    }
  }
  ablageGeprueft = dir;
  ablageFehlerGemeldet = false;
  if (!aufraeumTimer) {
    aufraeumTimer = setInterval(() => aufraeumen(), 60 * 60 * 1000);
    if (aufraeumTimer.unref) aufraeumTimer.unref();
  }
  return dir;
}

function loescheDatei(datei) {
  try {
    fs.unlinkSync(datei);
  } catch {
    /* schon weg */
  }
}

// Abgelegte WinMAX-Fassung eines Bildes verwerfen (Datei und Angaben)
function verwerfeWinmax(b) {
  if (b && b.winmax && b.winmax.datei) loescheDatei(b.winmax.datei);
  if (b) b.winmax = null;
}

// Bytes eines Bildes auf der Platte: Original und ggf. WinMAX-Fassung
const plattenBytes = (b) => b.groesse + (b.winmax && b.winmax.datei ? b.winmax.groesse : 0);

function entferneBild(id) {
  const b = bilder.get(id);
  if (!b) return;
  bilder.delete(id);
  loescheDatei(b.datei);
  verwerfeWinmax(b);
}

// Abgelaufene Links und Bilder (samt Datei) entfernen
function aufraeumen(jetzt = Date.now()) {
  for (const [k, t] of tickets) if (jetzt > t.ablauf) tickets.delete(k);
  for (const [id, b] of bilder) if (jetzt > b.ablauf) entferneBild(id);
  try {
    ablageBereit();
  } catch (e) {
    if (!ablageFehlerGemeldet) console.error('Bild-Upload: Ablage nicht nutzbar:', e.message);
    ablageFehlerGemeldet = true;
  }
}

async function schreibeAtomar(ziel, daten) {
  const tmp = `${ziel}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmp, daten, { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(tmp, ziel);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw e;
  }
}

// --- Hilfen ---

// Dateiname ist nur Angabe (nie ein Pfad): Basisname, sichere Zeichen, höchstens 120 Zeichen. Beim Kürzen bleiben
// Anfang UND Ende erhalten (60 + "…" + 59 samt Endung): Varianten unterscheiden sich oft erst am Ende (…_V2.jpg/…_V3.jpg).
function sicherName(s) {
  let n = String(s ?? '').normalize('NFC');
  n = n.split(/[\\/]/).pop();
  n = n.replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[^\w.\- äöüÄÖÜß()+,]/g, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  if (n.length > 120) n = `${n.slice(0, 60)}…${n.slice(-59)}`;
  return n || 'bild';
}

// --- Gleicher Name, anderer Inhalt ---
// Derselbe Dateiname kann bei verschiedenen Bildern desselben Logins vorkommen (erneuter Upload einer geänderten Datei,
// zwei Kollegen am gemeinsamen Login, gekürzte Namen). Dann darf nie über den Namen zugeordnet werden, nur über bild_id.
// Wird bei jedem Zugriff neu bestimmt (gelöschte oder abgelaufene Bilder fallen so von selbst heraus).
const nameSchluessel = (n) => String(n).toLowerCase();

function namensIndex(login) {
  const index = new Map(); // Name (klein) -> Bilder des Logins, die ihn führen
  for (const b of bilder.values()) {
    if (b.login !== login) continue;
    for (const n of b.namen) {
      const k = nameSchluessel(n);
      const liste = index.get(k);
      if (liste) liste.push(b);
      else index.set(k, [b]);
    }
  }
  return index;
}

// bild_ids anderer Bilder desselben Logins mit anderem Inhalt, die einen Namen von b ebenfalls führen
function andereMitGleichemNamen(b, index = namensIndex(b.login)) {
  const ids = new Set();
  for (const n of b.namen) {
    for (const x of index.get(nameSchluessel(n)) || []) if (x.id !== b.id && x.sha256 !== b.sha256) ids.add(x.id);
  }
  return [...ids];
}

const nameDoppeltText = (ids) => `Name auch bei ${ids.join(', ')} (anderer Inhalt) – Zuordnung nur über bild_id`;

// Für bildTools (bilder_stapel_vorschau: unter "auffaellig"): Hinweistext, wenn ein anderes Bild desselben Logins mit
// anderem Inhalt denselben Namen führt, sonst undefined. Unbekannte oder fremde bild_id -> undefined.
function nameDoppeltHinweis(id, login) {
  const b = bilder.get(String(id ?? '').trim().toUpperCase());
  if (!b || b.login !== login) return undefined;
  const andere = andereMitGleichemNamen(b);
  return andere.length ? nameDoppeltText(andere) : undefined;
}

// Hinweise eines Bildes einschließlich "Name auch bei …" (index: namensIndex des Logins, spart Arbeit bei Listen)
function hinweiseMitName(b, index) {
  const andere = andereMitGleichemNamen(b, index);
  const text = andere.length ? nameDoppeltText(andere) : undefined;
  return { hinweise: text && !b.hinweise.includes(text) ? [...b.hinweise, text] : b.hinweise.slice(), nameDoppelt: text };
}

// Dateiname aus der Adresse (curl -T hängt ihn URL-kodiert an). curl unter Windows kodiert Umlaute in der
// ANSI-Codepage (%F6 statt %C3%B6) – was kein gültiges UTF-8 ist, wird als Latin-1 gelesen statt abgewiesen.
function nameAusAdresse(s) {
  const roh = String(s ?? '');
  try {
    return decodeURIComponent(roh);
  } catch {
    return roh.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
}

function sicherNotiz(s) {
  return String(s ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
}

// Dateityp allein nach den ersten Bytes (Endung und Content-Type zählen nicht)
function erkenneTyp(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATUR)) return 'png';
  const kopf = b.subarray(0, 32).toString('latin1');
  if (kopf.startsWith('RIFF') && kopf.slice(8, 12) === 'WEBP') return 'WebP';
  if (/^GIF8[79]a/.test(kopf)) return 'GIF';
  if (kopf.startsWith('BM')) return 'BMP';
  if (kopf.startsWith('II*\0') || kopf.startsWith('MM\0*')) return 'TIFF';
  if (kopf.slice(4, 8) === 'ftyp') return /avif|avis/.test(kopf.slice(8, 12)) ? 'AVIF' : 'HEIC';
  if (kopf.startsWith('%PDF')) return 'PDF';
  if (kopf.startsWith('PK\u0003\u0004')) return 'ZIP';
  if (/^\s*</.test(kopf)) return /svg/i.test(b.subarray(0, 512).toString('latin1')) ? 'SVG' : 'HTML/XML';
  return null;
}

function neueId() {
  let id;
  do id = `B${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  while (bilder.has(id));
  return id;
}

// name_doppelt: Text "Name auch bei … (anderer Inhalt) – Zuordnung nur über bild_id" (steht auch unter hinweise) oder undefined
function oeffentlich(b, index) {
  const { hinweise, nameDoppelt: nd } = hinweiseMitName(b, index);
  return {
    id: b.id,
    dateiname: b.dateiname,
    namen: b.namen.slice(),
    groesse: b.groesse,
    breite: b.breite,
    hoehe: b.hoehe,
    format: b.format,
    sha256: b.sha256,
    orientierung: b.orientierung,
    zeit: b.zeit,
    ablauf: new Date(b.ablauf).toISOString(),
    hinweise,
    name_doppelt: nd,
    notiz: b.notiz,
  };
}

// Belegung je Login und gesamt, einschließlich der gerade geschriebenen Bilder
function belegung(login) {
  let anzahl = 0;
  let bytes = 0;
  let gesamt = reserviert.gesamt;
  for (const b of bilder.values()) {
    gesamt += plattenBytes(b);
    if (b.login === login) {
      anzahl++;
      bytes += plattenBytes(b);
    }
  }
  const r = reserviert.je.get(login);
  if (r) {
    anzahl += r.anzahl;
    bytes += r.bytes;
  }
  return { anzahl, bytes, gesamt };
}

function reserviere(login, bytes, vorzeichen = 1) {
  const r = reserviert.je.get(login) || { anzahl: 0, bytes: 0 };
  r.anzahl += vorzeichen;
  r.bytes += vorzeichen * bytes;
  reserviert.gesamt += vorzeichen * bytes;
  if (r.anzahl <= 0) reserviert.je.delete(login);
  else reserviert.je.set(login, r);
}

const gb = (n) => `${(n / 1024 ** 3).toLocaleString('de-DE', { maximumFractionDigits: 1 })} GB`;

// Kontingente gelten je Login – am gemeinsamen Login "artikelpflege" also für alle Kollegen zusammen. Verarbeitete
// (angehängte) Bilder bleiben bewusst liegen (dasselbe Bild kann für weitere Artikel gebraucht werden), Platz wird nur
// durch bilder_loeschen oder 24 Stunden nach dem letzten Hochladen frei.
const loginText = (login) => `für den Login ${login} (alle Kollegen mit diesem Login zusammen)`;
const PLATZ_ABHILFE = 'Nicht mehr benötigte Bilder im Chat mit bilder_loeschen entfernen oder bis zu 24 Stunden warten (ein Bild verfällt 24 Stunden nach seinem letzten Hochladen); dringend: den Administrator des Connectors informieren.';

// null = Platz da, sonst { status, fehler }
function pruefePlatz(login, groesse, dir) {
  const b = belegung(login);
  if (b.anzahl + 1 > MAX_BILDER_JE_LOGIN) {
    return { status: 429, fehler: `Kein Platz mehr ${loginText(login)}: Es liegen schon ${MAX_BILDER_JE_LOGIN} hochgeladene Bilder bereit (höchstens ${MAX_BILDER_JE_LOGIN}). ${PLATZ_ABHILFE}` };
  }
  if (b.bytes + groesse > MAX_BYTES_JE_LOGIN) {
    return { status: 507, fehler: `Speicher ${loginText(login)} voll (höchstens ${gb(MAX_BYTES_JE_LOGIN)} hochgeladene Bilder). ${PLATZ_ABHILFE}` };
  }
  if (b.gesamt + groesse > MAX_BYTES_GESAMT) {
    return { status: 507, fehler: `Speicher für hochgeladene Bilder auf dem Server voll (höchstens ${gb(MAX_BYTES_GESAMT)} für alle Logins zusammen). ${PLATZ_ABHILFE}` };
  }
  let frei = Infinity;
  try {
    frei = freierPlatz(dir);
  } catch {
    /* unbekannt – Kontingente reichen als Schutz */
  }
  if (frei < groesse + MIN_FREI_BYTES) {
    return { status: 507, fehler: 'Speicherplatz auf dem Server knapp – Bild nicht angenommen. Bitte den Administrator des Connectors informieren.' };
  }
  return null;
}

// Gleiches Bild (sha256) desselben Logins – nur, wenn die Datei noch vollständig da ist
async function findeDoppelt(login, sha256) {
  for (const b of bilder.values()) {
    if (b.login !== login || b.sha256 !== sha256) continue;
    try {
      const st = await fs.promises.stat(b.datei);
      if (st.isFile() && st.size === b.groesse && bilder.get(b.id) === b) return b;
    } catch {
      /* Datei fehlt */
    }
    entferneBild(b.id);
    return null;
  }
  return null;
}

function findeDoppeltSofort(login, sha256) {
  for (const b of bilder.values()) if (b.login === login && b.sha256 === sha256) return b;
  return null;
}

// Antwort je Datei; name_doppelt: true, wenn ein anderes Bild des Logins mit anderem Inhalt denselben Namen führt
// (Text dann unter hinweise)
function ergebnisVon(b, dateiname) {
  const { hinweise, nameDoppelt: nd } = hinweiseMitName(b);
  return {
    bild_id: b.id, dateiname, groesse: b.groesse, breite: b.breite, hoehe: b.hoehe, format: b.format, sha256: b.sha256, hinweise,
    ...(nd ? { name_doppelt: true } : {}),
  };
}

// Schon vorhandenes Bild: nicht noch einmal speichern; der neue Dateiname wird als weiterer Name gemerkt (gleiches Bild
// für mehrere Artikel, z. B. Farbvarianten), die 24 Stunden beginnen neu
function doppeltErgebnis(b, dateiname) {
  b.ablauf = Date.now() + BILD_TTL_MS;
  if (!b.namen.includes(dateiname) && b.namen.length < MAX_NAMEN_JE_BILD) b.namen.push(dateiname);
  return {
    status: 200,
    ergebnis: {
      ...ergebnisVon(b, dateiname),
      doppelt: true,
      hinweis: `schon hochgeladen als ${b.id}${b.dateiname !== dateiname ? ` (${b.dateiname})` : ''} – nicht erneut gespeichert`,
    },
  };
}

// --- Upload-Links ---

function neuesBildTicket(login, { anzahl = STANDARD_DATEIEN_JE_TICKET, notiz } = {}) {
  aufraeumen();
  if (!login) throw new Error('Login fehlt.');
  const max = Number(anzahl);
  if (!Number.isInteger(max) || max < 1 || max > MAX_DATEIEN_JE_TICKET) throw new Error(`"anzahl" muss eine ganze Zahl von 1 bis ${MAX_DATEIEN_JE_TICKET} sein.`);
  const offen = [...tickets.values()].filter((t) => t.login === login && t.angenommen < t.max);
  if (offen.length >= MAX_TICKETS_JE_LOGIN) {
    // Links anderer Chats bzw. Kollegen kennt man nicht – nur einen in DIESEM Chat ausgegebenen weiter benutzen
    const naechster = new Date(Math.min(...offen.map((t) => t.ablauf))).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
    throw new Error(`Zu viele offene Bild-Upload-Links ${loginText(login)}: höchstens ${MAX_TICKETS_JE_LOGIN}, ein Link bleibt 60 Minuten offen bzw. bis seine Anzahl erreicht ist. Wurde in diesem Chat schon ein Link ausgegeben, diesen weiter benutzen (er nimmt bis zu „anzahl“ Dateien). Sonst bis ${naechster} Uhr warten, dann läuft der nächste ab; dringend: den Administrator des Connectors informieren.`);
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const ablauf = Date.now() + TICKET_TTL_MS;
  tickets.set(token, { login, ablauf, max, angenommen: 0, inArbeit: 0, laufend: 0, anfragen: 0, notiz: sicherNotiz(notiz) });
  return { token, ablauf, max };
}

// Höchstzahl Anfragen je Link (auch fehlerhafte und doppelte) – begrenzt die Arbeit, die ein Link verursachen kann
const maxAnfragen = (t) => 2 * t.max + 50;

// --- Annahme ---

// Ein Bild übernehmen (auch für Tests ohne HTTP). Liefert { status, ergebnis } oder { status, fehler }.
async function nimmBildAn(token, dateiname, buffer) {
  aufraeumen();
  const t = tickets.get(String(token || ''));
  if (!t || Date.now() > t.ablauf) return { status: 404, fehler: UNBEKANNT };
  const name = sicherName(dateiname);
  if (t.anfragen >= maxAnfragen(t)) return { status: 429, fehler: 'Zu viele Anfragen über diesen Link – bitte im Chat einen neuen anfordern.' };
  if (t.angenommen + t.inArbeit >= t.max) {
    return { status: 429, fehler: `Über diesen Link wurden schon ${t.max} Bilder angenommen – für weitere bitte im Chat einen neuen Link anfordern.` };
  }
  t.anfragen++;
  t.inArbeit++;
  try {
    return await annehmen(t, name, buffer);
  } finally {
    t.inArbeit--;
  }
}

async function annehmen(t, name, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { status: 400, fehler: `${name}: leere Datei.` };
  if (buffer.length > MAX_BILD_UPLOAD_BYTES) return { status: 413, fehler: `${name}: Datei größer als ${MAX_BILD_UPLOAD_BYTES / 1048576} MB.` };
  const typ = erkenneTyp(buffer);
  if (typ !== 'jpg' && typ !== 'png') {
    return {
      status: 415,
      fehler: `${name}: ${typ ? `Dateityp ${typ} wird nicht angenommen` : 'keine JPG- oder PNG-Datei'} – WinMAX nutzt nur JPG und PNG. Bitte das Bild beim Hersteller bzw. im Portal als JPG oder PNG herunterladen (nicht von Claude umwandeln lassen).`,
    };
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const vorhanden = await findeDoppelt(t.login, sha256);
  if (vorhanden) return doppeltErgebnis(vorhanden, name);

  let info;
  try {
    info = await kb.bildInfo(buffer, { maxKante: MAX_KANTE_PX, maxPixel: MAX_PIXEL });
  } catch (e) {
    if (e.message === kb.FEHLER_SHARP) return { status: 503, fehler: 'Bildbibliothek auf dem Server nicht verfügbar – Bilder können gerade nicht geprüft und deshalb nicht angenommen werden. Bitte den Administrator des Connectors informieren.' };
    return { status: 422, fehler: `${name}: ${e.message}` };
  }
  if (info.format !== typ) return { status: 422, fehler: `${name}: Inhalt passt nicht zum Dateityp (${typ}/${info.format}).` };
  if (Math.max(info.breite, info.hoehe) > MAX_KANTE_PX || info.breite * info.hoehe > MAX_PIXEL) {
    return { status: 422, fehler: `${name}: Bild ist zu groß in Pixeln (${info.breite} x ${info.hoehe} px, höchstens ${MAX_KANTE_PX} px Kante bzw. ${MAX_PIXEL / 1e6} Mio. Pixel).` };
  }

  // Ab hier ohne Unterbrechung bis zur Reservierung: Doppel und Platz erneut prüfen (parallele Uploads)
  const parallel = findeDoppeltSofort(t.login, sha256);
  if (parallel) return doppeltErgebnis(parallel, name);
  let dir;
  try {
    dir = ablageBereit();
  } catch (e) {
    return { status: 500, fehler: `Ablage für Bilder auf dem Server nicht nutzbar (${e.code || e.message}) – bitte den Administrator des Connectors informieren.` };
  }
  const platz = pruefePlatz(t.login, buffer.length, dir);
  if (platz) return { status: platz.status, fehler: `${name}: ${platz.fehler}` };

  const id = neueId();
  const datei = path.join(dir, `${id}.${typ}`);
  reserviere(t.login, buffer.length);
  try {
    await schreibeAtomar(datei, buffer);
  } catch (e) {
    return { status: 500, fehler: `${name}: Bild konnte auf dem Server nicht gespeichert werden (${e.code || e.message}).` };
  } finally {
    reserviere(t.login, buffer.length, -1);
  }
  // Ist dieselbe Datei inzwischen über einen parallelen Upload angekommen, gilt jene
  const zwischendurch = findeDoppeltSofort(t.login, sha256);
  if (zwischendurch) {
    loescheDatei(datei);
    return doppeltErgebnis(zwischendurch, name);
  }

  const hinweise = [];
  const arten = [];
  const merke = (art, text) => {
    arten.push(art);
    hinweise.push(text);
  };
  // Vorhersage der Aufbereitung für WinMAX (kontrollbilder.fuerWinmax), berechnet wird sie erst in der Vorschau
  const kante = Math.max(info.breite, info.hoehe);
  if (kante < MIN_KANTE_PX) merke('klein', HINWEIS.klein);
  if (kante > kb.WINMAX.maxKante) merke('verkleinern', HINWEIS.verkleinern(info.breite, info.hoehe, buffer.length));
  else if (buffer.length > kb.WINMAX.maxBytes) merke('komprimieren', HINWEIS.komprimieren(buffer.length));
  if (info.orientierung !== 1) merke('gedreht', HINWEIS.gedreht(info.orientierung));
  if (info.farbraum === 'cmyk') merke('cmyk', HINWEIS.cmyk);
  else if (info.farbprofil) merke('farbprofil', HINWEIS.farbprofil(info.farbprofil));
  if (typ === 'png' && !info.alpha) merke('alsJpg', HINWEIS.alsJpg);
  if (typ === 'png' && info.alpha && buffer.length > WINMAX_MAX_BYTES) merke('gross', HINWEIS.gross);
  const jetzt = Date.now();
  const b = {
    id, login: t.login, dateiname: name, namen: [name], groesse: buffer.length, breite: info.breite, hoehe: info.hoehe, format: typ, sha256,
    orientierung: info.orientierung, farbraum: info.farbraum, zeit: new Date(jetzt).toISOString(), ablauf: jetzt + BILD_TTL_MS, hinweise, arten,
    notiz: t.notiz, datei,
  };
  bilder.set(id, b);
  t.angenommen++;
  return { status: 200, ergebnis: ergebnisVon(b, name) };
}

// --- Zugriff für andere Module (bildTools: bilder_stapel_vorschau) ---

// Eigene Bilder, ältestes zuerst
function listeBilder(login) {
  aufraeumen();
  const index = namensIndex(login);
  return [...bilder.values()].filter((b) => b.login === login).map((b) => oeffentlich(b, index));
}

// Eigene Bilder vorzeitig löschen (Datei und Angaben), um Platz zu schaffen – bilder_loeschen.
// ids: Liste von bild_ids, oder alle: true. Fremde und unbekannte bild_ids bleiben unberührt und werden gemeldet.
function loescheBilder(login, { ids, alle = false } = {}) {
  aufraeumen();
  const ziel = [];
  const unbekannt = [];
  const fremd = [];
  if (alle === true) {
    for (const b of bilder.values()) if (b.login === login) ziel.push(b);
  } else {
    const gesehen = new Set();
    for (const roh of ids || []) {
      const k = String(roh ?? '').trim().toUpperCase();
      if (gesehen.has(k)) continue;
      gesehen.add(k);
      const b = ID_RE.test(k) ? bilder.get(k) : undefined;
      if (!b) unbekannt.push(String(roh ?? '').slice(0, 40));
      else if (b.login !== login) fremd.push(k);
      else ziel.push(b);
    }
  }
  let bytes = 0;
  for (const b of ziel) {
    bytes += plattenBytes(b);
    entferneBild(b.id);
  }
  return { geloescht: ziel.map((b) => ({ bild_id: b.id, dateiname: b.dateiname })), bytes, unbekannt, fremd };
}

function holeBildMeta(id, login) {
  aufraeumen();
  const schluessel = String(id ?? '').trim().toUpperCase();
  const b = ID_RE.test(schluessel) ? bilder.get(schluessel) : undefined;
  if (!b) throw new Error(`Bild ${String(id ?? '').slice(0, 40)} unbekannt oder abgelaufen (hochgeladene Bilder bleiben 24 Stunden) – bitte erneut hochladen.`);
  if (b.login !== login) throw new Error(`Bild ${schluessel} gehört zu einem anderen Login.`);
  return oeffentlich(b);
}

// Bilddaten von der Platte, gegen die Prüfsumme geprüft. Fehlt die Datei oder weicht sie ab, wird das Bild verworfen
// (damit ein erneuter Upload es neu ablegt).
async function leseBildDaten(id, login) {
  const meta = holeBildMeta(id, login);
  const b = bilder.get(meta.id);
  let daten;
  try {
    daten = await fs.promises.readFile(b.datei);
  } catch (e) {
    if (e.code === 'ENOENT') {
      entferneBild(b.id);
      throw new Error(`Bilddatei ${b.id} (${b.dateiname}) fehlt auf dem Server – bitte erneut hochladen.`);
    }
    throw new Error(`Bilddatei ${b.id} (${b.dateiname}) nicht lesbar (${e.code || e.message}).`);
  }
  const sha = crypto.createHash('sha256').update(daten).digest('hex');
  if (daten.length !== b.groesse || sha !== b.sha256) {
    entferneBild(b.id);
    throw new Error(`Bilddatei ${b.id} (${b.dateiname}) ist auf dem Server beschädigt (Prüfsumme weicht ab) – bitte erneut hochladen.`);
  }
  return daten;
}

// --- WinMAX-Fassung ---

const sha256Von = (d) => crypto.createHash('sha256').update(d).digest('hex');

// Angaben der WinMAX-Fassung ohne Bilddaten und Interna (Kopie)
function winmaxAngaben(w) {
  return {
    format: w.format, breite: w.breite, hoehe: w.hoehe, groesse: w.groesse, sha256: w.sha256, veraendert: w.veraendert,
    grund: w.grund.slice(), original: { ...w.original },
  };
}

// Abgelegte WinMAX-Fassung lesen und prüfen (Größe, Prüfsumme). null = Datei fehlt; abweichend -> Fehler mit .abweichend
async function leseAbgelegt(w) {
  let daten;
  try {
    daten = await fs.promises.readFile(w.datei);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`für WinMAX aufbereitete Fassung nicht lesbar (${e.code || e.message})`);
  }
  if (daten.length !== w.groesse || sha256Von(daten) !== w.sha256) {
    const e = new Error('für WinMAX aufbereitete Fassung weicht ab (Prüfsumme)');
    e.abweichend = true;
    throw e;
  }
  return daten;
}

// WinMAX-Fassung eines hochgeladenen Bildes: { format, breite, hoehe, groesse, sha256, veraendert, grund, original }
// (mit mitDaten zusätzlich daten). Beim ersten Aufruf aus dem (geprüften) Original berechnet; eine vom Original
// abweichende Fassung wird neben dem Original abgelegt und bei weiteren Vorschauen wiederverwendet (Schlüssel der
// Einstellungen im Namen: andere Einstellungen nutzen sie nie). Fehlt die Datei oder weicht sie ab, wird neu berechnet.
// Fehler: Bild unbekannt/fremd/Original beschädigt (wie leseBildDaten), sharp fehlt (kb.FEHLER_SHARP), Bild nicht lesbar.
async function winmaxFassung(id, login, { mitDaten = false } = {}) {
  const meta = holeBildMeta(id, login);
  const b = bilder.get(meta.id);
  const schluessel = kb.winmaxSchluessel();
  const w = b.winmax;
  if (w && w.schluessel === schluessel) {
    if (!w.datei) {
      // Fassung = Original: Daten nur bei Bedarf (leseBildDaten prüft Datei und Prüfsumme)
      if (!mitDaten) return winmaxAngaben(w);
      return { ...winmaxAngaben(w), daten: await leseBildDaten(b.id, login) };
    }
    let daten = null;
    try {
      daten = mitDaten ? await leseAbgelegt(w) : ((await fs.promises.stat(w.datei).catch(() => null)) || {}).size === w.groesse;
    } catch {
      daten = null; // beschädigt: neu berechnen
    }
    if (daten) return mitDaten ? { ...winmaxAngaben(w), daten } : winmaxAngaben(w);
    verwerfeWinmax(b);
  }
  const original = await leseBildDaten(b.id, login);
  const r = await kb.fuerWinmax(original);
  if (bilder.get(b.id) !== b) throw new Error(`Bild ${b.id} (${b.dateiname}) wurde inzwischen gelöscht – bitte erneut hochladen.`);
  const neu = {
    schluessel, datei: null, format: r.format, breite: r.breite, hoehe: r.hoehe, groesse: r.groesse, sha256: r.sha256, veraendert: r.veraendert,
    grund: r.grund, original: r.original,
  };
  if (r.veraendert) {
    const datei = path.join(path.dirname(b.datei), `${b.id}.winmax-${schluessel}.${r.format}`);
    let frei = Infinity;
    try {
      frei = freierPlatz(path.dirname(datei));
    } catch {
      /* unbekannt */
    }
    if (frei < r.groesse + MIN_FREI_BYTES) throw new Error('Speicherplatz auf dem Server knapp – Bild nicht für WinMAX aufbereitet. Bitte den Administrator des Connectors informieren.');
    try {
      await schreibeAtomar(datei, r.daten);
    } catch (e) {
      throw new Error(`für WinMAX aufbereitete Fassung von Bild ${b.id} nicht gespeichert (${e.code || e.message})`);
    }
    if (bilder.get(b.id) !== b) {
      loescheDatei(datei);
      throw new Error(`Bild ${b.id} (${b.dateiname}) wurde inzwischen gelöscht – bitte erneut hochladen.`);
    }
    neu.datei = datei;
  }
  if (b.winmax && b.winmax.datei && b.winmax.datei !== neu.datei) loescheDatei(b.winmax.datei);
  b.winmax = neu;
  return mitDaten ? { ...winmaxAngaben(neu), daten: r.daten } : winmaxAngaben(neu);
}

// Bilddaten der WinMAX-Fassung für die Ausführung, gegen die Angaben der Vorschau geprüft ({ sha256, groesse }).
// Ist die Fassung das Original, wird das Original gelesen. Fehlt die abgelegte Fassung (z. B. gelöscht), wird sie aus
// dem Original neu berechnet und nur bei gleicher Prüfsumme verwendet. Weicht die abgelegte Fassung ab, wird sie
// verworfen und der Fehler gemeldet (Artikel wird nicht ausgeführt; eine neue Vorschau berechnet sie neu).
async function leseWinmaxDaten(id, login, { sha256, groesse } = {}) {
  const meta = holeBildMeta(id, login);
  const b = bilder.get(meta.id);
  const text = `Bild ${b.id} (${b.dateiname})`;
  const pruefe = (daten, wie) => {
    if (daten.length !== groesse || sha256Von(daten) !== sha256) {
      throw new Error(`Für WinMAX aufbereitete Fassung von ${text} weicht von der Vorschau ab (Prüfsumme${wie ? `, ${wie}` : ''}) – nicht hochgeladen. Bitte neue Vorschau erstellen.`);
    }
    return daten;
  };
  if (sha256 === b.sha256) return pruefe(await leseBildDaten(b.id, login)); // Fassung = Original
  const w = b.winmax;
  if (w && w.datei && w.schluessel === kb.winmaxSchluessel()) {
    let daten = null;
    try {
      daten = await leseAbgelegt(w);
    } catch (e) {
      if (e.abweichend) {
        verwerfeWinmax(b);
        throw new Error(`Für WinMAX aufbereitete Fassung von ${text} ist auf dem Server verändert (Prüfsumme weicht ab) – nicht hochgeladen. Bitte neue Vorschau erstellen.`);
      }
      throw new Error(`${text}: ${e.message}`);
    }
    if (daten) return pruefe(daten);
  }
  // Abgelegte Fassung fehlt: aus dem Original neu berechnen (gleiche Eingabe ergibt gleiche Ausgabe)
  const neu = await winmaxFassung(b.id, login, { mitDaten: true });
  return pruefe(neu.daten, 'neu berechnet');
}

// --- HTTP: Upload-Seite und Annahme ---

const SEITE = ({ rest, bis }) => `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>WinMax – Bilder hochladen</title>
<style>body{font-family:-apple-system,Segoe UI,sans-serif;max-width:640px;margin:48px auto;padding:0 16px;color:#222}
h1{font-size:1.2em}#stand{margin-top:16px;font-weight:600}#ergebnis{margin-top:8px;font-family:monospace;font-size:.85em;white-space:pre-wrap}
#ergebnis div{padding:2px 0;border-bottom:1px solid #eee}button{padding:8px 18px}.fehler{color:#b00000}</style></head>
<body><h1>WinMax – Bilder hochladen</h1>
<p>Originalbilder (JPG oder PNG, je höchstens 10 MB) auswählen – gern viele auf einmal, bitte nicht vorher verkleinern: Für WinMAX verkleinert und komprimiert der Server sie selbst. Über diesen Link gehen noch bis zu ${Number(rest)} Bilder, gültig bis ${bis} Uhr.</p>
<input type="file" id="dateien" multiple accept=".jpg,.jpeg,.png,image/jpeg,image/png"> <button id="los">Hochladen</button>
<div id="stand"></div><div id="ergebnis"></div>
<script>
var MAX = ${MAX_BILD_UPLOAD_BYTES};
var knopf = document.getElementById('los');
var warte = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
knopf.addEventListener('click', async function () {
  var dateien = Array.prototype.slice.call(document.getElementById('dateien').files);
  var aus = document.getElementById('ergebnis');
  var stand = document.getElementById('stand');
  aus.textContent = '';
  if (!dateien.length) { stand.textContent = 'Bitte zuerst Bilder wählen.'; return; }
  var basis = location.pathname.replace(/\\/+$/, '') + '/';
  var ok = 0, fehler = 0;
  var zeile = function (text, istFehler) { var d = document.createElement('div'); d.textContent = text; if (istFehler) d.className = 'fehler'; aus.appendChild(d); };
  knopf.disabled = true;
  for (var i = 0; i < dateien.length; i++) {
    var f = dateien[i];
    stand.textContent = 'Lade ' + (i + 1) + ' von ' + dateien.length + ' …';
    if (f.size > MAX) { fehler++; zeile(f.name + ': größer als 10 MB – übersprungen', true); continue; }
    var abbruch = false;
    for (var versuch = 0; versuch < 4; versuch++) {
      try {
        var r = await fetch(basis + encodeURIComponent(f.name), { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
        var j = {};
        try { j = await r.json(); } catch (e) { j = {}; }
        if (r.status === 503 && versuch < 3) { await warte(5000); continue; }
        if (r.ok) { ok++; zeile(j.bild_id + '  ' + f.name + (j.hinweis ? '  (' + j.hinweis + ')' : '') + (j.hinweise && j.hinweise.length ? '  – ' + j.hinweise.join('; ') : '')); }
        else { fehler++; zeile(f.name + ': Fehler ' + r.status + ' – ' + (j.fehler || ''), true); if (r.status === 404 || r.status === 429) abbruch = true; }
      } catch (e) { fehler++; zeile(f.name + ': ' + e.message, true); }
      break;
    }
    if (abbruch) { zeile('Abgebrochen – bitte im Chat einen neuen Link anfordern.', true); break; }
  }
  stand.textContent = 'Fertig: ' + ok + ' angenommen, ' + fehler + ' mit Fehler. Jetzt im Chat Bescheid geben – Claude sieht die Bilder mit bilder_liste.';
  knopf.disabled = false;
});
</script></body></html>`;

function bildUploadRouter() {
  const router = express.Router();
  try {
    ablageBereit(); // beim Start: verwaiste Dateien vom letzten Lauf löschen
  } catch (e) {
    console.error('Bild-Upload: Ablage nicht nutzbar:', e.message);
    ablageFehlerGemeldet = true;
  }
  const roh = express.raw({ type: () => true, limit: MAX_BILD_UPLOAD_BYTES });

  router.get('/upload/bild/:token', (req, res) => {
    aufraeumen();
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
      'X-Frame-Options': 'DENY',
    });
    const t = tickets.get(req.params.token);
    if (!t || Date.now() > t.ablauf) {
      res.status(404).type('text/plain; charset=utf-8').send(UNBEKANNT);
      return;
    }
    const bis = new Date(t.ablauf).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
    res.type('html').send(SEITE({ rest: Math.max(0, t.max - t.angenommen), bis }));
  });

  // PUT /upload/bild/<token>[/<Dateiname, URL-kodiert>]. Die Adresse wird selbst zerlegt (keine Express-Parameter):
  // Express würde einen nicht als UTF-8 kodierten Namen mit 400 abweisen.
  // Erst den Link prüfen, dann lesen: Unbekannte Links und überzählige Uploads kosten keinen Speicher
  router.put(PUT_RE, (req, res, next) => {
    aufraeumen();
    res.set('Cache-Control', 'no-store');
    const teile = req.path.split('/'); // ['', 'upload', 'bild', token, name?, '']
    const token = teile[3] || '';
    const dateiname = sicherName(nameAusAdresse(teile[4] || '') || 'bild');
    req.bildUpload = { token, dateiname };
    const abweisen = (status, fehler) => res.set('Connection', 'close').status(status).json({ fehler, dateiname });
    const t = tickets.get(token);
    if (!t || Date.now() > t.ablauf) return abweisen(404, UNBEKANNT);
    if (t.angenommen + t.laufend >= t.max) {
      return abweisen(429, `Über diesen Link wurden schon ${t.max} Bilder angenommen bzw. laufen gerade – für weitere bitte im Chat einen neuen Link anfordern.`);
    }
    if (t.anfragen + t.laufend >= maxAnfragen(t)) return abweisen(429, 'Zu viele Anfragen über diesen Link – bitte im Chat einen neuen anfordern.');
    if (t.laufend >= MAX_PARALLEL_JE_TICKET) return abweisen(429, `Höchstens ${MAX_PARALLEL_JE_TICKET} Uploads gleichzeitig über einen Link – bitte nacheinander senden.`);
    if (Number(req.get('content-length')) > MAX_BILD_UPLOAD_BYTES) return abweisen(413, `Datei größer als ${MAX_BILD_UPLOAD_BYTES / 1048576} MB.`);
    if (parallelGesamt >= MAX_PARALLEL_GESAMT) {
      res.set('Retry-After', '5');
      return abweisen(503, 'Server nimmt gerade viele Bilder gleichzeitig an – bitte in einigen Sekunden erneut senden.');
    }
    t.laufend++;
    parallelGesamt++;
    // Der Platz gilt, bis der Inhalt nicht mehr im Speicher liegt: beim Lesen bis zum Ende der Anfrage, während der
    // Annahme bis nimmBildAn fertig ist – auch wenn der Client vorher die Verbindung trennt (sonst ließen sich die
    // Grenzen 4 je Link / 8 gesamt durch Abbrechen umgehen)
    let frei = false;
    const freigeben = () => {
      if (frei) return;
      frei = true;
      t.laufend--;
      parallelGesamt--;
    };
    req.bildUpload.freigeben = freigeben;
    req.bildUpload.istFrei = () => frei;
    res.on('close', () => {
      if (!req.bildUpload.inAnnahme) freigeben();
    });
    return next();
  }, roh, async (req, res) => {
    const { token, dateiname } = req.bildUpload;
    // Verbindung schon beim Lesen getrennt: Platz ist frei, niemand wartet auf die Antwort – nicht mehr annehmen
    if (req.bildUpload.istFrei()) return;
    // Hat ein anderer Parser (z. B. JSON) den Inhalt schon gelesen, fehlen die Originalbytes
    if (req.body !== undefined && !Buffer.isBuffer(req.body) && !(req.body && typeof req.body === 'object' && !Object.keys(req.body).length)) {
      res.status(415).json({ fehler: 'Bitte die Bilddatei unverändert senden (curl -T bzw. Content-Type application/octet-stream).', dateiname });
      return;
    }
    req.bildUpload.inAnnahme = true;
    try {
      const r = await nimmBildAn(token, dateiname, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      if (res.destroyed || res.writableEnded) return;
      if (r.fehler) res.status(r.status).json({ fehler: r.fehler, dateiname });
      else res.json(r.ergebnis);
    } catch (e) {
      console.error('Bild-Upload: Fehler bei der Annahme:', e);
      if (!res.headersSent && !res.destroyed) res.status(500).json({ fehler: 'Interner Fehler bei der Annahme des Bildes.', dateiname });
    } finally {
      req.bildUpload.freigeben();
    }
  });

  // Zu große Dateien und kaputte Anfragen verständlich melden
  router.use('/upload/bild', (err, req, res, next) => {
    const dateiname = req.bildUpload ? req.bildUpload.dateiname : undefined;
    if (err && err.type === 'entity.too.large') {
      res.set('Connection', 'close').status(413).json({ fehler: `Datei größer als ${MAX_BILD_UPLOAD_BYTES / 1048576} MB.`, dateiname });
      return;
    }
    if (err && err.type === 'request.aborted') {
      if (!res.headersSent) res.status(400).end();
      return;
    }
    if (err && err.status === 400) {
      res.status(400).json({ fehler: 'Ungültige Anfrage.', dateiname });
      return;
    }
    next(err);
  });
  return router;
}

// --- Werkzeuge ---

function asText(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function asError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

// Fertige Befehle für die Shell auf dem Rechner mit den Bildern (echt geprüft mit Git-Bash + curl 8.18 und
// PowerShell 5.1 gegen einen lokalen Router; Ordner und Dateinamen mit Leerzeichen, Umlauten, ', [ ] und { }).
// - Jede Ausgabezeile beginnt mit der lokalen Datei (Name im Ordner DIR) und einem Tab – auch bei curl-Fehlern
//   (Verbindungsabbruch usw.; mehrzeilige curl-Meldungen werden zu einer Zeile).
// - Dateien über 10 MB werden vorher gemeldet statt gesendet: nginx (client_max_body_size 10M) würde sie mit einer
//   HTML-Seite ohne Dateinamen ablehnen.
// - curl -g: sonst deutet curl [ ] und { } im Dateinamen als Muster ("bad range" bzw. falsche Datei).
// - cd in den Ordner und relative Namen: Git-Bash wandelt einen absoluten Pfad mit [ ] nicht in einen Windows-Pfad um,
//   curl.exe findet die Datei dann nicht. Die Unterschale ( … ) lässt Verzeichnis und shopt der Shell unverändert.
function uploadBefehle(url) {
  const grenze = MAX_BILD_UPLOAD_BYTES;
  const muster = "\\( -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' \\)";
  const zuGross = 'uebersprungen: groesser als 10 MB, nicht gesendet';
  const fehlerZeile = 'nicht gesendet - $(printf "%s" "$r" | tr "\\n" " ")';
  return {
    bash: `DIR='/pfad'; (cd -- "$DIR" && shopt -s nullglob nocaseglob && for f in *.jpg *.jpeg *.png; do if [ "$(wc -c < "$f")" -gt ${grenze} ]; then printf '%s\\t${zuGross}\\n' "$f"; continue; fi; r=$(curl -g -sS -T "$f" "${url}" 2>&1) || r="${fehlerZeile}"; printf '%s\\t%s\\n' "$f" "$r"; done)`,
    bash_parallel: `DIR='/pfad'; (cd -- "$DIR" && find . -maxdepth 1 -type f ${muster} -size +${grenze}c -exec sh -c 'for f; do printf "%s\\t${zuGross}\\n" "\${f#./}"; done' _ {} + && find . -maxdepth 1 -type f ${muster} -size -${grenze + 1}c -print0 | xargs -0 -n 1 -P ${MAX_PARALLEL_JE_TICKET} sh -c 'f="\${1#./}"; r=$(curl -g -sS -T "$f" "${url}" 2>&1) || r="${fehlerZeile}"; printf "%s\\t%s\\n" "$f" "$r"' _)`,
    powershell: `$Dir = 'C:\\Pfad'; Get-ChildItem -LiteralPath $Dir -File | Where-Object { $_.Extension -match '^\\.(jpe?g|png)$' } | ForEach-Object { $f = $_; if ($f.Length -gt ${grenze}) { "$($f.Name): ${zuGross}"; return }; try { "$($f.Name): " + (Invoke-WebRequest -UseBasicParsing -Method Put -ContentType 'application/octet-stream' -InFile ([Management.Automation.WildcardPattern]::Escape($f.FullName)) -Uri ('${url}' + [uri]::EscapeDataString($f.Name))).Content } catch { $m = $_.ErrorDetails.Message; if (-not $m) { $m = 'nicht gesendet - ' + $_.Exception.Message }; "$($f.Name): $m" } }`,
  };
}

function registerBildUploadTools(server, { userId, publicUrl }) {
  const basis = String(publicUrl || process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '');

  server.registerTool(
    'bilder_upload_anfordern',
    {
      title: 'Bilder hochladen (ein Link für viele Dateien)',
      description:
        `Erster Schritt, um viele Bilder an WinMAX-Artikel zu hängen, die als Dateien beim Benutzer liegen (z. B. Herstellerbilder aus einem Portal). Liefert EINEN Upload-Link für viele Dateien (60 Minuten gültig, bis zu "anzahl" Bilder, höchstens ${MAX_DATEIEN_JE_TICKET}) und fertige Befehle für bash und PowerShell. Bilder NIE abtippen, umwandeln, verkleinern oder neu kodieren und nie in Werkzeugaufrufe kopieren – immer die Originaldateien unverändert senden (nur JPG/PNG, je höchstens ${MAX_BILD_UPLOAD_BYTES / 1048576} MB). Der Connector bereitet jedes Bild selbst für WinMAX auf, bevor er es schreibt (längere Kante höchstens ${kb.WINMAX.maxKante} px, JPEG-Qualität ${kb.WINMAX.jpegQualitaet}; PNG mit Transparenz bleibt PNG, PNG ohne Transparenz wird JPG; Bilder innerhalb der Grenzen bleiben unverändert) – deshalb nie selbst bzw. lokal umwandeln oder verkleinern. Den passenden Befehl in der Shell auf dem Rechner mit den Bildern ausführen und nur den Ordnerpfad einsetzen; jede Datei liefert eine Zeile (lokale Datei, dann bild_id oder Fehler) – abgelehnte Dateien dem Benutzer vollständig nennen. Ohne Shell dem Benutzer die Browser-Adresse geben: Dort wählt er alle Bilder auf einmal aus. Danach mit bilder_liste prüfen (Anzahl, Hinweise wie "kleiner als ${MIN_KANTE_PX} px") und mit bilder_stapel_vorschau die Zuordnung zu den Artikeln vorbereiten. Bilder bleiben 24 Stunden auf dem Server (Platz je Login begrenzt, am gemeinsamen Login für alle Kollegen zusammen – nicht mehr benötigte mit bilder_loeschen entfernen); dieselbe Datei wird nicht doppelt gespeichert.`,
      inputSchema: {
        anzahl: z.number().int().min(1).max(MAX_DATEIEN_JE_TICKET).optional()
          .describe(`Wie viele Dateien über diesen Link kommen (Standard ${STANDARD_DATEIEN_JE_TICKET}, höchstens ${MAX_DATEIEN_JE_TICKET}) – am besten die Zahl der Dateien`),
        hinweis: z.string().max(200).optional().describe('Kurze Notiz zu den Bildern, z. B. "MDB Sofas" (erscheint in bilder_liste)'),
      },
    },
    async ({ anzahl, hinweis }) => {
      if (!kb.verfuegbar()) return asError('Die Bildbibliothek ist auf dem Server nicht verfügbar – Bilder können derzeit nicht hochgeladen werden. Bitte dem Benutzer sagen, er möge den Administrator des Connectors informieren.');
      let t;
      try {
        t = neuesBildTicket(userId, { anzahl: anzahl === undefined ? STANDARD_DATEIEN_JE_TICKET : anzahl, notiz: hinweis });
      } catch (e) {
        return asError(e.message);
      }
      const url = `${basis}/upload/bild/${t.token}/`;
      const schonDa = belegung(userId);
      return asText({
        upload_url: url,
        gueltig_bis: new Date(t.ablauf).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }),
        max_dateien: t.max,
        ...uploadBefehle(url),
        browser: `Ohne Shell: Der Benutzer öffnet ${url} im Browser, wählt alle Bilder auf einmal aus und klickt „Hochladen“.`,
        schon_hochgeladen: schonDa.anzahl
          ? `${schonDa.anzahl} Bilder liegen schon bereit ${loginText(userId)}, höchstens ${MAX_BILDER_JE_LOGIN} – nicht mehr benötigte mit bilder_loeschen entfernen.`
          : undefined,
        hinweis: `Nur den Ordner einsetzen: in bash DIR='/pfad' (Pfad in einfachen Anführungszeichen; ein ' im Pfad als '\\'' schreiben), in PowerShell $Dir = 'C:\\Pfad' (ein ' im Pfad verdoppeln). Jede Ausgabezeile beginnt mit der lokalen Datei, dahinter bild_id oder der Grund der Ablehnung. Dateien über 10 MB werden übersprungen ("uebersprungen: groesser als 10 MB"). Alle abgelehnten, übersprungenen oder nicht gesendeten Dateien dem Benutzer VOLLSTÄNDIG nennen (Datei und Grund) – nicht zusammenfassen oder weglassen. In PowerShell heißt curl "curl.exe". Viele Dateien in Portionen senden (z. B. 100 je Aufruf) oder im Hintergrund – Shell-Werkzeuge brechen lange Befehle oft nach wenigen Minuten ab. Erneut gesendete Dateien werden erkannt ("schon hochgeladen als …"), zählen nicht doppelt. Bei Fehler 503 die betroffenen Dateien kurz darauf erneut senden. Danach bilder_liste und bilder_stapel_vorschau.`,
      });
    }
  );

  server.registerTool(
    'bilder_liste',
    {
      title: 'Hochgeladene Bilder auflisten',
      description:
        `Listet die über bilder_upload_anfordern hochgeladenen Bilder dieses Logins (24 Stunden gültig, ältestes zuerst; am gemeinsamen Login auch die der Kollegen): bild_id, Dateiname (auch weitere Namen derselben Datei), Größe und Maße des Originals und Hinweise (z. B. kleiner als ${MIN_KANTE_PX} px, "Name auch bei … (anderer Inhalt)" sowie, was die Aufbereitung für WinMAX voraussichtlich ändert: verkleinern, neu komprimieren, gerade drehen, PNG als JPG – das Ergebnis zeigt die Vorschau) sowie Summen. Führen zwei Bilder mit verschiedenem Inhalt denselben Namen (name_doppelt), NIE über den Namen zuordnen, nur über bild_id – im Zweifel beim Benutzer nachfragen. Liefert keine Bilddaten und ändert nichts. Hinweise dem Benutzer zeigen; weiter mit bilder_stapel_vorschau.`,
      inputSchema: {
        ab: z.number().int().min(0).optional().describe('Ab diesem Eintrag (0 = erster; Wert aus "weiter")'),
        anzahl: z.number().int().min(1).max(MAX_LISTE).optional().describe(`Anzahl Einträge (Standard 100, höchstens ${MAX_LISTE})`),
        nur_hinweise: z.boolean().optional().describe('Nur Bilder mit Hinweisen'),
      },
    },
    async ({ ab = 0, anzahl = 100, nur_hinweise: nurHinweise = false }) => {
      aufraeumen();
      const index = namensIndex(userId);
      const alle = [...bilder.values()].filter((b) => b.login === userId).map((b) => ({ b, ...hinweiseMitName(b, index) }));
      const zaehle = (art) => alle.filter((x) => x.b.arten.includes(art)).length;
      const auswahl = nurHinweise ? alle.filter((x) => x.hinweise.length) : alle;
      const seite = auswahl.slice(ab, ab + anzahl);
      // Belegung wie beim Kontingent: Originale plus berechnete WinMAX-Fassungen
      const bytes = alle.reduce((n, x) => n + plattenBytes(x.b), 0);
      const originale = alle.reduce((n, x) => n + x.b.groesse, 0);
      return asText({
        gesamt: {
          bilder: alle.length,
          mb: Math.round((bytes / 1048576) * 10) / 10,
          mb_originale: Math.round((originale / 1048576) * 10) / 10,
          mit_hinweisen: alle.filter((x) => x.hinweise.length).length,
          kleiner_als_800px: zaehle('klein'),
          wird_verkleinert: zaehle('verkleinern'),
          wird_neu_komprimiert: zaehle('komprimieren'),
          exif_gedreht: zaehle('gedreht'),
          cmyk_oder_farbprofil: zaehle('cmyk') + zaehle('farbprofil'),
          png_ohne_transparenz: zaehle('alsJpg'),
          png_alpha_ueber_5mb: zaehle('gross'),
          name_doppelt: alle.filter((x) => x.nameDoppelt).length,
          frei: MAX_BILDER_JE_LOGIN - alle.length,
        },
        gezeigt: seite.length ? `${ab + 1}–${ab + seite.length} von ${auswahl.length}${nurHinweise ? ' (nur mit Hinweisen)' : ''}` : `keine (von ${auswahl.length})`,
        bilder: seite.map(({ b, hinweise, nameDoppelt: nd }) => ({
          bild_id: b.id,
          dateiname: b.dateiname,
          weitere_namen: b.namen.length > 1 ? b.namen.slice(1) : undefined,
          groesse_kb: Math.max(1, Math.round(b.groesse / 1024)),
          masse: `${b.breite} x ${b.hoehe}`,
          format: b.format,
          hinweise: hinweise.length ? hinweise : undefined,
          name_doppelt: nd ? true : undefined,
          notiz: b.notiz,
          hochgeladen: zeitText(b.zeit),
        })),
        weiter: ab + seite.length < auswahl.length ? { ab: ab + seite.length } : undefined,
        hinweis: alle.length ? undefined : 'Keine hochgeladenen Bilder (oder älter als 24 Stunden) – zuerst bilder_upload_anfordern.',
      });
    }
  );

  server.registerTool(
    'bilder_loeschen',
    {
      title: 'Hochgeladene Bilder löschen',
      description:
        `Löscht über bilder_upload_anfordern hochgeladene Bilder dieses Logins vom Server (Datei und Angaben), um Platz zu schaffen. Je Login liegen höchstens ${MAX_BILDER_JE_LOGIN} Bilder bzw. ${gb(MAX_BYTES_JE_LOGIN)} bereit – am gemeinsamen Login für alle Kollegen zusammen; sonst wird Platz erst 24 Stunden nach dem letzten Hochladen frei. WinMAX und die dort schon angehängten Bilder bleiben unberührt. Ein gelöschtes Bild kann in keiner Vorschau und keinem schon erzeugten Code mehr verwendet werden (müsste neu hochgeladen werden) – deshalb nur Bilder löschen, die sicher nicht mehr gebraucht werden, z. B. nach erledigtem Stapel. Bilder werden NICHT automatisch nach dem Anhängen gelöscht (dasselbe Bild kann noch für weitere Artikel gebraucht werden). "alle": true löscht ALLE Bilder des Logins, auch die von Kollegen mit demselben Login – vorher mit bilder_liste prüfen (Notiz, Zeit) und den Benutzer ausdrücklich fragen.`,
      inputSchema: {
        bild_ids: z.array(z.string().max(40)).min(1).max(MAX_BILDER_JE_LOGIN).optional().describe('Zu löschende bild_ids (aus bilder_liste)'),
        alle: z.boolean().optional().describe('true = ALLE hochgeladenen Bilder dieses Logins löschen (auch die der Kollegen am selben Login)'),
      },
    },
    async ({ bild_ids: ids, alle = false }) => {
      const mitIds = Array.isArray(ids) && ids.length > 0;
      if (alle === true && mitIds) return asError('Entweder "bild_ids" oder "alle": true angeben, nicht beides.');
      if (alle !== true && !mitIds) return asError('Nichts gelöscht: bitte "bild_ids" (aus bilder_liste) oder "alle": true angeben.');
      const r = loescheBilder(userId, alle === true ? { alle: true } : { ids });
      if (r.geloescht.length) console.log(`Bild-Upload: ${r.geloescht.length} Bilder des Logins ${userId} gelöscht${alle === true ? ' (alle)' : ''}.`);
      const jetzt = belegung(userId);
      return asText({
        geloescht: r.geloescht.length,
        frei_geworden_mb: Math.round((r.bytes / 1048576) * 10) / 10,
        bilder: r.geloescht.length && r.geloescht.length <= MAX_LISTE ? r.geloescht : undefined,
        unbekannt: r.unbekannt.length ? { anzahl: r.unbekannt.length, bild_ids: r.unbekannt.slice(0, 50), hinweis: 'unbekannt, schon gelöscht oder abgelaufen' } : undefined,
        anderer_login: r.fremd.length ? { anzahl: r.fremd.length, bild_ids: r.fremd.slice(0, 50), hinweis: 'gehören zu einem anderen Login – nicht gelöscht' } : undefined,
        jetzt: { bilder: jetzt.anzahl, mb: Math.round((jetzt.bytes / 1048576) * 10) / 10, frei: Math.max(0, MAX_BILDER_JE_LOGIN - jetzt.anzahl) },
      });
    }
  );
}

module.exports = {
  bildUploadRouter,
  registerBildUploadTools,
  neuesBildTicket,
  nimmBildAn,
  listeBilder,
  holeBildMeta,
  leseBildDaten,
  winmaxFassung,
  leseWinmaxDaten,
  loescheBilder,
  nameDoppeltHinweis,
  MAX_BILD_UPLOAD_BYTES,
  BILD_TTL_MS,
  TICKET_TTL_MS,
  MIN_KANTE_PX,
  _test: {
    tickets,
    bilder,
    reserviert,
    aufraeumen,
    ablageBereit,
    sicherName,
    nameAusAdresse,
    erkenneTyp,
    belegung,
    uploadBefehle,
    HINWEIS,
    setzeAblage(dir) {
      ablageFest = dir || null;
      ablageGeprueft = null;
    },
    setzeFreierPlatz(fn) {
      freierPlatz = fn;
    },
    parallelGesamt: () => parallelGesamt,
    MAX_BILDER_JE_LOGIN, MAX_BYTES_JE_LOGIN, MAX_BYTES_GESAMT, MAX_TICKETS_JE_LOGIN, MAX_PARALLEL_JE_TICKET, MAX_PARALLEL_GESAMT, MIN_FREI_BYTES,
  },
};
