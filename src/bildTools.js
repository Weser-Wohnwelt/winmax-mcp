// Bild-Werkzeuge für den Connector "WinMax Artikelpflege" (/artikel).
// WinMAX legt Artikelbilder als Dateien unter Dokumente/Artikel/<Nr>/[Ordner/] ab (XcalibuR: ARTIKELDOKUMENTE).
// Die Rolle eines Bildes steckt – wie beim Rechtsklick in der WinMAX-Dokumentenablage – im Dateinamen:
// "Hauptbild_…" = Bildvorschau in WinMAX / Hauptbild im Webshop, "Preisschildbild_…", "Energielabel_…".
// Mehrere Rollen stellt WinMAX voran ("Energielabel_Preisschildbild_Hauptbild_x.jpg"), "aufheben" entfernt sie.
// Am einem Testartikel belegt: Die Bildvorschau zeigt das Bild mit "Hauptbild_" – unabhängig
// von Alter und alphabetischer Reihenfolge.
// Die Schnittstelle kennt kein Umbenennen: Rollenwechsel = Datei lesen, unter neuem Namen anlegen, prüfen, alte löschen.
// Phase D: Bilder aus bilder_upload_anfordern (Platte, bild_id) einzeln (vonUpload) oder im Stapel
// (bilder_stapel_vorschau, bis 20 Artikel je Code) – mit Kontrollbildern (Kontaktabzug, Pflicht).
// Aufbereitung: Jedes neue Bild (Upload, URL, anderer Artikel) geht nur in der für WinMAX
// aufbereiteten Fassung nach WinMAX (kontrollbilder.fuerWinmax: höchstens 2000 px, JPEG 85 …), damit WinMAX nicht
// vollläuft. Geplant, im Kontrollbild gezeigt, mit vorhandenen Bildern verglichen, geschrieben und protokolliert wird
// genau diese Fassung. Umbenennen (Rollenwechsel) kopiert dagegen die vorhandene Datei unverändert.
const crypto = require('crypto');
const dns = require('dns');
const https = require('https');
const net = require('net');
const { z } = require('zod');
const winmax = require('./winmaxClient');
const bu = require('./bildUploads');
const kb = require('./kontrollbilder');
const {
  protokolliere, protokolliereLeise, neueVorgangsId, mitSperre, starteVorgang, beendeVorgang, offeneSperren, sperreText, naechsterSchritt,
  laufSteuerung, ANHALTE_TEXT,
} = require('./vorgang');

const VORSCHAU_TTL_MS = 15 * 60 * 1000;
const MAX_BILD_BYTES = 5 * 1024 * 1024; // WinMAX-Fassung; vorhandene Bilder: 95 % unter 0,5 MB, größtes 3,9 MB
const MAX_ORIGINAL_BYTES = bu.MAX_BILD_UPLOAD_BYTES; // Originale (Download, anderer Artikel) bis 10 MB – werden aufbereitet
const MAX_ANZEIGE_BYTES = 1024 * 1024; // Bilder bis 1 MB werden zur Ansicht mitgeschickt
const MAX_ANZEIGEN = 4;
const MAX_BILDER = 10;
const MAX_SPEICHER = 100 * 1024 * 1024; // Summe der Bilddaten aller offenen Vorschauen
const DOWNLOAD_TIMEOUT_MS = 30000;
const VORSCHAU_FRIST_MS = 90000; // alle Downloads einer Vorschau zusammen
const MAX_WEITERLEITUNGEN = 3;
const MAX_KANTE_PX = 10000;
const MAX_PIXEL = 50e6;
const MAX_ANZEIGE_KANTE_PX = 8000; // Grenze der Claude-API für mitgeschickte Bilder
const MAX_STAPEL_ARTIKEL = 20; // höchstens 20 Artikel je Bestätigungscode
const STAPEL_FRIST_MS = 150000; // Vorschau eines Stapels insgesamt (claude.ai bricht Werkzeugaufrufe nach 240 s ab)
// Kontaktabzug: 5 x 4 Kacheln je Blatt (ca. 1240 x 1220 px) – bleibt auch nach dem Verkleinern durch Claude lesbar
const KONTROLLBILD = { spalten: 5, kante: 220, maxJeBlatt: 20 };
const HINWEIS_WINMAX ='Der Artikel sollte in WinMAX nicht zum Bearbeiten geöffnet sein – sonst wartet die Schnittstelle (Abbruch beim Hochladen/Löschen nach 20 s).';
const AUFBEREITUNG_TEXT = `Jedes neue Bild bereitet der Connector vor dem Schreiben selbst für WinMAX auf: längere Kante höchstens ${kb.WINMAX.maxKante} px (nie vergrößert), JPEG-Qualität ${kb.WINMAX.jpegQualitaet}, PNG mit Transparenz bleibt PNG (verlustfrei), PNG ohne Transparenz wird JPG, EXIF-Drehung und CMYK werden korrigiert; Bilder innerhalb der Grenzen bleiben unverändert. Nach der Aufbereitung höchstens ${MAX_BILD_BYTES / 1048576} MB. Die Vorschau zeigt je Bild "Original … → WinMAX …" bzw. "unverändert (…)". Bilder deshalb nie selbst umwandeln oder verkleinern – immer das Original angeben.`;

const ROLLEN = {
  hauptbild: { token: 'Hauptbild', ordner: ['WebShop'], text: 'Hauptbild (Bildvorschau in WinMAX, Hauptbild im Webshop)' },
  preisschildbild: { token: 'Preisschildbild', ordner: ['WebShop', ''], text: 'Preisschildbild' },
  energielabel: { token: 'Energielabel', ordner: ['WebShop', ''], text: 'Energielabel' },
};
const TOKEN_ZU_ROLLE = Object.fromEntries(Object.entries(ROLLEN).map(([k, v]) => [v.token, k]));
const ROLLEN_RE = /^(Hauptbild|Preisschildbild|Energielabel)_(.+)$/;
const ORDNER = { WebShop: 'WebShop', Hauptordner: '' };
const MIME = { jpg: 'image/jpeg', png: 'image/png' };

// Bestätigungscodes mit den heruntergeladenen Bilddaten – nur im Speicher. Hochgeladene Bilder (bild_id) liegen auf
// der Platte: Die Vorschau merkt sich nur bild_id, Prüfsumme und Größe, gelesen wird erst unmittelbar vor dem Schreiben.
// typ 'bild' = ein Artikel (schritte), typ 'bild_stapel' = mehrere Artikel (artikel[].schritte)
const vorschauen = new Map();

// Zeitbudget der Ausführung (Tests ersetzen es)
let neueSteuerung = laufSteuerung;

function asError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function aufraeumen() {
  const jetzt = Date.now();
  for (const [code, v] of vorschauen) if (jetzt > v.ablauf) vorschauen.delete(code);
}

const schritteVon = (v) => (v.typ === 'bild_stapel' ? v.artikel.flatMap((a) => a.schritte) : v.schritte || []);

function speichereVorschau(code, eintrag) {
  aufraeumen();
  vorschauen.set(code, eintrag);
  const groesse = (v) => schritteVon(v).reduce((n, s) => n + (s.daten ? s.daten.length : 0), 0);
  let summe = 0;
  for (const v of vorschauen.values()) summe += groesse(v);
  // Älteste zuerst verwerfen, wenn zu viele Bilddaten im Speicher liegen
  for (const [c, v] of vorschauen) {
    if (summe <= MAX_SPEICHER || c === code) break;
    summe -= groesse(v);
    vorschauen.delete(c);
  }
}

function pruefeArtikelnr(nr) {
  const s = String(nr === undefined || nr === null ? '' : nr).trim();
  if (!/^\d{1,15}$/.test(s)) throw new Error(`Ungültige Artikelnummer "${nr}" (nur Ziffern)`);
  return s;
}

// --- Dateinamen und Rollen ---

function zerlegeName(name) {
  const rollen = [];
  let rest = String(name);
  let m;
  while ((m = ROLLEN_RE.exec(rest))) {
    rollen.push(TOKEN_ZU_ROLLE[m[1]]);
    rest = m[2];
  }
  return { rollen, rest };
}

// Wie WinMAX: neue Rolle wird vorangestellt
function mitRolle(name, rolle) {
  return zerlegeName(name).rollen.includes(rolle) ? name : `${ROLLEN[rolle].token}_${name}`;
}

function ohneRollen(name, entfernen) {
  const { rollen, rest } = zerlegeName(name);
  return [...rollen.filter((r) => !entfernen.includes(r)).map((r) => ROLLEN[r].token), rest].join('_');
}

// Sicherer Basisname für neue Dateien (nur A-Z a-z 0-9 _ -), Rollen vergibt der Connector selbst
function dateiBasis(s) {
  const t = String(s || '')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\.(jpe?g|png)$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-').replace(/_{2,}/g, '_')
    .replace(/^[-_]+|[-_]+$/g, '');
  return zerlegeName(t).rest.slice(0, 80).replace(/[-_]+$/, '');
}

const SICHERER_NEUER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*\.(jpg|png)$/;
// Für umbenannte vorhandene Dateien (Name stammt aus WinMAX, wird nur um Rollen ergänzt/gekürzt)
const ZULAESSIGER_NAME = /^[A-Za-z0-9ÄÖÜäöüß][A-Za-z0-9ÄÖÜäöüß _.()+-]*$/;

function pruefeZielname(name, quellPfad) {
  if (!ZULAESSIGER_NAME.test(name) || name.includes('..') || name.length > 150) {
    const tipp = quellPfad
      ? ` Tipp: das Bild mit aktion "hochladen" (vonArtikel = diese Artikelnummer, vonDatei = "${quellPfad}", ggf. mit Rolle) unter sicherem Namen kopieren und das Original danach mit "loeschen" entfernen.`
      : '';
    throw new Error(`Dateiname "${name}" enthält Zeichen, die der Connector nicht schreibt (erlaubt: Buchstaben, Ziffern, Leerzeichen, . _ - ( ) +).${tipp}`);
  }
  return name;
}

// Hängt -2, -3 … vor der Endung an, bis der Name im Ordner frei ist (Groß/Klein egal: Windows-Clients)
function eindeutigerName(name, ordner, dokumente, belegt = new Set()) {
  const frei = (n) => !belegt.has(`${ordner}/${n}`.toLowerCase())
    && !dokumente.some((d) => d.ordner === ordner && d.datei.toLowerCase() === n.toLowerCase());
  if (frei(name)) return name;
  const punkt = name.lastIndexOf('.');
  const stamm = punkt > 0 ? name.slice(0, punkt) : name;
  const endung = punkt > 0 ? name.slice(punkt) : '';
  for (let i = 2; i < 100; i++) {
    const n = `${stamm}-${i}${endung}`;
    if (frei(n)) return n;
  }
  throw new Error(`Kein freier Dateiname für ${name}`);
}

// --- Dokumentliste von WinMAX ---

// Baum { Ordner: {...}, "0": {FileName, FileType, FileSize, FileLastmod, Call} } -> flache Liste
function dateienAusBaum(baum, artikelnr) {
  const liste = [];
  const lauf = (knoten) => {
    if (!knoten || typeof knoten !== 'object') return;
    for (const v of Object.values(knoten)) {
      if (v && typeof v === 'object' && typeof v.FileName === 'string' && typeof v.Call === 'string') {
        const call = v.Call.replace(/^XCALIBUR\/ARTIKELDOKUMENT\//, '');
        const teile = call.split('_^_');
        // Nur eindeutig zuordenbare Einträge (Pfad = Artikelnummer/…/Dateiname) – alles andere nie anfassen
        if (teile.length < 2 || teile[0] !== artikelnr || teile[teile.length - 1] !== v.FileName) continue;
        if (teile.some((t) => t === '' || t === '.' || t === '..')) continue;
        const ordner = teile.slice(1, -1).join('/');
        liste.push({
          ordner,
          datei: v.FileName,
          pfad: ordner ? `${ordner}/${v.FileName}` : v.FileName,
          typ: String(v.FileType || ''),
          groesse: Number(v.FileSize) || 0,
          geaendert: Number(v.FileLastmod) || 0,
          call,
        });
      } else if (v && typeof v === 'object') {
        lauf(v);
      }
    }
  };
  lauf(baum);
  return liste.sort((a, b) => a.pfad.localeCompare(b.pfad, 'de'));
}

// {} = Artikel hat (noch) keinen Ordner; null/leer/Liste = Antwort unbrauchbar -> abbrechen statt "keine Dateien"
// (sonst könnte ein vorhandenes Bild unbemerkt überschrieben werden, WinMAX schreibt mit fOpen "w+")
async function ladeDokumente(artikelnr) {
  const baum = await winmax.xcrDokumente(artikelnr);
  if (baum === null || typeof baum !== 'object' || Array.isArray(baum)) {
    throw new Error('Dokumentliste von WinMAX nicht lesbar (leere oder ungültige Antwort) – nichts geändert.');
  }
  return dateienAusBaum(baum, artikelnr);
}

const SCHREIBORDNER = Object.values(ORDNER); // nur hier schreibt der Connector: 'WebShop' und Hauptordner ''

// Letzte Absicherung vor jedem Schreibaufruf: Ordner und Name gehen im WinMAX-PHP ungeprüft in system()/fOpen
function pruefeSchreibziel(ordner, datei) {
  if (!SCHREIBORDNER.includes(ordner)) throw new Error(`Zielordner "${ordner}" nicht erlaubt – der Connector schreibt nur in WebShop und den Hauptordner.`);
  pruefeZielname(datei);
}

// Bildänderungen je Artikel nacheinander ausführen (WinMAX überschreibt gleichnamige Dateien ohne Rückfrage).
// Die Sperre (mitSperre aus vorgang.js) teilen sich alle Schreibwerkzeuge.

// Stand der Ablage für den Vergleich Vorschau <-> Ausführung
function standDerAblage(dokumente) {
  return dokumente.map((d) => `${d.call}|${d.groesse}|${d.geaendert}`).sort();
}

const istBild = (d) => /^image\/(jpeg|png)$/.test(d.typ);
const istBildDatei = (d) => /^image\//.test(d.typ) || /\.(jpe?g|png|gif|bmp|webp|tiff?)$/i.test(d.datei);

// Rollen, die ein Dokument in WinMAX tatsächlich hat (nur in den dafür vorgesehenen Ordnern)
function rollenVon(d) {
  return zerlegeName(d.datei).rollen.filter((r) => ROLLEN[r].ordner.includes(d.ordner));
}

function findeDokument(dokumente, angabe) {
  const a = String(angabe || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!a) throw new Error('Bitte "datei" angeben (Dateiname oder Ordner/Dateiname wie in artikel_bilder).');
  const exakt = dokumente.filter((d) => d.pfad === a);
  if (exakt.length === 1) return exakt[0];
  const nachName = dokumente.filter((d) => d.datei === a);
  if (nachName.length === 1) return nachName[0];
  if (nachName.length > 1) throw new Error(`"${a}" gibt es in mehreren Ordnern (${nachName.map((d) => d.pfad).join(', ')}) – bitte mit Ordner angeben.`);
  throw new Error(`Datei "${a}" nicht gefunden. Vorhanden: ${dokumente.map((d) => d.pfad).join(', ') || 'keine'}`);
}

function kurzDokument(d) {
  const rollen = rollenVon(d);
  return {
    datei: d.pfad,
    rollen: rollen.length ? rollen.map((r) => ROLLEN[r].token) : undefined,
    typ: d.typ,
    kb: Math.round(d.groesse / 1024),
    geaendert: d.geaendert ? new Date(d.geaendert * 1000).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) : undefined,
  };
}

// --- Herunterladen mit Schutz gegen Zugriffe ins interne Netz ---

// Getrennte Listen: BlockList prüft IPv4-Adressen auch gegen IPv6-Regeln (::ffff:0:0/96 würde sonst alles sperren)
const GESPERRT_V4 = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) GESPERRT_V4.addSubnet(a, p, 'ipv4');
const GESPERRT_V6 = new net.BlockList();
for (const [a, p] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) GESPERRT_V6.addSubnet(a, p, 'ipv6');
GESPERRT_V6.addAddress('::1', 'ipv6');

function istOeffentlich(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) return !GESPERRT_V4.check(ip, 'ipv4');
  if (fam === 6) {
    if (/^::ffff:/i.test(ip) || /\./.test(ip)) return false; // IPv4 in IPv6 – nie nötig
    return !GESPERRT_V6.check(ip, 'ipv6');
  }
  return false;
}

// DNS-Auflösung, die NUR öffentliche Adressen zulässt – geprüft wird genau die Adresse, zu der verbunden wird
function sichererLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, { all: true, verbatim: true }, (err, adressen) => {
    if (err) return callback(err);
    if (!adressen || !adressen.length || !adressen.every((a) => istOeffentlich(a.address))) {
      const e = new Error(`${hostname} zeigt auf eine interne oder reservierte Adresse – gesperrt`);
      e.code = 'EGESPERRT';
      return callback(e);
    }
    if (options && options.all) return callback(null, adressen);
    return callback(null, adressen[0].address, adressen[0].family);
  });
}

function pruefeUrl(text) {
  let u;
  try {
    u = new URL(String(text || '').trim());
  } catch {
    throw new Error(`Keine gültige URL: ${text}`);
  }
  if (u.protocol !== 'https:') throw new Error('Nur https-Adressen sind erlaubt.');
  if (u.username || u.password) throw new Error('URLs mit Zugangsdaten sind nicht erlaubt.');
  if (u.port && u.port !== '443') throw new Error('Nur der Standard-Port 443 ist erlaubt.');
  if (u.href.length > 1000) throw new Error('URL zu lang (max. 1000 Zeichen) – bitte die direkte Bildadresse verwenden.');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || (net.isIP(host) && !istOeffentlich(host))) throw new Error('Interne Adressen sind gesperrt.');
  if (!net.isIP(host) && (!host.includes('.') || /\.(local|localdomain|internal|lan|intranet|home|corp)$/i.test(host))) {
    throw new Error('Interne Rechnernamen sind gesperrt.');
  }
  // Optional: nur freigegebene Bild-Server (BILD_HOSTS=hersteller.de,cdn.example.com in der .env)
  const erlaubt = String(process.env.BILD_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (erlaubt.length && !erlaubt.some((h) => host.toLowerCase() === h || host.toLowerCase().endsWith(`.${h}`))) {
    throw new Error(`Bild-Server ${host} ist nicht freigegeben (BILD_HOSTS) – bitte vom Administrator freischalten lassen.`);
  }
  return u;
}

function anfrage(u, frist, signal) {
  return new Promise((resolve, reject) => {
    let fertig = false;
    const ende = (fn, wert) => {
      if (fertig) return;
      fertig = true;
      clearTimeout(gesamt);
      if (signal) signal.removeEventListener('abort', abbrechen);
      fn(wert);
    };
    const abbrechen = () => {
      req.destroy();
      ende(reject, new Error('Vorschau abgebrochen'));
    };
    const req = https.request(u, {
      method: 'GET',
      agent: false,
      lookup: sichererLookup,
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; WinMAX-MCP/1.0)',
        Accept: 'image/jpeg,image/png;q=0.9,image/*;q=0.5,*/*;q=0.1',
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      const status = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.destroy(); // Inhalt wird nicht gebraucht – nicht weiterlesen
        let ziel;
        try {
          ziel = new URL(res.headers.location, u);
        } catch {
          ende(reject, new Error('Ungültige Weiterleitung'));
          return;
        }
        ende(resolve, { weiter: ziel });
        return;
      }
      if (status !== 200) {
        res.destroy();
        ende(reject, new Error(`Server antwortet mit HTTP ${status}`));
        return;
      }
      const laenge = Number(res.headers['content-length']);
      if (laenge > MAX_ORIGINAL_BYTES) {
        res.destroy();
        ende(reject, new Error(`Bild ist größer als ${MAX_ORIGINAL_BYTES / 1048576} MB`));
        return;
      }
      const teile = [];
      let summe = 0;
      res.on('data', (c) => {
        summe += c.length;
        if (summe > MAX_ORIGINAL_BYTES) {
          res.destroy();
          ende(reject, new Error(`Bild ist größer als ${MAX_ORIGINAL_BYTES / 1048576} MB`));
          return;
        }
        teile.push(c);
      });
      res.on('end', () => {
        if (!res.complete) ende(reject, new Error('Download abgebrochen'));
        else ende(resolve, { daten: Buffer.concat(teile), contentType: res.headers['content-type'] || '' });
      });
      res.on('error', (e) => ende(reject, e));
      res.on('aborted', () => ende(reject, new Error('Download abgebrochen')));
    });
    // Eine Frist für alle Weiterleitungen eines Bildes bzw. der ganzen Vorschau
    const gesamt = setTimeout(() => {
      req.destroy();
      ende(reject, new Error('Download dauert zu lange'));
    }, Math.max(0, frist - Date.now()));
    req.on('timeout', () => {
      req.destroy();
      ende(reject, new Error('Zeitüberschreitung beim Download'));
    });
    req.on('error', (e) => ende(reject, e.code === 'EGESPERRT' ? e : new Error(`Download fehlgeschlagen: ${e.message}`)));
    if (signal) {
      if (signal.aborted) abbrechen();
      else signal.addEventListener('abort', abbrechen);
    }
    req.end();
  });
}

async function holeBild(urlText, { frist = Date.now() + DOWNLOAD_TIMEOUT_MS, signal, protokoll } = {}) {
  let u = pruefeUrl(urlText);
  const kette = [u.href];
  try {
    for (let i = 0; i <= MAX_WEITERLEITUNGEN; i++) {
      if (Date.now() >= frist) throw new Error('Download dauert zu lange');
      const r = await anfrage(u, Math.min(frist, Date.now() + DOWNLOAD_TIMEOUT_MS), signal);
      if (!r.weiter) {
        if (protokoll) protokoll({ urls: kette, ergebnis: `${r.daten.length} Bytes` });
        return { daten: r.daten, url: u.href };
      }
      try {
        u = pruefeUrl(r.weiter.href);
      } catch (e) {
        throw new Error(`Weiterleitung auf ${r.weiter.href.slice(0, 200)} ist nicht erlaubt (${e.message})`);
      }
      kette.push(u.href);
    }
    throw new Error('Zu viele Weiterleitungen');
  } catch (e) {
    if (protokoll) protokoll({ urls: kette, fehler: e.message });
    throw e;
  }
}

// --- Bilddaten prüfen ---

const PNG_SIGNATUR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
  if (/^\s*</.test(kopf)) return /svg/i.test(b.subarray(0, 512).toString('latin1')) ? 'SVG' : 'HTML (keine Bilddatei – evtl. Webseite statt Bild-URL)';
  return null;
}

function jpgMasse(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    if (m === 0xd9 || m === 0xda) return null;
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { hoehe: b.readUInt16BE(i + 5), breite: b.readUInt16BE(i + 7), kanaele: b[i + 9] };
    }
    i += 2 + len;
  }
  return null;
}

function pngMasse(b) {
  if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { breite: b.readUInt32BE(16), hoehe: b.readUInt32BE(20), kanaele: null };
}

function analysiereBild(b) {
  const typ = erkenneTyp(b);
  if (typ !== 'jpg' && typ !== 'png') {
    throw new Error(typ
      ? `Dateityp ${typ} wird nicht übernommen – WinMAX nutzt JPG/PNG. Bitte eine JPG- oder PNG-Adresse des Bildes verwenden.`
      : 'Keine Bilddatei (weder JPG noch PNG).');
  }
  const masse = typ === 'png' ? pngMasse(b) : jpgMasse(b);
  const ende = typ === 'png' ? b.lastIndexOf(Buffer.from('IEND', 'latin1')) : b.lastIndexOf(Buffer.from([0xff, 0xd9]));
  const endeOk = ende >= 0 && ende >= b.length - 1024; // Endmarke vorhanden (kleiner Anhang dahinter erlaubt)
  if (!masse || !endeOk || masse.breite < 1 || masse.hoehe < 1) {
    throw new Error('Bilddatei ist beschädigt oder unvollständig.');
  }
  if (Math.max(masse.breite, masse.hoehe) > MAX_KANTE_PX || masse.breite * masse.hoehe > MAX_PIXEL) {
    throw new Error(`Bild ist zu groß in Pixeln (${masse.breite} x ${masse.hoehe} px, max. ${MAX_KANTE_PX} px Kante bzw. ${MAX_PIXEL / 1e6} Mio. Pixel) – bitte eine kleinere Fassung verwenden.`);
  }
  const hinweise = [];
  if (Math.min(masse.breite, masse.hoehe) < 400) hinweise.push(`Bild ist klein (${masse.breite} x ${masse.hoehe} px) – im Webshop evtl. unscharf.`);
  if (masse.kanaele === 4) hinweise.push('JPG im CMYK-Farbraum – Webbrowser und WinMAX zeigen die Farben evtl. falsch.');
  return {
    typ,
    mime: MIME[typ],
    breite: masse.breite,
    hoehe: masse.hoehe,
    bytes: b.length,
    sha256: crypto.createHash('sha256').update(b).digest('hex'),
    hinweise,
  };
}

function bildText(info) {
  return `${info.breite} x ${info.hoehe} px, ${info.typ.toUpperCase()}, ${Math.max(1, Math.round(info.bytes / 1024))} KB`;
}

// --- Hochgeladene Bilder (bilder_upload_anfordern) ---

// Angaben eines hochgeladenen Bildes (ohne Bilddaten). Unbekannt, fremder Login oder kein JPG/PNG -> Fehler.
// Die Größe des Originals zählt nicht (bis 10 MB beim Upload) – die 5 MB gelten für die WinMAX-Fassung (winmaxVonUpload).
function uploadAngaben(id, login) {
  const meta = bu.holeBildMeta(id, login);
  if (!MIME[meta.format]) throw new Error(`Bild ${meta.id} (${meta.dateiname}) ist weder JPG noch PNG.`);
  return meta;
}

const FEHLER_AUFBEREITUNG = `${kb.FEHLER_SHARP.replace(/ – .*$/, '')} – Bilder können nicht für WinMAX aufbereitet werden, nichts vorbereitet. Bitte dem Benutzer sagen, er möge den Administrator des Connectors informieren.`;

// WinMAX-Fassung höchstens 5 MB (nur PNG mit Transparenz kann darüber liegen – JPEG mit 2000 px bleibt weit darunter)
function pruefeWinmaxGroesse(w, text) {
  if (w.groesse <= MAX_BILD_BYTES) return;
  throw new Error(`${text} ist auch für WinMAX aufbereitet noch größer als ${MAX_BILD_BYTES / 1048576} MB (${kb.groesseText(w.groesse)} ${w.format.toUpperCase()}${w.format === 'png' ? ' mit Transparenz – bleibt verlustfrei PNG' : ''}) – WinMAX nimmt es nicht an. Bitte beim Hersteller eine kleinere Fassung oder ein JPG herunterladen (nicht von Claude umwandeln lassen).`);
}

// WinMAX-Fassung eines hochgeladenen Bildes (bildUploads berechnet und legt sie ab). Wirft kb.FEHLER_SHARP unverändert.
async function winmaxVonUpload(meta, login, { mitDaten = false } = {}) {
  const text = `Bild ${meta.id} (${meta.dateiname})`;
  let w;
  try {
    w = await bu.winmaxFassung(meta.id, login, { mitDaten });
  } catch (e) {
    if (e.message === kb.FEHLER_SHARP) throw e;
    throw new Error(/^Bild(datei)? B[0-9A-F]{12}/.test(e.message) ? e.message : `${text}: für WinMAX nicht aufbereitet (${e.message})`);
  }
  pruefeWinmaxGroesse(w, text);
  return w;
}

// WinMAX-Fassung eines Bildes aus URL oder anderem Artikel (Bytes im Speicher). Das Original wurde mit analysiereBild geprüft.
async function winmaxVonDaten(daten, text) {
  let w;
  try {
    w = await kb.fuerWinmax(daten);
  } catch (e) {
    if (e.message === kb.FEHLER_SHARP) throw e;
    throw new Error(`${text}: für WinMAX nicht aufbereitet (${e.message})`);
  }
  pruefeWinmaxGroesse(w, text);
  return w;
}

// Bildangaben wie analysiereBild, aber aus der WinMAX-Fassung (sharp hat sie berechnet bzw. geprüft)
function infoAusWinmax(w) {
  const hinweise = Math.max(w.breite, w.hoehe) < bu.MIN_KANTE_PX ? [`kleiner als ${bu.MIN_KANTE_PX} px an der längeren Kante – für den Webshop zu klein`] : [];
  return { typ: w.format, mime: MIME[w.format], breite: w.breite, hoehe: w.hoehe, bytes: w.groesse, sha256: w.sha256, hinweise };
}

// Kurzangaben der Aufbereitung für Schritt, Text und Summen (ohne Bilddaten)
function aufbereitungVon(w) {
  return { text: kb.winmaxText(w), original: w.original.groesse, winmax: w.groesse, veraendert: w.veraendert, grund: w.grund.slice() };
}

// Bilddaten eines Upload-Schritts: die WinMAX-Fassung, gegen Größe und Prüfsumme der Vorschau geprüft (fehlt die
// abgelegte Fassung, berechnet bildUploads sie aus dem Original neu und verlangt dieselbe Prüfsumme)
async function ladeUploadDaten(s) {
  if (!s.upload) throw new Error('Bilddaten fehlen');
  const daten = await bu.leseWinmaxDaten(s.upload.id, s.upload.login, { sha256: s.sha256, groesse: s.info.bytes });
  const sha = crypto.createHash('sha256').update(daten).digest('hex');
  if (daten.length !== s.info.bytes || sha !== s.sha256) {
    throw new Error(`Bild ${s.upload.id} hat sich seit der Vorschau geändert (Prüfsumme weicht ab) – nicht hochgeladen`);
  }
  return daten;
}

// --- Kontrollbilder (Kontaktabzug, Pflicht für hochgeladene Bilder) ---

// Kachel: verkleinerte Vorschau statt des Originals – so liegt immer nur ein Originalbild im Speicher.
// klein: halbe Kantenlänge (sharp vergrößert nicht – die Kachel bleibt sichtbar kleiner), z. B. für "bisher"
async function kontrollKachel(daten, zeilen, { klein = false, hervorheben = false } = {}) {
  const buffer = await kb.vorschau(daten, { kante: klein ? Math.round(KONTROLLBILD.kante / 2) : KONTROLLBILD.kante });
  return { buffer, zeilen, hervorheben };
}

function bezeichnungVon(artikel) {
  return [artikel.A1_BEZEICHNUNG, artikel.A1_MODELL].filter(Boolean).join(' ');
}

function aus1Von(artikel) {
  return String(artikel.A1_AUS1 || '').trim();
}

// Beschriftung (kontaktabzug: höchstens 3 Zeilen, je etwa 27 Zeichen, hinten gekürzt):
// Artikelnummer + Rolle (fett), Bezeichnung/Modell, Ausführung 1 (Farbe) in eigener Zeile
function kachelZeilen(nr, artikel, kopf, unten) {
  return [`${nr} · ${kopf}`, bezeichnungVon(artikel) || '–', unten];
}

// Dritte Zeile eines neuen Bildes: A1_AUS1 zuerst (bei Farbvarianten entscheidet sie, ob das Bild zum Artikel passt),
// Markierungen dahinter – wird gekürzt, dann bei den Markierungen (stehen ohnehin unter "auffaellig").
// Die Pixelmaße stehen im Text der Vorschau (artikel bzw. schritte[].bild), nicht mehr auf der Kachel.
function neuKachelUnten(artikel, { klein, gedreht, nameDoppelt: doppelt } = {}) {
  return [aus1Von(artikel) || '–', klein && 'zu klein', gedreht && 'gedreht', doppelt && 'Name doppelt'].filter(Boolean).join(' · ');
}

// Gleicher Dateiname wie ein anderes hochgeladenes Bild mit anderem Inhalt ("name_doppelt"): Hinweistext oder null.
// Fragt bildUploads.nameDoppeltHinweis(id, login) (aktueller Stand aller Bilder des Logins) und liest zusätzlich die
// Angaben am Bild (holeBildMeta): Feld name_doppelt (Text oder true) bzw. ein Hinweis "Name auch bei …".
function nameDoppelt(meta, login) {
  if (!meta) return null;
  if (typeof bu.nameDoppeltHinweis === 'function' && meta.id) {
    try {
      const text = bu.nameDoppeltHinweis(meta.id, login);
      if (typeof text === 'string' && text.trim()) return text.trim();
    } catch {
      /* dann zählen nur die Angaben am Bild */
    }
  }
  const feld = meta.name_doppelt;
  if (typeof feld === 'string' && feld.trim()) return feld.trim();
  const hinweis = (Array.isArray(meta.hinweise) ? meta.hinweise : []).find((h) => typeof h === 'string' && /Name auch bei/.test(h));
  if (hinweis) return hinweis;
  return feld === true ? 'Name auch bei einem anderen hochgeladenen Bild (anderer Inhalt) – Zuordnung nur über bild_id' : null;
}

// Blätter als MCP-Bildinhalt (JPEG). Wirft, wenn sharp fehlt oder scheitert – dann gibt es keinen Code.
async function kontrollInhalt(kacheln, titel) {
  const blaetter = await kb.kontaktabzug(kacheln, KONTROLLBILD);
  const inhalt = [];
  blaetter.forEach((b, i) => {
    inhalt.push(
      { type: 'text', text: `${titel}${blaetter.length > 1 ? ` (Blatt ${i + 1} von ${blaetter.length})` : ''}:` },
      { type: 'image', data: b.toString('base64'), mimeType: 'image/jpeg' }
    );
  });
  return { inhalt, blaetter: blaetter.length };
}

// --- Planung (rein, ohne WinMAX-Zugriff – testbar) ---

// Was mit den bisherigen Inhabern einer Rolle passiert, die neu vergeben wird.
// Liefert Schritte mit "phase": 'vorher' (Rolle entfernen – vor der Neuvergabe, damit bei einem Fehler höchstens
// kein Hauptbild bleibt, aber nie zwei) bzw. 'nachher' (löschen – erst nachdem die neue Rolle sicher vergeben ist).
function planeBisherige(dokumente, rollenNeu, ausgenommen, bisherige, belegt) {
  const betroffen = new Map(); // pfad -> { dok, rollen[] }
  for (const rolle of rollenNeu) {
    for (const d of dokumente) {
      if (ausgenommen.has(d.pfad) || !rollenVon(d).includes(rolle)) continue;
      const e = betroffen.get(d.pfad) || { dok: d, rollen: [] };
      e.rollen.push(rolle);
      betroffen.set(d.pfad, e);
    }
  }
  if (!betroffen.size) return [];
  if (!bisherige) {
    const liste = [...betroffen.values()].map((e) => `${e.dok.pfad} (${e.rollen.map((r) => ROLLEN[r].token).join(', ')})`).join('; ');
    throw new Error(`Die Rolle ist bereits vergeben: ${liste}. Bitte "bisherige" angeben: "rolle_entfernen" (Bild bleibt als normales Bild) oder "loeschen" (Bild wird gelöscht).`);
  }
  const schritte = [];
  for (const { dok, rollen } of betroffen.values()) {
    const weitere = rollenVon(dok).filter((r) => !rollen.includes(r));
    if (bisherige === 'loeschen') {
      if (!istBildDatei(dok)) throw new Error(`${dok.pfad} ist kein Bild – der Connector löscht nur Bilder; bitte "bisherige": "rolle_entfernen" wählen.`);
      if (weitere.length) {
        throw new Error(`${dok.pfad} hat zusätzlich die Rolle ${weitere.map((r) => ROLLEN[r].token).join(', ')} und kann deshalb nicht gelöscht werden – bitte "bisherige": "rolle_entfernen" wählen.`);
      }
      schritte.push({ art: 'loeschen', phase: 'nachher', dok, grund: `bisheriges ${rollen.map((r) => ROLLEN[r].token).join('/')}` });
    } else {
      const nach = eindeutigerName(pruefeZielname(ohneRollen(dok.datei, rollen), dok.pfad), dok.ordner, dokumente, belegt);
      belegt.add(`${dok.ordner}/${nach}`.toLowerCase());
      schritte.push({ art: 'umbenennen', phase: 'vorher', dok, nach, grund: `Rolle ${rollen.map((r) => ROLLEN[r].token).join('/')} entfernen (bisheriges Bild bleibt)` });
    }
  }
  return schritte;
}

// Reihenfolge: bisherige Rollen entfernen -> neue Rollen vergeben -> bisherige löschen -> Bilder ohne Rolle
function ordneSchritte(vergabe, bisherige, ohneRolle) {
  return [...bisherige.filter((s) => s.phase === 'vorher'), ...vergabe, ...bisherige.filter((s) => s.phase === 'nachher'), ...ohneRolle];
}

// Nach der Ausführung: jede Rolle sollte höchstens einmal vergeben sein, neu vergebene genau einmal
function rollenBefund(dokumente, vergebeneRollen) {
  const hinweise = [];
  for (const rolle of Object.keys(ROLLEN)) {
    const inhaber = dokumente.filter((d) => rollenVon(d).includes(rolle)).map((d) => d.pfad);
    if (inhaber.length > 1) hinweise.push(`ACHTUNG: ${ROLLEN[rolle].token} ist jetzt ${inhaber.length}-mal vergeben (${inhaber.join(', ')}) – bitte bereinigen.`);
    else if (!inhaber.length && vergebeneRollen.includes(rolle)) hinweise.push(`ACHTUNG: Die Rolle ${ROLLEN[rolle].token} ist jetzt nicht vergeben – bitte prüfen.`);
  }
  return hinweise;
}

// --- Ausführung: einzelne Schritte mit Prüfung ---

// Prüft eine geschriebene Datei. inListe: true/false = sicher bekannt, null = Liste nicht lesbar
async function pruefeDatei(artikelnr, ordner, datei, sha256) {
  let dokumente;
  try {
    dokumente = await ladeDokumente(artikelnr);
  } catch (e) {
    return { ok: false, inListe: null, grund: `Prüfung nicht möglich: ${e.message}` };
  }
  const d = dokumente.find((x) => x.ordner === ordner && x.datei === datei);
  if (!d) return { ok: false, inListe: false, grund: 'Datei nach dem Schreiben nicht in der Liste' };
  try {
    const inhalt = await winmax.xcrDatei(d.call);
    const ist = crypto.createHash('sha256').update(inhalt).digest('hex');
    return ist === sha256 ? { ok: true, inListe: true } : { ok: false, inListe: true, grund: 'Inhalt der gespeicherten Datei weicht ab' };
  } catch (e) {
    return { ok: false, inListe: true, grund: `Inhalt nicht prüfbar: ${e.message}` };
  }
}

// Gibt es die Zieldatei schon? (WinMAX würde sie ohne Rückfrage überschreiben.) Fehlt sie, antwortet WinMAX mit [{"ERROR":…}].
async function zielVorhanden(artikelnr, ordner, datei) {
  const call = [artikelnr, ordner, datei].filter(Boolean).join('_^_');
  const inhalt = await winmax.xcrDatei(call, MAX_BILD_BYTES * 4);
  const anfang = inhalt.subarray(0, 64).toString('latin1').trimStart();
  return !(inhalt.length === 0 || anfang.startsWith('[{"ERROR"'));
}

async function hochladenUndPruefen(artikelnr, ordner, datei, daten, sha256) {
  pruefeSchreibziel(ordner, datei);
  if (await zielVorhanden(artikelnr, ordner, datei)) {
    return { ok: false, veraendert: false, inListe: true, grund: `Zieldatei ${ordner ? `${ordner}/` : ''}${datei} existiert bereits – nicht überschrieben` };
  }
  let fehler = null;
  let sperre = false;
  try {
    await winmax.xcrDokumentHochladen(artikelnr, { FileName: datei, FileDir: ordner, FileContent: daten.toString('base64') });
  } catch (e) {
    fehler = e.message;
    sperre = e instanceof winmax.SperrVerdacht;
  }
  // Auch nach einem Fehler prüfen: WinMAX schreibt die Datei vor der Protokoll-/Datumsbuchung
  const p = await pruefeDatei(artikelnr, ordner, datei, sha256);
  return {
    ok: p.ok,
    sperre,
    inListe: p.inListe,
    veraendert: p.inListe !== false, // null = unklar -> vorsichtshalber als verändert werten
    grund: [fehler && `WinMAX: ${fehler}`, !p.ok && p.grund].filter(Boolean).join(' | ') || undefined,
  };
}

async function loeschenUndPruefen(artikelnr, dok) {
  let fehler = null;
  let sperre = false;
  try {
    await winmax.xcrDokumentLoeschen(dok.call);
  } catch (e) {
    fehler = e.message;
    sperre = e instanceof winmax.SperrVerdacht;
  }
  let weg = null;
  try {
    weg = !(await ladeDokumente(artikelnr)).some((x) => x.call === dok.call);
  } catch (e) {
    fehler = [fehler, `Prüfung nicht möglich: ${e.message}`].filter(Boolean).join(' | ');
  }
  return {
    ok: weg === true,
    sperre,
    veraendert: weg !== false,
    grund: [fehler && `WinMAX: ${fehler}`, weg === false && 'Datei ist noch vorhanden'].filter(Boolean).join(' | ') || undefined,
  };
}

async function fuehreSchrittAus(artikelnr, s) {
  if (s.art === 'hochladen') {
    const ziel = `${s.ordner ? `${s.ordner}/` : ''}${s.datei}`;
    // Hochgeladene Bilder erst jetzt von der Platte lesen (nie gesammelt im Speicher), Prüfsumme wie in der Vorschau
    let daten = s.daten;
    if (!daten) {
      try {
        daten = await ladeUploadDaten(s);
      } catch (e) {
        return { ok: false, veraendert: false, inListe: false, grund: e.message, text: `${ziel} nicht angelegt` };
      }
    }
    const r = await hochladenUndPruefen(artikelnr, s.ordner, s.datei, daten, s.sha256);
    return { ...r, text: r.ok ? `${ziel} angelegt` : r.inListe === false ? `${ziel} nicht angelegt` : `${ziel}: Ergebnis unklar – bitte mit artikel_bilder prüfen` };
  }
  if (s.art === 'loeschen') {
    const r = await loeschenUndPruefen(artikelnr, s.dok);
    return { ...r, text: r.ok ? `${s.dok.pfad} gelöscht` : `${s.dok.pfad} nicht (sicher) gelöscht` };
  }
  // umbenennen: lesen, unter neuem Namen anlegen, prüfen, Original löschen
  const ziel = `${s.dok.ordner ? `${s.dok.ordner}/` : ''}${s.nach}`;
  const daten = await winmax.xcrDatei(s.dok.call);
  if (daten.length !== s.dok.groesse) return { ok: false, veraendert: false, grund: `Datei ${s.dok.pfad} konnte nicht vollständig gelesen werden`, text: `${s.dok.pfad} → ${ziel}: nichts geändert` };
  const sha = crypto.createHash('sha256').update(daten).digest('hex');
  const neu = await hochladenUndPruefen(artikelnr, s.dok.ordner, s.nach, daten, sha);
  if (!neu.ok) {
    return {
      ...neu,
      text: neu.inListe === false || neu.veraendert === false
        ? `${s.dok.pfad} → ${ziel}: Kopie nicht angelegt, Original unverändert`
        : `${s.dok.pfad} → ${ziel}: Kopie evtl. angelegt, aber nicht bestätigt – Original unverändert, bitte prüfen`,
    };
  }
  // Original auch bei Sperre noch löschen, damit das Bild nicht doppelt liegen bleibt
  const alt = await loeschenUndPruefen(artikelnr, s.dok);
  if (!alt.ok) return { ...alt, veraendert: true, sperre: neu.sperre || alt.sperre, text: `${s.dok.pfad} → ${ziel}: neu angelegt, aber Original NICHT (sicher) gelöscht – Bild liegt evtl. doppelt vor` };
  return { ok: true, veraendert: true, sperre: neu.sperre || alt.sperre, text: `${s.dok.pfad} → ${ziel}`, pruefsumme: sha.slice(0, 16) };
}

// Schritte für Vorschau/Prüfsumme ohne Bilddaten
function schrittAnzeige(s, i) {
  if (s.art === 'hochladen') {
    return {
      schritt: i + 1, art: 'hochladen', ziel: `${s.ordner ? `${s.ordner}/` : ''}${s.datei}`, rolle: s.rolle ? ROLLEN[s.rolle].text : 'keine (normales Bild)',
      quelle: s.quelle, bild: bildText(s.info), winmax: s.aufbereitung ? s.aufbereitung.text : undefined, pruefsumme: s.sha256.slice(0, 16),
    };
  }
  if (s.art === 'umbenennen') return { schritt: i + 1, art: 'umbenennen', von: s.dok.pfad, nach: `${s.dok.ordner ? `${s.dok.ordner}/` : ''}${s.nach}`, grund: s.grund };
  return { schritt: i + 1, art: 'löschen (unwiderruflich)', datei: s.dok.pfad, grund: s.grund };
}

function anzeigbar(daten) {
  const typ = erkenneTyp(daten);
  if (typ !== 'jpg' && typ !== 'png') return null;
  const m = typ === 'png' ? pngMasse(daten) : jpgMasse(daten);
  if (!m || Math.max(m.breite, m.hoehe) > MAX_ANZEIGE_KANTE_PX) return null;
  return { type: 'image', data: daten.toString('base64'), mimeType: MIME[typ] };
}

async function anzeigeBild(artikelnr, dok) {
  if (!istBild(dok) || dok.groesse > MAX_ANZEIGE_BYTES) return null;
  try {
    return anzeigbar(await winmax.xcrDatei(dok.call, MAX_ANZEIGE_BYTES));
  } catch {
    return null;
  }
}

function registerBildTools(server, { userId }) {
  server.registerTool(
    'artikel_bilder',
    {
      title: 'Bilder eines Artikels anzeigen',
      description:
        'Listet die Bilder und Dokumente eines WinMAX-Artikels (Dokumentenablage: Ordner WebShop und Hauptordner) mit ihren Rollen. Die Rolle steckt im Dateinamen: "Hauptbild_…" = Bildvorschau in WinMAX und Hauptbild im Webshop (nur im Ordner WebShop), "Preisschildbild_…", "Energielabel_…". Mit "anzeigen" (bis zu 4 Dateien, je max. 1 MB) werden Bilder zum Ansehen mitgeliefert. Ändert nichts.',
      inputSchema: {
        artikelnr: z.string().describe('WinMAX-Artikelnummer'),
        anzeigen: z.array(z.string()).max(MAX_ANZEIGEN).optional().describe('Dateien, die als Bild mitgeliefert werden sollen (Name oder Ordner/Name)'),
      },
    },
    async ({ artikelnr, anzeigen }) => {
      let nr;
      try {
        nr = pruefeArtikelnr(artikelnr);
      } catch (e) {
        return asError(e.message);
      }
      const artikel = await winmax.xcrArtikel(nr);
      if (!artikel) return asError(`Artikel ${nr} nicht gefunden.`);
      const dokumente = await ladeDokumente(nr);
      const zuRolle = (r) => dokumente.filter((d) => rollenVon(d).includes(r)).map((d) => d.pfad);
      const hinweise = [];
      const haupt = zuRolle('hauptbild');
      if (!haupt.length) hinweise.push(dokumente.some(istBild) ? 'Kein Hauptbild festgelegt – die Bildvorschau in WinMAX bleibt leer bzw. der Webshop hat kein Hauptbild.' : 'Keine Bilder vorhanden.');
      if (haupt.length > 1) hinweise.push(`Mehrere Hauptbilder (${haupt.join(', ')}) – es sollte genau eines geben.`);
      const falscherOrdner = dokumente.filter((d) => zerlegeName(d.datei).rollen.length > rollenVon(d).length).map((d) => d.pfad);
      if (falscherOrdner.length) hinweise.push(`Rollen-Präfix in einem Ordner, in dem WinMAX es nicht auswertet: ${falscherOrdner.join(', ')}`);
      const nichtUnterstuetzt = dokumente.filter((d) => istBildDatei(d) && !istBild(d)).map((d) => d.pfad);
      if (nichtUnterstuetzt.length) hinweise.push(`Bildformate außer JPG/PNG: ${nichtUnterstuetzt.join(', ')}`);

      const inhalt = [{
        type: 'text',
        text: JSON.stringify({
          artikelnr: nr,
          bezeichnung: [artikel.A1_BEZEICHNUNG, artikel.A1_MODELL].filter(Boolean).join(' '),
          webshop: String(artikel.A1_WEBSPERRE || '').trim() === '1' ? 'ja (Bilder im Ordner WebShop gehen an den Webshop)' : 'nein',
          hauptbild: haupt[0] || null,
          preisschildbild: zuRolle('preisschildbild')[0] || null,
          energielabel: zuRolle('energielabel')[0] || null,
          dateien: dokumente.map(kurzDokument),
          hinweise: hinweise.length ? hinweise : undefined,
        }, null, 2),
      }];
      for (const angabe of anzeigen || []) {
        let dok;
        try {
          dok = findeDokument(dokumente, angabe);
        } catch (e) {
          inhalt.push({ type: 'text', text: e.message });
          continue;
        }
        const bild = await anzeigeBild(nr, dok);
        inhalt.push(bild ? { type: 'text', text: `Bild ${dok.pfad}:` } : { type: 'text', text: `${dok.pfad}: kann nicht angezeigt werden (kein JPG/PNG oder größer als 1 MB).` });
        if (bild) inhalt.push(bild);
      }
      return { content: inhalt };
    }
  );

  server.registerTool(
    'artikel_bild_aendern_vorschau',
    {
      title: 'Bildänderung vorbereiten (Vorschau)',
      description:
        `Erster Schritt jeder Bildänderung an einem WinMAX-Artikel. Aktionen: "hochladen" (bis zu ${MAX_BILDER} Bilder per https-URL, aus einem anderen Artikel oder hochgeladen über bilder_upload_anfordern, optional mit Rolle), "rolle_setzen" / "rolle_entfernen" (vorhandenes Bild z. B. zum Hauptbild machen – technisch: neu anlegen unter neuem Namen, altes löschen), "loeschen" (unwiderruflich). Rollen: hauptbild (Bildvorschau in WinMAX + Webshop-Hauptbild, nur Ordner WebShop), preisschildbild, energielabel – je Artikel genau ein Bild pro Rolle. Hat schon ein Bild die Rolle, muss "bisherige" festlegen, was damit passiert. Nur JPG/PNG (Original bis ${MAX_ORIGINAL_BYTES / 1048576} MB), nur öffentliche https-Adressen. ${AUFBEREITUNG_TEXT} Bilder, die der Benutzer in den Chat lädt, können NICHT übergeben werden: Dateien beim Benutzer über bilder_upload_anfordern hochladen und hier mit "vonUpload" (bild_id) angeben – für viele Artikel bilder_stapel_vorschau verwenden. Zur Kontrolle mitgeliefert werden Bilder aus URL/Artikel bis 1 MB (WinMAX-Fassung, höchstens ${MAX_ANZEIGEN}); größere sieht niemand – das steht dann in den Hinweisen, und der Inhalt muss über die Quelle geprüft werden (z. B. ob es ein Freisteller und kein Raumbild ist). Hochgeladene Bilder kommen immer als Kontrollbild (Kontaktabzug). Es wird noch NICHTS geändert; Danach zeigst du dem Benutzer die Vorschau und rufst im selben Zug artikel_bild_aendern mit dem Code auf: claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis, das ist seine Bestätigung – frage NICHT zusätzlich im Chat. Erst klären statt ausführen, wenn die Vorschau Fehler oder offene Rückfragen enthält (RÜCKFRAGE, Entscheidung nötig) oder der Benutzer nur eine Vorschau sehen wollte.`,
      inputSchema: {
        artikelnr: z.string().describe('WinMAX-Artikelnummer'),
        aktion: z.enum(['hochladen', 'rolle_setzen', 'rolle_entfernen', 'loeschen']),
        bilder: z.array(z.strictObject({
          url: z.string().optional().describe('https-Adresse des Bildes (direkt die Bilddatei, keine Webseite)'),
          vonArtikel: z.string().optional().describe('Alternativ: Bild aus diesem WinMAX-Artikel übernehmen …'),
          vonDatei: z.string().optional().describe('… und zwar diese Datei (Name oder Ordner/Name wie in artikel_bilder)'),
          vonUpload: z.string().optional().describe('Alternativ: bild_id eines über bilder_upload_anfordern hochgeladenen Bildes (aus bilder_liste)'),
          rolle: z.enum(['hauptbild', 'preisschildbild', 'energielabel']).optional(),
          dateiname: z.string().optional().describe('Gewünschter Dateiname ohne Rolle/Endung; Standard: Bezeichnung, Modell und Artikelnummer'),
          ordner: z.enum(['WebShop', 'Hauptordner']).optional().describe('Standard WebShop (Hauptbild immer WebShop)'),
        })).min(1).max(MAX_BILDER).optional().describe('Nur bei aktion "hochladen"'),
        datei: z.string().optional().describe('Bei rolle_setzen / rolle_entfernen / loeschen: vorhandene Datei (Name oder Ordner/Name)'),
        rolle: z.enum(['hauptbild', 'preisschildbild', 'energielabel']).optional().describe('Bei rolle_setzen / rolle_entfernen'),
        bisherige: z.enum(['rolle_entfernen', 'loeschen']).optional()
          .describe('Falls die Rolle schon vergeben ist: bisheriges Bild behält das Bild ohne Rolle ("rolle_entfernen") oder wird gelöscht ("loeschen")'),
      },
    },
    async ({ artikelnr, aktion, bilder, datei, rolle, bisherige }, extra) => {
      aufraeumen();
      const signal = extra && extra.signal;
      const frist = Date.now() + VORSCHAU_FRIST_MS;
      try {
        const nr = pruefeArtikelnr(artikelnr);
        const artikel = await winmax.xcrArtikel(nr);
        if (!artikel) return asError(`Artikel ${nr} nicht gefunden.`);
        const dokumente = await ladeDokumente(nr);
        const belegt = new Set();
        let schritte = [];
        const hinweise = [];
        const anzeigen = [];
        const kacheln = []; // Kontrollbild der hochgeladenen Bilder
        const vergebeneRollen = [];
        const protokoll = (eintrag) => protokolliereLeise({ zeit: new Date().toISOString(), login: userId, aktion: 'bild_download', artikelnr: nr, ...eintrag });

        if (aktion === 'hochladen') {
          if (!bilder || !bilder.length) return asError('Bei "hochladen" bitte "bilder" angeben.');
          if (datei || rolle) return asError('"datei"/"rolle" gehören zu rolle_setzen/rolle_entfernen/loeschen – beim Hochladen die Rolle je Bild angeben.');
          const rollenNeu = bilder.map((b) => b.rolle).filter(Boolean);
          const doppelt = rollenNeu.filter((r, i) => rollenNeu.indexOf(r) !== i);
          if (doppelt.length) return asError(`Rolle mehrfach vergeben: ${[...new Set(doppelt)].join(', ')} – je Artikel nur ein Bild pro Rolle.`);
          const standardBasis = dateiBasis([artikel.A1_BEZEICHNUNG, artikel.A1_MODELL, nr].filter(Boolean).join(' ')) || nr;
          if (!bisherige) planeBisherige(dokumente, rollenNeu, new Set(), undefined, new Set()); // Rückfrage vor dem Download

          const mitRolleSchritte = [];
          const ohneRolleSchritte = [];
          for (const [i, b] of bilder.entries()) {
            const nrText = `Bild ${i + 1}`;
            if ([b.url, b.vonArtikel || b.vonDatei, b.vonUpload].filter(Boolean).length !== 1) {
              throw new Error(`${nrText}: genau eine Quelle angeben – "url", "vonArtikel"+"vonDatei" oder "vonUpload".`);
            }
            const ordner = ORDNER[b.ordner || 'WebShop'];
            if (b.rolle && !ROLLEN[b.rolle].ordner.includes(ordner)) throw new Error(`${nrText}: Die Rolle ${ROLLEN[b.rolle].token} wertet WinMAX nur im Ordner WebShop aus.`);
            let daten;
            let quelle;
            let upload = null;
            let wm; // WinMAX-Fassung (nur sie wird geplant, gezeigt und geschrieben)
            if (b.vonUpload) {
              // WinMAX-Fassung des hochgeladenen Originals (bildUploads legt sie neben dem Original ab, Prüfsumme geprüft);
              // gespeichert werden nur bild_id, Prüfsumme und Größe
              upload = uploadAngaben(b.vonUpload, userId);
              wm = await winmaxVonUpload(upload, userId, { mitDaten: true });
              daten = wm.daten;
              quelle = `Upload ${upload.id} (${upload.dateiname})`;
            } else {
              if (b.url) {
                const geladen = await holeBild(b.url, { frist, signal, protokoll }).catch((e) => { throw new Error(`${nrText}: ${e.message}`); });
                daten = geladen.daten;
                quelle = geladen.url;
              } else {
                if (!b.vonArtikel || !b.vonDatei) throw new Error(`${nrText}: "vonArtikel" und "vonDatei" gehören zusammen.`);
                const von = pruefeArtikelnr(b.vonArtikel);
                const dok = findeDokument(von === nr ? dokumente : await ladeDokumente(von), b.vonDatei);
                if (!istBild(dok)) throw new Error(`${nrText}: ${dok.pfad} ist kein JPG/PNG.`);
                if (dok.groesse > MAX_ORIGINAL_BYTES) throw new Error(`${nrText}: ${dok.pfad} ist größer als ${MAX_ORIGINAL_BYTES / 1048576} MB.`);
                daten = await winmax.xcrDatei(dok.call, MAX_ORIGINAL_BYTES);
                if (daten.length !== dok.groesse) throw new Error(`${nrText}: ${dok.pfad} konnte nicht vollständig gelesen werden.`);
                quelle = `WinMAX-Artikel ${von}: ${dok.pfad}`;
              }
              try {
                analysiereBild(daten); // Original: Typ, Vollständigkeit, Pixelgrenzen – vor sharp
              } catch (e) {
                throw new Error(`${nrText}: ${e.message}`);
              }
              wm = await winmaxVonDaten(daten, nrText);
              daten = wm.daten; // ab hier nur noch die WinMAX-Fassung im Speicher
            }
            let info;
            try {
              info = upload ? infoAusWinmax(wm) : analysiereBild(daten);
            } catch (e) {
              throw new Error(`${nrText}: ${e.message}`);
            }
            const aufbereitung = aufbereitungVon(wm);
            const basis = b.dateiname ? dateiBasis(b.dateiname) : standardBasis;
            if (!basis) throw new Error(`${nrText}: Dateiname "${b.dateiname}" ergibt keinen gültigen Namen.`);
            let name = `${b.rolle ? `${ROLLEN[b.rolle].token}_` : ''}${basis}.${info.typ}`;
            name = eindeutigerName(name, ordner, dokumente, belegt);
            if (!SICHERER_NEUER_NAME.test(name)) throw new Error(`${nrText}: unzulässiger Dateiname ${name}`);
            belegt.add(`${ordner}/${name}`.toLowerCase());
            // Gespeichert wird die WinMAX-Fassung: bei Uploads nur bild_id, Prüfsumme und Größe, sonst ihre Bytes
            const schritt = upload
              ? { art: 'hochladen', ordner, datei: name, rolle: b.rolle, upload: { id: upload.id, login: userId }, sha256: info.sha256, info, quelle, aufbereitung }
              : { art: 'hochladen', ordner, datei: name, rolle: b.rolle, daten, sha256: info.sha256, info, quelle, aufbereitung };
            (b.rolle ? mitRolleSchritte : ohneRolleSchritte).push(schritt);
            if (b.rolle) vergebeneRollen.push(b.rolle);
            hinweise.push(...info.hinweise.map((h) => `${nrText}: ${h}`));
            if (upload) {
              // Kontrollbild ist Pflicht: verkleinerte Kachel der WinMAX-Fassung (nach EXIF schon gerade gedreht)
              const klein = Math.max(info.breite, info.hoehe) < bu.MIN_KANTE_PX;
              const doppelt = nameDoppelt(upload, userId);
              if (doppelt && !info.hinweise.includes(doppelt)) hinweise.push(`${nrText}: ${doppelt}`);
              const zeilen = kachelZeilen(nr, artikel, `${nrText} ${b.rolle ? ROLLEN[b.rolle].token : 'ohne Rolle'}`, neuKachelUnten(artikel, { klein, nameDoppelt: !!doppelt }));
              kacheln.push(await kontrollKachel(daten, zeilen, { hervorheben: klein || !!doppelt }));
              daten = null;
            } else if (daten.length <= MAX_ANZEIGE_BYTES && anzeigen.length < MAX_ANZEIGEN && Math.max(info.breite, info.hoehe) <= MAX_ANZEIGE_KANTE_PX) {
              anzeigen.push({ titel: `${nrText} (${name})`, bild: { type: 'image', data: daten.toString('base64'), mimeType: info.mime } });
            } else {
              const grund = daten.length > MAX_ANZEIGE_BYTES ? 'größer als 1 MB' : anzeigen.length >= MAX_ANZEIGEN ? `mehr als ${MAX_ANZEIGEN} Bilder` : 'zu groß in Pixeln';
              hinweise.push(`${nrText} (${name}) wird nicht mitgeliefert (${grund}) – Inhalt nicht gesehen, bitte über die Quelle prüfen.`);
            }
          }
          schritte = ordneSchritte(mitRolleSchritte, planeBisherige(dokumente, rollenNeu, new Set(), bisherige, belegt), ohneRolleSchritte);
        } else {
          if (bilder && bilder.length) return asError('"bilder" gehört nur zur Aktion "hochladen".');
          const dok = findeDokument(dokumente, datei);
          if (aktion === 'loeschen') {
            if (!istBildDatei(dok)) throw new Error(`${dok.pfad} ist kein Bild – der Connector löscht nur Bilder.`);
            if (rolle || bisherige) throw new Error('"rolle"/"bisherige" passen nicht zu "loeschen".');
            const rollen = rollenVon(dok);
            schritte.push({ art: 'loeschen', dok, grund: 'auf Wunsch' });
            if (rollen.includes('hauptbild')) hinweise.push('Das ist das Hauptbild – danach hat der Artikel kein Hauptbild mehr (Bildvorschau leer).');
            if (rollen.length && !rollen.includes('hauptbild')) hinweise.push(`Das Bild ist ${rollen.map((r) => ROLLEN[r].token).join('/')}.`);
          } else {
            if (!rolle) throw new Error('Bitte "rolle" angeben.');
            if (!istBild(dok)) throw new Error(`${dok.pfad} ist kein JPG/PNG.`);
            // Geschrieben wird nur in WebShop und den Hauptordner (Ordnername geht im WinMAX-PHP in einen Shell-Befehl)
            if (!SCHREIBORDNER.includes(dok.ordner)) {
              throw new Error(`${dok.pfad} liegt nicht im Ordner WebShop oder im Hauptordner – dort ändert der Connector nichts. Tipp: mit "hochladen" (vonArtikel=${nr}, vonDatei=${dok.pfad}) in den Ordner WebShop kopieren.`);
            }
            if (aktion === 'rolle_setzen') {
              if (!ROLLEN[rolle].ordner.includes(dok.ordner)) {
                throw new Error(`Die Rolle ${ROLLEN[rolle].token} wertet WinMAX nur im Ordner WebShop aus; ${dok.pfad} liegt woanders. Tipp: mit "hochladen" und vonArtikel=${nr}, vonDatei=${dok.pfad} als ${rolle} in den Ordner WebShop kopieren.`);
              }
              if (rollenVon(dok).includes(rolle)) throw new Error(`${dok.pfad} ist bereits ${ROLLEN[rolle].token}.`);
              const nach = eindeutigerName(pruefeZielname(mitRolle(dok.datei, rolle), dok.pfad), dok.ordner, dokumente, belegt);
              belegt.add(`${dok.ordner}/${nach}`.toLowerCase());
              vergebeneRollen.push(rolle);
              schritte = ordneSchritte(
                [{ art: 'umbenennen', dok, nach, grund: `wird ${ROLLEN[rolle].token}` }],
                planeBisherige(dokumente, [rolle], new Set([dok.pfad]), bisherige, belegt),
                []
              );
            } else {
              if (bisherige) throw new Error('"bisherige" passt nicht zu "rolle_entfernen".');
              if (!zerlegeName(dok.datei).rollen.includes(rolle)) throw new Error(`${dok.pfad} hat die Rolle ${ROLLEN[rolle].token} nicht.`);
              const nach = eindeutigerName(pruefeZielname(ohneRollen(dok.datei, [rolle]), dok.pfad), dok.ordner, dokumente, belegt);
              schritte.push({ art: 'umbenennen', dok, nach, grund: `Rolle ${ROLLEN[rolle].token} entfernen` });
              if (rolle === 'hauptbild') hinweise.push('Danach hat der Artikel kein Hauptbild mehr (Bildvorschau leer), bis ein anderes Bild Hauptbild wird.');
            }
          }
          const bild = await anzeigeBild(nr, dok);
          if (bild) anzeigen.push({ titel: `Betroffenes Bild ${dok.pfad}`, bild });
          else if (istBildDatei(dok)) hinweise.push(`${dok.pfad} wird nicht mitgeliefert (größer als 1 MB, zu groß in Pixeln oder kein JPG/PNG).`);
        }

        if (String(artikel.A1_WEBSPERRE || '').trim() === '1' && schritte.some((s) => (s.ordner || (s.dok && s.dok.ordner)) === 'WebShop')) {
          hinweise.push('Der Artikel ist für den Webshop freigegeben: Bilder im Ordner WebShop gibt die WinMAX-Schnittstelle an den Webshop weiter.');
        }
        if (signal && signal.aborted) return asError('Vorschau abgebrochen – nichts vorbereitet.');
        // Kontrollbild vor dem Code: Scheitert es, gibt es keinen Code (Pflicht für hochgeladene Bilder)
        const kontrolle = kacheln.length ? await kontrollInhalt(kacheln, 'Kontrollbild der hochgeladenen Bilder') : { inhalt: [] };

        const code = crypto.randomBytes(4).toString('hex').toUpperCase();
        speichereVorschau(code, {
          typ: 'bild', userId, artikelnr: nr, aktion, ablauf: Date.now() + VORSCHAU_TTL_MS, schritte, vergebeneRollen, stand: standDerAblage(dokumente),
        });
        const text = {
          status: 'VORSCHAU – noch nichts geändert. Weiter siehe naechster_schritt.',
          bestaetigungscode: code,
          naechster_schritt: naechsterSchritt('artikel_bild_aendern', code),
          gueltig_bis: new Date(Date.now() + VORSCHAU_TTL_MS).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }),
          artikel: { artikelnr: nr, bezeichnung: [artikel.A1_BEZEICHNUNG, artikel.A1_MODELL].filter(Boolean).join(' '), ausfuehrung_1: aus1Von(artikel) || undefined },
          schritte: schritte.map(schrittAnzeige),
          hinweise: hinweise.length ? hinweise : undefined,
          hinweis_winmax: HINWEIS_WINMAX,
        };
        const inhalt = [{ type: 'text', text: JSON.stringify(text, null, 2) }];
        for (const a of anzeigen) inhalt.push({ type: 'text', text: `${a.titel}:` }, a.bild);
        inhalt.push(...kontrolle.inhalt);
        return { content: inhalt };
      } catch (e) {
        if (e.message === kb.FEHLER_SHARP) return asError(`FEHLER – ${FEHLER_AUFBEREITUNG}`);
        return asError(`FEHLER – nichts vorbereitet: ${e.message}`);
      }
    }
  );

  server.registerTool(
    'bilder_stapel_vorschau',
    {
      title: 'Hochgeladene Bilder an viele Artikel hängen (Vorschau)',
      description:
        `Bereitet das Anhängen hochgeladener Bilder (bilder_upload_anfordern, bild_id aus bilder_liste) an bis zu ${MAX_STAPEL_ARTIKEL} WinMAX-Artikel vor. Bilder AUSDRÜCKLICH je WinMAX-Artikelnummer zuordnen: EAN oder Lieferanten-Artikelnummern vorher mit artikel_suchen auflösen, NIE raten – bleibt eine Zuordnung unklar, den Artikel weglassen und beim Benutzer nachfragen. Dieselbe Datei unter mehreren Namen hat EINE bild_id (bilder_liste: weitere_namen). Höchstens ${MAX_STAPEL_ARTIKEL} Artikel je Aufruf (je bis ${MAX_BILDER} Bilder); bei mehr Artikeln nach der Ausführung mit den nächsten ${MAX_STAPEL_ARTIKEL} erneut aufrufen. Rollen: hauptbild (Bildvorschau in WinMAX + Webshop-Hauptbild), preisschildbild, energielabel – je Artikel höchstens ein Bild pro Rolle. Hat der Artikel die Rolle schon, verliert das bisherige Bild nur die Rolle (es bleibt erhalten, im Stapel wird nie gelöscht). Alle Bilder gehen in den Ordner WebShop, Dateiname standardmäßig aus Bezeichnung, Modell und Artikelnummer. ${AUFBEREITUNG_TEXT} Summen unter "groessen". Artikel mit Fehlern (bild_id unbekannt/fremd, Bild auch aufbereitet über ${MAX_BILD_BYTES / 1048576} MB, dasselbe Bild doppelt, Rolle doppelt, Artikel nicht lesbar) stehen unter nicht_uebernommen und sind NICHT im Code – die übrigen bekommen trotzdem einen. Ein Bild, das schon gleich am Artikel liegt (aufbereitet oder als Original), wird übersprungen. Unter ${bu.MIN_KANTE_PX} px oder Dateiname auch bei einem anderen hochgeladenen Bild mit anderem Inhalt: auffaellig (rot umrandet); per EXIF gedrehte Bilder werden für WinMAX gerade gedreht (nur Hinweis). Liefert Kontrollbilder (Kontaktabzug: jedes neue Bild mit Artikelnummer, Rolle, Bezeichnung/Modell und Ausführung 1 (Farbe) – Pixelmaße und ungekürzte Ausführung 1 stehen unter artikel; das bisherige Hauptbild klein als "bisher"). Es wird noch NICHTS geändert. Danach Kontrollbilder, auffaellig und nicht_uebernommen dem Benutzer zeigen und im selben Zug artikel_bild_aendern mit dem Code aufrufen: claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis, das ist seine Bestätigung – frage NICHT zusätzlich im Chat. Erst klären, wenn auffaellig etwas enthält, das der Benutzer entscheiden muss, oder ein Bild sichtbar nicht zum Artikel passt.`,
      inputSchema: {
        zuordnungen: z.array(z.strictObject({
          artikelnr: z.string().describe('WinMAX-Artikelnummer (keine EAN, keine Lieferanten-Artikelnummer)'),
          bilder: z.array(z.strictObject({
            bild_id: z.string().describe('bild_id aus bilder_liste bzw. aus der Antwort des Uploads'),
            rolle: z.enum(['hauptbild', 'preisschildbild', 'energielabel']).optional(),
            dateiname: z.string().optional().describe('Gewünschter Dateiname in WinMAX ohne Rolle/Endung; Standard: Bezeichnung, Modell und Artikelnummer'),
          })).min(1).max(MAX_BILDER),
        })).min(1).max(MAX_STAPEL_ARTIKEL),
        bisherige: z.enum(['rolle_entfernen']).optional()
          .describe('Bisheriger Inhaber einer neu vergebenen Rolle: verliert nur die Rolle (Standard und einzige Möglichkeit – im Stapel wird nie gelöscht)'),
        mehrfach_erlaubt: z.array(z.string()).max(50).optional()
          .describe('Nur nach Rückfrage beim Benutzer: bild_ids, die bewusst an mehrere Artikel dieses Aufrufs gehen (z. B. dasselbe Foto für Größen- oder Farbvarianten). Sonst gilt dasselbe Bild an mehreren Artikeln als Fehler.'),
      },
    },
    async (eingabe, extra) => {
      try {
        return await baueStapelVorschau(eingabe, { userId, signal: extra && extra.signal });
      } catch (e) {
        return asError(`FEHLER – nichts vorbereitet, kein Code: ${e.message}`);
      }
    }
  );

  server.registerTool(
    'artikel_bild_aendern',
    {
      title: 'Bildänderung ausführen',
      description: 'Führt eine mit artikel_bild_aendern_vorschau (ein Artikel) oder bilder_stapel_vorschau (bis zu 20 Artikel) erstellte und vom Benutzer ausdrücklich bestätigte Bildänderung aus. Vorher wird je Artikel geprüft, ob sich seine Bilder seit der Vorschau geändert haben; geschrieben wird die in der Vorschau gezeigte, für WinMAX aufbereitete Fassung – bei hochgeladenen Bildern unmittelbar vor dem Schreiben gegen ihre Prüfsumme geprüft. Jeder Schritt wird nach dem Schreiben geprüft (Inhalt per Prüfsumme); schlägt einer fehl oder ist der Artikel in WinMAX geöffnet, werden die folgenden nicht ausgeführt – im Stapel hält der Lauf beim ersten Artikel mit Problem an, die restlichen werden nicht ausgeführt und genannt. Jede Ausführung bekommt eine Vorgangs-ID (Rücknahme mit ruecknahme_vorschau, auch nur für einzelne Artikel eines Stapels; gelöschte Bilder lassen sich nicht zurückholen). Aufrufen, sobald die Vorschau gezeigt wurde: Die Rückfrage von claude.ai vor diesem Werkzeug ist die Bestätigung des Benutzers (nicht zusätzlich im Chat fragen). Lehnt der Benutzer dort ab, nichts tun und nachfragen. Nie ohne vorher gezeigte Vorschau aufrufen. Meldet das Ergebnis "fortsetzen" (Zeitbudget erreicht), denselben Code erneut aufrufen – der Inhalt ist schon bestätigt.',
      inputSchema: { bestaetigungscode: z.string().describe('Code aus artikel_bild_aendern_vorschau oder bilder_stapel_vorschau') },
    },
    async ({ bestaetigungscode }, extra) => {
      aufraeumen();
      if (!winmax.hasWriteAccess()) return asError('Schreibzugang nicht eingerichtet (WINMAX_WRITE_USER/WINMAX_WRITE_PASS fehlen).');
      const code = String(bestaetigungscode).trim().toUpperCase();
      const v = vorschauen.get(code);
      if (!v) return asError('Bestätigungscode unbekannt oder abgelaufen (15 Minuten). Bitte neue Vorschau erstellen.');
      if (v.userId !== userId) return asError('Dieser Bestätigungscode gehört zu einem anderen Login.');
      if (v.typ === 'bild_stapel') return fuehreStapelAus(code, v, { userId, signal: extra && extra.signal });
      if (v.typ !== 'bild') return asError('Dieser Code gehört nicht zu einer Bildänderung.');
      vorschauen.delete(code);
      let haengend;
      try {
        haengend = offeneSperren([v.artikelnr]).get(String(v.artikelnr));
      } catch (e) {
        vorschauen.set(code, v);
        return asError(`Das Änderungsprotokoll ist nicht lesbar (${e.message}) – es wurde NICHTS geändert.`);
      }
      if (haengend) {
        const { intern } = require('./artikelTools');
        if (!intern.haengendAngekommen(haengend, await winmax.xcrArtikel(v.artikelnr).catch(() => null))) return asError(`Nichts geändert: ${sperreText(haengend)}`);
      }
      const vorgang = neueVorgangsId();
      try {
        starteVorgang({ vorgang, login: userId, typ: `bild_${v.aktion}`, artikel: [v.artikelnr], anzahl: v.schritte.length, schritte: v.schritte.map(schrittAnzeige) });
      } catch (e) {
        vorschauen.set(code, v);
        return asError(`Das Änderungsprotokoll ist nicht schreibbar (${e.message}) – es wurde NICHTS geändert. Bitte den Administrator informieren.`);
      }
      let r;
      try {
        r = await fuehreBildAus(v, { userId, vorgang });
      } finally {
        beendeVorgang({ vorgang, login: userId, typ: `bild_${v.aktion}`, status: r && !r.fehler ? r.status : 'nicht ausgeführt', erledigt: 1 });
      }
      if (r.fehler) return asError(r.fehler);
      return { content: [{ type: 'text', text: JSON.stringify({ vorgang, ...r.ausgabe }, null, 2) }] };
    }
  );
}

// Bestätigte Bildschritte eines Artikels ausführen (Bildänderung, Stapel und Rücknahme). Liefert
// { fehler } (nichts ausgeführt), { unberuehrt, anhalten } (Stapel: Zeitbudget nach dem Warten auf die Sperre verbraucht)
// oder { ausgabe, status, gesperrt, fehlschlag }.
async function fuehreBildAus(v, { userId, vorgang, ruecknahmeVon, steuerung }) {
  const zeit = new Date().toISOString();
  const protokollSchritte = v.schritte.map(schrittAnzeige);
  const log = (eintrag) => {
    try {
      protokolliere({ zeit, login: userId, vorgang, ruecknahme_von: ruecknahmeVon, aktion: `bild_${v.aktion}`, artikelnr: v.artikelnr, ...eintrag });
      return null;
    } catch (e) {
      return `ACHTUNG: Protokollzeile konnte nicht geschrieben werden (${e.message}).`;
    }
  };

  // Je Artikel nur eine Ausführung gleichzeitig; Prüfung auf Änderungen innerhalb der Sperre
  return mitSperre(v.artikelnr, async () => {
    // Während des Wartens auf die Artikel-Sperre kann das Zeitbudget abgelaufen sein: dann den Artikel nicht anfassen
    if (steuerung) {
      const spaet = steuerung.anhalten();
      if (spaet) return { unberuehrt: true, anhalten: spaet };
    }
    // 0. Hängt noch ein früherer Schreibzugriff auf diesen Artikel? (in der Sperre geprüft)
    let haengend = null;
    try {
      haengend = offeneSperren([v.artikelnr]).get(String(v.artikelnr));
    } catch (e) {
      return { fehler: `Das Änderungsprotokoll ist nicht lesbar (${e.message}) – nichts ausgeführt.` };
    }
    if (haengend) {
      const { intern } = require('./artikelTools'); // erst hier laden (keine Ringabhängigkeit beim Start)
      const artikel = await winmax.xcrArtikel(v.artikelnr).catch(() => null);
      if (!intern.haengendAngekommen(haengend, artikel)) return { fehler: `Nichts ausgeführt: ${sperreText(haengend)}`, haengend: true };
    }

    // 1. Seit der Vorschau verändert? (ganze Ablage vergleichen, nicht nur die betroffenen Dateien)
    let jetzt;
    try {
      jetzt = await ladeDokumente(v.artikelnr);
    } catch (e) {
      log({ status: 'nicht ausgeführt', grund: e.message, schritte: protokollSchritte });
      return { fehler: `Nichts ausgeführt: ${e.message}` };
    }
    const konflikte = [];
    for (const s of v.schritte) {
      if (s.dok) {
        const d = jetzt.find((x) => x.call === s.dok.call);
        if (!d || d.groesse !== s.dok.groesse || d.geaendert !== s.dok.geaendert) konflikte.push(`${s.dok.pfad} geändert oder nicht mehr vorhanden`);
      }
      const zielOrdner = s.art === 'hochladen' ? s.ordner : s.dok.ordner;
      const ziel = s.art === 'hochladen' ? s.datei : s.nach;
      if (ziel && jetzt.some((x) => x.ordner === zielOrdner && x.datei.toLowerCase() === ziel.toLowerCase())) konflikte.push(`${zielOrdner ? `${zielOrdner}/` : ''}${ziel} existiert inzwischen`);
    }
    const standJetzt = standDerAblage(jetzt);
    if (!konflikte.length && (standJetzt.length !== v.stand.length || standJetzt.some((x, i) => x !== v.stand[i]))) {
      konflikte.push('in der Dokumentenablage wurden seit der Vorschau Dateien angelegt, geändert oder gelöscht');
    }
    if (konflikte.length) {
      log({ status: 'konflikt', konflikte, schritte: protokollSchritte });
      return { fehler: `Die Bilder des Artikels wurden seit der Vorschau geändert – nichts ausgeführt: ${konflikte.join('; ')}. Bitte neue Vorschau erstellen.`, konflikt: true };
    }
    // Hochgeladene Bilder vorab prüfen (Datei da, Prüfsumme wie in der Vorschau): Sonst verlöre das bisherige
    // Hauptbild seine Rolle, bevor feststeht, dass das neue geschrieben werden kann. Je Bild nur eines im Speicher.
    for (const s of v.schritte) {
      if (s.art !== 'hochladen' || s.daten) continue;
      try {
        await ladeUploadDaten(s);
      } catch (e) {
        log({ status: 'nicht ausgeführt', grund: e.message, schritte: protokollSchritte });
        return { fehler: `Nichts ausgeführt: ${e.message}` };
      }
    }

    // 2. Schritte nacheinander; beim ersten Fehler oder bei erkannter Sperre anhalten
    const ergebnisse = [];
    let fehlschlag = null;
    let gesperrt = false;
    for (const [i, s] of v.schritte.entries()) {
      if (fehlschlag || gesperrt) {
        ergebnisse.push({ schritt: i + 1, status: gesperrt ? 'nicht ausgeführt – Artikel in WinMAX gesperrt' : 'nicht ausgeführt (vorheriger Schritt fehlgeschlagen)' });
        continue;
      }
      let r;
      try {
        r = await fuehreSchrittAus(v.artikelnr, s);
      } catch (e) {
        r = { ok: false, veraendert: null, grund: e.message, text: schrittAnzeige(s, i).art };
      }
      ergebnisse.push({
        schritt: i + 1,
        status: r.ok ? 'erledigt' : r.veraendert === false ? 'FEHLGESCHLAGEN (nichts geändert)' : 'FEHLGESCHLAGEN – Ergebnis unklar',
        was: r.text,
        grund: r.grund,
        pruefsumme: r.pruefsumme, // Umbenennen: Inhalt der Datei (für eine spätere Rücknahme)
      });
      if (!r.ok) fehlschlag = r;
      if (r.sperre) gesperrt = true;
    }

    let liste = null;
    try {
      liste = await ladeDokumente(v.artikelnr);
    } catch {
      /* Liste nur zur Information */
    }
    const erledigt = ergebnisse.filter((e) => e.status === 'erledigt').length;
    const veraendert = erledigt > 0 || (fehlschlag && fehlschlag.veraendert !== false);
    let status;
    if (!fehlschlag && !gesperrt) status = 'erledigt';
    else if (!fehlschlag && erledigt === v.schritte.length) status = 'erledigt – Artikel war in WinMAX geöffnet';
    else if (gesperrt) status = `wartet – Artikel in WinMAX gesperrt, ${fehlschlag ? 'ein Schritt unklar' : 'restliche Schritte nicht ausgeführt'}`;
    else status = veraendert ? 'teilweise ausgeführt – bitte prüfen' : 'nicht ausgeführt';
    const hinweise = liste ? rollenBefund(liste, v.vergebeneRollen || []) : ['Ablage konnte danach nicht gelesen werden – bitte mit artikel_bilder prüfen.'];
    if (gesperrt) {
      hinweise.unshift('WinMAX hat beim Schreiben gewartet: Der Artikel ist sehr wahrscheinlich in WinMAX zum Bearbeiten geöffnet. RÜCKFRAGE AN DEN BENUTZER: Artikel in WinMAX mit "Abbrechen" schließen (nicht speichern). Protokoll und Änderungsdatum erscheinen danach. Fehlende Schritte mit einer neuen Vorschau nachholen – nicht blind wiederholen.');
    }
    const warnung = log({ status, schritte: protokollSchritte, ergebnisse, hinweise });
    return {
      status,
      gesperrt,
      fehlschlag: !!fehlschlag,
      protokollFehler: !!warnung,
      ausgabe: {
        status,
        artikelnr: v.artikelnr,
        ergebnisse,
        hinweise: hinweise.length ? hinweise : undefined,
        protokoll_warnung: warnung || undefined,
        bilder_danach: liste ? liste.map(kurzDokument) : undefined,
        hinweis: 'In WinMAX stehen im Protokoll "Datei … angelegt (XcalibuR)" bzw. "… gelöscht (XcalibuR)". Ist der Artikel in WinMAX schon offen, die Dokumentenablage mit "Aktualisieren" neu laden.',
      },
    };
  });
}

// --- Bilder im Stapel (Phase D): bilder_stapel_vorschau, ausgeführt über artikel_bild_aendern ---

function naechsterSchrittStapel(code) {
  return `Kontrollbilder ansehen und dem Benutzer zeigen bzw. beschreiben (passt jedes Bild zu Artikelnummer und Bezeichnung auf seiner Kachel?), dazu "auffaellig" und "nicht_uebernommen" nennen. Dann im selben Zug artikel_bild_aendern mit dem Code ${code} aufrufen. claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis – das ist seine Bestätigung, also NICHT zusätzlich im Chat fragen. Erst klären statt ausführen, wenn ein Punkt in "auffaellig" eine Entscheidung des Benutzers braucht, ein Bild sichtbar nicht zum Artikel passt oder der Benutzer nur eine Vorschau sehen wollte; reine Hinweise (z. B. kleiner als ${bu.MIN_KANTE_PX} px) nur nennen. Artikel unter "nicht_uebernommen" sind NICHT im Code – nach Klärung in einem neuen Aufruf nachholen.`;
}

// Fehler, der die ganze Vorschau beendet (nicht nur einen Artikel)
function ganzerFehler(text) {
  const e = new Error(text);
  e.ganz = true;
  return e;
}

// Liegt dasselbe Bild (gleiche Größe UND Prüfsumme) schon am Artikel? Prüfsummen nur für Dateien gleicher Größe.
// meta: { groesse, sha256 } (WinMAX-Fassung bzw. Original). cache: call -> sha256 (null = nicht lesbar).
// Liefert { dok } oder { unlesbar: [Pfade gleicher Größe] }.
async function gleichesVorhanden(dokumente, meta, cache) {
  const unlesbar = [];
  for (const d of dokumente) {
    if (d.groesse !== meta.groesse) continue;
    if (!cache.has(d.call)) {
      let sha = null;
      try {
        const daten = await winmax.xcrDatei(d.call, Math.max(MAX_BILD_BYTES, d.groesse));
        if (daten.length === d.groesse) sha = crypto.createHash('sha256').update(daten).digest('hex');
      } catch {
        /* nicht lesbar */
      }
      cache.set(d.call, sha);
    }
    const sha = cache.get(d.call);
    if (sha === meta.sha256) return { dok: d };
    if (sha === null) unlesbar.push(d.pfad);
  }
  return { unlesbar };
}

// Kachel des bisherigen Hauptbilds: klein, Beschriftung "bisher". Über 5 MB (oder kein JPG/PNG): keine Kachel;
// nicht lesbar: graue Kachel "Bild nicht lesbar".
async function bisherKachel(nr, artikel, d) {
  if (!istBild(d) || d.groesse > MAX_BILD_BYTES) return null;
  let daten = null;
  let masse = '';
  try {
    daten = await winmax.xcrDatei(d.call, MAX_BILD_BYTES);
    if (daten.length !== d.groesse) daten = null;
  } catch {
    daten = null;
  }
  if (daten) {
    const m = erkenneTyp(daten) === 'png' ? pngMasse(daten) : jpgMasse(daten);
    if (m) masse = `${m.breite}x${m.hoehe} · `;
  }
  const zeilen = kachelZeilen(nr, artikel, 'bisher Hauptbild', `${masse}verliert Rolle`);
  if (!daten) return { buffer: null, zeilen, hervorheben: false };
  try {
    return await kontrollKachel(daten, zeilen, { klein: true });
  } catch (e) {
    if (e.message === kb.FEHLER_SHARP) throw e;
    return { buffer: null, zeilen, hervorheben: false };
  }
}

// Ein Artikel des Stapels: lesen und planen wie die Einzelvorschau (bisherige: nur Rolle entfernen, Ordner WebShop,
// Standard-Dateiname), dazu die Kacheln fürs Kontrollbild. Wirft bei einem Fehler dieses Artikels.
async function planeStapelArtikel(e, { userId, haengend, zuSpaet }) {
  const { nr } = e;
  const auffaellig = [];
  const hinweise = [];
  const artikel = await winmax.xcrArtikel(nr);
  if (!artikel) throw new Error('Artikel nicht gefunden.');
  if (haengend) {
    const { intern: art } = require('./artikelTools'); // erst hier laden (keine Ringabhängigkeit beim Start)
    if (!art.haengendAngekommen(haengend, artikel)) throw new Error(sperreText(haengend));
  }
  const dokumente = await ladeDokumente(nr);

  // Gleiches Bild schon am Artikel: überspringen. Verglichen wird die WinMAX-Fassung; bei aufbereiteten Bildern
  // zusätzlich das Original (z. B. vor der Aufbereitung schon unverändert angehängt).
  const cache = new Map();
  const neu = [];
  for (const b of e.bilder) {
    let g = await gleichesVorhanden(dokumente, { groesse: b.wm.groesse, sha256: b.wm.sha256 }, cache);
    if (!g.dok && b.wm.veraendert) {
      const o = await gleichesVorhanden(dokumente, b.meta, cache);
      g = o.dok ? o : { unlesbar: [...g.unlesbar, ...o.unlesbar] };
    }
    if (g.dok) {
      const text = `Bild ${b.meta.id} (${b.meta.dateiname}) liegt schon gleich als ${g.dok.pfad} am Artikel – übersprungen`;
      if (b.rolle && !rollenVon(g.dok).includes(b.rolle)) {
        auffaellig.push(`${text}; die Rolle ${ROLLEN[b.rolle].token} hat es dort aber nicht (bei Bedarf mit artikel_bild_aendern_vorschau, aktion "rolle_setzen").`);
      } else {
        hinweise.push(`${text}.`);
      }
      continue;
    }
    if (g.unlesbar.length) auffaellig.push(`Bild ${b.meta.id}: Vergleich mit ${g.unlesbar.join(', ')} (gleiche Größe) nicht möglich – liegt danach evtl. doppelt am Artikel.`);
    neu.push(b);
  }
  if (!neu.length) return { nr, ohneAenderung: true, auffaellig, hinweise };

  const ordner = ORDNER.WebShop; // im Stapel immer WebShop (das Hauptbild wertet WinMAX nur dort aus)
  const standardBasis = dateiBasis([artikel.A1_BEZEICHNUNG, artikel.A1_MODELL, nr].filter(Boolean).join(' ')) || nr;
  const belegt = new Set();
  const mitRolleSchritte = [];
  const ohneRolleSchritte = [];
  for (const b of neu) {
    const basis = b.dateiname ? dateiBasis(b.dateiname) : standardBasis;
    if (!basis) throw new Error(`Bild ${b.meta.id}: Dateiname "${b.dateiname}" ergibt keinen gültigen Namen.`);
    // Endung nach der WinMAX-Fassung (PNG ohne Transparenz wird .jpg)
    const name = eindeutigerName(`${b.rolle ? `${ROLLEN[b.rolle].token}_` : ''}${basis}.${b.wm.format}`, ordner, dokumente, belegt);
    if (!SICHERER_NEUER_NAME.test(name)) throw new Error(`Bild ${b.meta.id}: unzulässiger Dateiname ${name}`);
    belegt.add(`${ordner}/${name}`.toLowerCase());
    const info = infoAusWinmax(b.wm);
    b.schritt = {
      art: 'hochladen', ordner, datei: name, rolle: b.rolle, upload: { id: b.meta.id, login: userId }, sha256: info.sha256, info,
      quelle: `Upload ${b.meta.id} (${b.meta.dateiname})`, aufbereitung: aufbereitungVon(b.wm),
    };
    (b.rolle ? mitRolleSchritte : ohneRolleSchritte).push(b.schritt);
    b.klein = Math.max(info.breite, info.hoehe) < bu.MIN_KANTE_PX;
    const doppelt = nameDoppelt(b.meta, userId);
    b.nameDoppelt = !!doppelt;
    if (b.klein) auffaellig.push(`${name}: nur ${info.breite} x ${info.hoehe} px – kleiner als ${bu.MIN_KANTE_PX} px an der längeren Kante, für den Webshop zu klein.`);
    if (doppelt) auffaellig.push(`${name}: Bild ${b.meta.id} (${b.meta.dateiname}) – ${doppelt}. Am Kontrollbild prüfen, ob genau diese Fassung zu ${nr} gehört.`);
    // EXIF-Drehung: Die WinMAX-Fassung ist schon gerade gedreht – nur Hinweis, nicht mehr auffällig
    if (b.meta.orientierung !== 1 && b.wm.veraendert) hinweise.push(`${name}: wird für WinMAX gerade gedreht (EXIF ${b.meta.orientierung}) – das Kontrollbild zeigt es so, wie es in WinMAX ankommt.`);
  }
  const vergebeneRollen = neu.map((b) => b.rolle).filter(Boolean);
  const schritte = ordneSchritte(mitRolleSchritte, planeBisherige(dokumente, vergebeneRollen, new Set(), 'rolle_entfernen', belegt), ohneRolleSchritte);

  // Kacheln: bisheriges Hauptbild (klein, "bisher"), dann jedes neue Bild – Originale nur einzeln im Speicher
  const kacheln = [];
  if (vergebeneRollen.includes('hauptbild')) {
    for (const d of dokumente.filter((x) => rollenVon(x).includes('hauptbild'))) {
      if (zuSpaet()) throw ganzerFehler('Vorschau abgebrochen bzw. dauert zu lange – nichts vorbereitet, kein Code. Bitte weniger Artikel je Aufruf (z. B. 10).');
      const k = await bisherKachel(nr, artikel, d);
      if (k) kacheln.push(k);
    }
  }
  for (const b of neu) {
    if (zuSpaet()) throw ganzerFehler('Vorschau abgebrochen bzw. dauert zu lange – nichts vorbereitet, kein Code. Bitte weniger Artikel je Aufruf (z. B. 10).');
    // Kachel aus der WinMAX-Fassung (genau das, was geschrieben wird); prüft Datei und Prüfsumme
    const daten = await bu.leseWinmaxDaten(b.meta.id, userId, { sha256: b.wm.sha256, groesse: b.wm.groesse });
    try {
      kacheln.push(await kontrollKachel(
        daten,
        kachelZeilen(nr, artikel, b.rolle ? ROLLEN[b.rolle].token : 'ohne Rolle', neuKachelUnten(artikel, b)),
        { hervorheben: b.klein || b.nameDoppelt }
      ));
    } catch (err) {
      if (err.message === kb.FEHLER_SHARP) throw err;
      throw new Error(`Kontrollbild für ${b.meta.id} (${b.meta.dateiname}) nicht möglich (${err.message}).`);
    }
  }
  return {
    nr, bezeichnung: bezeichnungVon(artikel), aus1: aus1Von(artikel), schritte, vergebeneRollen, stand: standDerAblage(dokumente), kacheln, auffaellig, hinweise,
    webshop: String(artikel.A1_WEBSPERRE || '').trim() === '1',
  };
}

// Eine Zeile je Artikel mit Ausführung 1 (Farbe, ungekürzt – auf der Kachel wird sie evtl. gekürzt) und seinen Schritten
function stapelZeile(p) {
  const teile = p.schritte.map((s, i) => {
    if (s.art === 'hochladen') {
      const groesse = s.aufbereitung ? s.aufbereitung.text : `${s.info.breite}×${s.info.hoehe}, ${kb.groesseText(s.info.bytes)}`;
      return `${i + 1}) neu ${s.ordner}/${s.datei}${s.rolle ? ` [${ROLLEN[s.rolle].token}]` : ''} aus ${s.quelle}: ${groesse}`;
    }
    if (s.art === 'umbenennen') return `${i + 1}) ${s.dok.pfad} → ${s.dok.ordner ? `${s.dok.ordner}/` : ''}${s.nach} – ${s.grund}`;
    return `${i + 1}) ${s.art} ${s.dok ? s.dok.pfad : ''}`;
  });
  return `${p.nr} ${p.bezeichnung} (${p.aus1 ? `Ausführung 1: ${p.aus1}` : 'Ausführung 1 leer'}): ${teile.join('; ')}`;
}

// Vorschau für bis zu 20 Artikel. Fehler einzelner Artikel -> nicht_uebernommen (die übrigen bekommen einen Code).
// Ohne Kontrollbild kein Code.
async function baueStapelVorschau({ zuordnungen, bisherige = 'rolle_entfernen', mehrfach_erlaubt: mehrfachErlaubt = [] }, { userId, signal } = {}) {
  aufraeumen();
  if (bisherige !== 'rolle_entfernen') return asError('Im Stapel verliert ein bisheriges Bild nur seine Rolle ("bisherige": "rolle_entfernen") – gelöscht wird nie.');
  if (!Array.isArray(zuordnungen) || !zuordnungen.length || zuordnungen.length > MAX_STAPEL_ARTIKEL) {
    return asError(`Bitte 1 bis ${MAX_STAPEL_ARTIKEL} Artikel angeben – bei mehr Artikeln in Portionen zu ${MAX_STAPEL_ARTIKEL}.`);
  }
  if (!kb.verfuegbar()) return asError(`${kb.FEHLER_SHARP} – ohne Kontrollbilder keine Vorschau und kein Code. Bitte dem Benutzer sagen, er möge den Administrator des Connectors informieren.`);
  const frist = Date.now() + STAPEL_FRIST_MS;
  const zuSpaet = () => !!(signal && signal.aborted) || Date.now() > frist;
  const zuSpaetText = 'Vorschau abgebrochen bzw. dauert zu lange – nichts vorbereitet, kein Code. Bitte weniger Artikel je Aufruf (z. B. 10).';

  const nummern = zuordnungen.map((z) => String(z.artikelnr ?? '').trim());
  const doppelt = nummern.filter((n, i) => nummern.indexOf(n) !== i);
  if (doppelt.length) return asError(`Artikel mehrfach angegeben: ${[...new Set(doppelt)].join(', ')} – bitte je Artikel einen Eintrag mit allen seinen Bildern.`);

  const fehler = new Map(); // artikelnr -> [Gründe]
  const fehle = (nr, text) => fehler.set(nr, [...(fehler.get(nr) || []), text]);
  const auffaellig = [];
  const hinweise = [];

  // 1. Ohne WinMAX: Artikelnummer, bild_id (eigener Login), Bild oder Rolle doppelt
  const eintraege = [];
  for (const [i, z] of zuordnungen.entries()) {
    const e = { nr: nummern[i], bilder: [] };
    eintraege.push(e);
    try {
      e.nr = pruefeArtikelnr(e.nr);
    } catch (err) {
      fehle(e.nr, err.message);
      continue;
    }
    for (const [j, b] of (z.bilder || []).entries()) {
      try {
        e.bilder.push({ rolle: b.rolle, dateiname: b.dateiname, meta: uploadAngaben(b.bild_id, userId) });
      } catch (err) {
        fehle(e.nr, `Bild ${j + 1}: ${err.message}`);
      }
    }
    const shas = e.bilder.map((b) => b.meta.sha256);
    const zweimal = e.bilder.filter((b, k) => shas.indexOf(b.meta.sha256) !== k);
    if (zweimal.length) fehle(e.nr, `Dasselbe Bild mehrfach für diesen Artikel: ${[...new Set(zweimal.map((b) => b.meta.id))].join(', ')}.`);
    const rollen = e.bilder.map((b) => b.rolle).filter(Boolean);
    const rolleZweimal = rollen.filter((r, k) => rollen.indexOf(r) !== k);
    if (rolleZweimal.length) fehle(e.nr, `Rolle mehrfach vergeben: ${[...new Set(rolleZweimal)].map((r) => ROLLEN[r].token).join(', ')} – je Artikel nur ein Bild pro Rolle.`);
  }
  // Dasselbe Bild (Prüfsumme) an mehreren Artikeln: Fehler bei allen Beteiligten, außer ausdrücklich erlaubt
  const erlaubt = new Set((mehrfachErlaubt || []).map((id) => String(id).trim().toUpperCase()));
  const verwendung = new Map(); // sha256 -> { meta, nummern }
  for (const e of eintraege) {
    for (const b of e.bilder) {
      const v = verwendung.get(b.meta.sha256) || { meta: b.meta, nummern: new Set() };
      v.nummern.add(e.nr);
      verwendung.set(b.meta.sha256, v);
    }
  }
  for (const { meta, nummern: nrs } of verwendung.values()) {
    if (nrs.size < 2) continue;
    const liste = [...nrs].join(', ');
    if (erlaubt.has(meta.id)) {
      auffaellig.push(`Bild ${meta.id} (${meta.dateiname}) geht an ${nrs.size} Artikel (${liste}) – laut mehrfach_erlaubt gewollt.`);
    } else {
      for (const nr of nrs) {
        fehle(nr, `Bild ${meta.id} (${meta.dateiname}) ist mehreren Artikeln zugeordnet (${liste}) – vermutlich verwechselt. Falls gewollt (z. B. dasselbe Foto für Größen- oder Farbvarianten): beim Benutzer nachfragen und mit mehrfach_erlaubt: ["${meta.id}"] erneut aufrufen.`);
      }
    }
  }

  // 1b. WinMAX-Fassung je Bild (einmal je bild_id; bildUploads legt sie ab, eine weitere Vorschau nutzt sie wieder).
  // Nur für Artikel ohne Fehler; höchstens 5 MB nach der Aufbereitung.
  const fassungen = new Map(); // bild_id -> Angaben oder Error
  for (const e of eintraege) {
    if (fehler.has(e.nr)) continue;
    for (const b of e.bilder) {
      if (zuSpaet()) return asError(zuSpaetText);
      if (!fassungen.has(b.meta.id)) {
        try {
          fassungen.set(b.meta.id, await winmaxVonUpload(b.meta, userId));
        } catch (err) {
          if (err.message === kb.FEHLER_SHARP) return asError(`FEHLER – ${FEHLER_AUFBEREITUNG}`);
          fassungen.set(b.meta.id, err);
        }
      }
      const w = fassungen.get(b.meta.id);
      if (w instanceof Error) fehle(e.nr, w.message);
      else b.wm = w;
    }
  }

  // 2. Je Artikel mit WinMAX planen (nacheinander – schont WinMAX und den Speicher)
  let haengendAlle = new Map();
  try {
    haengendAlle = offeneSperren(eintraege.filter((e) => !fehler.has(e.nr)).map((e) => e.nr));
  } catch {
    /* Protokoll nicht lesbar: die Ausführung prüft erneut und schreibt dann nichts */
  }
  const geplant = [];
  const ohneAenderung = [];
  const webshop = [];
  for (const e of eintraege) {
    if (fehler.has(e.nr)) continue;
    if (zuSpaet()) return asError(zuSpaetText);
    let p;
    try {
      p = await planeStapelArtikel(e, { userId, haengend: haengendAlle.get(e.nr), zuSpaet });
    } catch (err) {
      if (err.message === kb.FEHLER_SHARP) return asError(`${kb.FEHLER_SHARP} – keine Vorschau, kein Code. Bitte dem Benutzer sagen, er möge den Administrator des Connectors informieren.`);
      if (err.ganz) return asError(err.message);
      fehle(e.nr, err.message);
      continue;
    }
    auffaellig.push(...p.auffaellig.map((t) => `${e.nr}: ${t}`));
    hinweise.push(...p.hinweise.map((t) => `${e.nr}: ${t}`));
    if (p.ohneAenderung) {
      ohneAenderung.push(e.nr);
      continue;
    }
    geplant.push(p);
    if (p.webshop) webshop.push(e.nr);
  }
  if (webshop.length) hinweise.push(`Für den Webshop freigegeben (Bilder im Ordner WebShop gibt die WinMAX-Schnittstelle an den Webshop weiter): ${webshop.join(', ')}`);

  // 3. Kontrollbild (Pflicht): scheitert es, gibt es keinen Code
  const kacheln = geplant.flatMap((p) => p.kacheln);
  let kontrolle = { inhalt: [], blaetter: 0 };
  if (kacheln.length) {
    if (zuSpaet()) return asError(zuSpaetText);
    try {
      kontrolle = await kontrollInhalt(kacheln, 'Kontrollbild');
    } catch (err) {
      return asError(`FEHLER – Kontrollbild nicht erstellt (${err.message}) – nichts vorbereitet, kein Code.`);
    }
  }
  for (const p of geplant) p.kacheln = null;
  if (signal && signal.aborted) return asError('Vorschau abgebrochen – nichts vorbereitet.');

  // 4. Code: je Artikel dieselbe Form wie die Einzelvorschau (ohne Bilddaten – nur bild_id, Prüfsumme, Größe)
  let code = null;
  if (geplant.length) {
    code = crypto.randomBytes(4).toString('hex').toUpperCase();
    speichereVorschau(code, {
      typ: 'bild_stapel',
      userId,
      ablauf: Date.now() + VORSCHAU_TTL_MS,
      artikel: geplant.map((p) => ({ artikelnr: p.nr, aktion: 'hochladen', schritte: p.schritte, vergebeneRollen: p.vergebeneRollen, stand: p.stand })),
    });
  }
  const nichtUebernommen = [...fehler].map(([nr, gruende]) => ({ artikelnr: nr, grund: gruende }));
  // Summen der neuen Bilder: Original → WinMAX-Fassung
  const neueBilder = geplant.flatMap((p) => p.schritte).filter((s) => s.art === 'hochladen' && s.aufbereitung).map((s) => s.aufbereitung);
  const summe = (feld) => neueBilder.reduce((n, a) => n + a[feld], 0);
  const mb = (n) => Math.round((n / 1048576) * 10) / 10;
  const groessen = neueBilder.length ? {
    bilder: neueBilder.length,
    aufbereitet: neueBilder.filter((a) => a.veraendert).length,
    original_mb: mb(summe('original')),
    winmax_mb: mb(summe('winmax')),
    text: `Original ${kb.groesseText(summe('original'))} → WinMAX ${kb.groesseText(summe('winmax'))} (${neueBilder.filter((a) => a.veraendert).length} von ${neueBilder.length} Bildern für WinMAX aufbereitet, übrige unverändert)`,
  } : undefined;
  const text = {
    status: code
      ? 'VORSCHAU – noch nichts geändert. Weiter siehe naechster_schritt.'
      : nichtUebernommen.length
        ? 'Kein Artikel übernehmbar – siehe nicht_uebernommen (kein Code vergeben).'
        : 'Nichts zu tun – alle Bilder liegen schon gleich an den Artikeln (kein Code vergeben).',
    bestaetigungscode: code,
    gueltig_bis: code ? new Date(Date.now() + VORSCHAU_TTL_MS).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }) : null,
    naechster_schritt: code
      ? naechsterSchrittStapel(code)
      : nichtUebernommen.length ? 'Dem Benutzer "nicht_uebernommen" zeigen und die Ursache klären; danach bilder_stapel_vorschau erneut aufrufen.' : undefined,
    artikel: geplant.length ? geplant.map(stapelZeile) : undefined,
    groessen,
    auffaellig: auffaellig.length ? auffaellig : undefined,
    hinweise: hinweise.length ? hinweise : undefined,
    nicht_uebernommen: nichtUebernommen.length ? nichtUebernommen : undefined,
    ohne_aenderung: ohneAenderung.length ? ohneAenderung : undefined,
    kontrollbilder: kontrolle.blaetter
      ? `${kontrolle.blaetter} Kontrollbild${kontrolle.blaetter > 1 ? 'er' : ''} mit ${kacheln.length} Kacheln folg${kontrolle.blaetter > 1 ? 'en' : 't'}: rot umrandet = auffällig, klein mit "bisher" = bisheriges Hauptbild (verliert nur die Rolle).`
      : undefined,
    hinweis_winmax: code ? HINWEIS_WINMAX : undefined,
  };
  return { content: [{ type: 'text', text: JSON.stringify(text) }, ...kontrolle.inhalt] };
}

// Schrittergebnis kurz: "WebShop/x.jpg angelegt" bzw. mit Status und Grund
function schrittKurz(x) {
  if (!x.was) return `Schritt ${x.schritt}: ${x.status}`;
  return `${x.was}${x.status === 'erledigt' ? '' : ` – ${x.status}`}${x.grund ? ` (${x.grund})` : ''}`;
}

// Bestätigten Stapel ausführen: ein Vorgang, Artikel nacheinander (je mit Artikel-Sperre, Konfliktprüfung und Pflicht-
// Protokoll in fuehreBildAus), Halt beim ersten Artikel, der nicht "erledigt" ist. Ist das Zeitbudget zwischen zwei
// Artikeln verbraucht, bleiben die restlichen unter demselben Code (frische 15 Minuten).
async function fuehreStapelAus(code, v, { userId, signal }) {
  try {
    offeneSperren([]); // Protokoll lesbar? (sonst Code behalten, nichts tun)
  } catch (e) {
    return asError(`Das Änderungsprotokoll ist nicht lesbar (${e.message}) – es wurde NICHTS geändert. Der Code bleibt gültig.`);
  }
  vorschauen.delete(code); // Einmalgebrauch
  const vorgang = v.vorgang || neueVorgangsId();
  try {
    starteVorgang({ vorgang, login: userId, typ: 'bild_stapel', artikel: v.artikel.map((a) => a.artikelnr), anzahl: v.artikel.length, fortsetzung: !!v.vorgang });
  } catch (e) {
    vorschauen.set(code, v);
    return asError(`Das Änderungsprotokoll ist nicht schreibbar (${e.message}) – es wurde NICHTS geändert. Bitte den Administrator informieren.`);
  }
  const { intern: art } = require('./artikelTools');
  const steuerung = neueSteuerung({ signal });
  const ergebnisse = [];
  let anhalten = null;
  let i = 0;
  try {
    for (; i < v.artikel.length; i++) {
      const stopp = steuerung.anhalten();
      if (stopp) {
        anhalten = stopp;
        break;
      }
      const a = v.artikel[i];
      // Hängt noch ein früherer Schreibzugriff auf diesen Artikel? (wie bei der Einzelausführung)
      let haengend;
      try {
        haengend = offeneSperren([a.artikelnr]).get(String(a.artikelnr));
      } catch {
        anhalten = 'protokoll';
        break;
      }
      if (haengend && !art.haengendAngekommen(haengend, await winmax.xcrArtikel(a.artikelnr).catch(() => null))) {
        ergebnisse.push({ artikelnr: a.artikelnr, status: 'nicht ausgeführt – hängende Änderung', grund: sperreText(haengend) });
        anhalten = 'sperre';
        i++;
        break;
      }
      const r = await fuehreBildAus(a, { userId, vorgang, steuerung });
      if (r.unberuehrt) {
        anhalten = r.anhalten;
        break;
      }
      if (r.fehler) {
        ergebnisse.push({ artikelnr: a.artikelnr, status: 'nicht ausgeführt', grund: r.fehler });
        anhalten = r.haengend ? 'sperre' : 'fehler';
      } else {
        ergebnisse.push({
          artikelnr: a.artikelnr,
          status: r.status,
          schritte: r.ausgabe.ergebnisse.map(schrittKurz),
          hinweise: r.ausgabe.hinweise,
          protokoll_warnung: r.ausgabe.protokoll_warnung,
        });
        if (r.protokollFehler) anhalten = 'protokoll';
        else if (r.gesperrt) anhalten = 'sperre';
        else if (r.status !== 'erledigt') anhalten = r.status.startsWith('nicht') ? 'fehler' : 'unklar';
      }
      if (anhalten) {
        i++;
        break;
      }
    }
  } catch (e) {
    // Unerwartet: Ergebnis des laufenden Artikels unklar – nicht weitermachen
    ergebnisse.push({ artikelnr: v.artikel[i] && v.artikel[i].artikelnr, status: 'FEHLER – Ergebnis unklar, bitte mit artikel_bilder prüfen', grund: e.message });
    anhalten = 'unklar';
    i++;
  }

  const offen = v.artikel.slice(i);
  const offenNummern = offen.map((a) => a.artikelnr);
  let ablauf = null;
  if (anhalten === 'zeit' && offen.length) {
    ablauf = Date.now() + VORSCHAU_TTL_MS;
    speichereVorschau(code, { ...v, vorgang, artikel: offen, ablauf });
  }
  const erledigt = ergebnisse.filter((e) => e.status === 'erledigt').length;
  const warnung = beendeVorgang({
    vorgang, login: userId, typ: 'bild_stapel', status: anhalten ? 'angehalten' : 'fertig',
    erledigt: ergebnisse.length, offen: offenNummern, grund: anhalten ? ANHALTE_TEXT[anhalten] : undefined,
  });
  const angaben = art.anhalteAngaben(anhalten, offenNummern, ablauf ? code : null, ablauf, 'artikel_bild_aendern');
  if (anhalten && anhalten !== 'zeit') {
    angaben.naechster_schritt = 'Die restlichen Artikel wurden NICHT ausgeführt. Erst die Ursache mit dem Benutzer klären (z. B. Artikel in WinMAX mit "Abbrechen" schließen), dann für den angehaltenen und die nicht ausgeführten Artikel eine neue bilder_stapel_vorschau mit denselben bild_id erstellen – schon angehängte Bilder erkennt sie und überspringt sie. Nicht blind wiederholen.';
  }
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        vorgang,
        status: anhalten ? 'angehalten' : 'fertig',
        erledigt: `${erledigt} von ${v.artikel.length} Artikeln dieses Aufrufs`,
        artikel: ergebnisse,
        ...angaben,
        protokoll_warnung: warnung || undefined,
        hinweis: `In WinMAX steht im Protokoll "Datei … angelegt (XcalibuR)" bzw. "… gelöscht (XcalibuR)" (Rollenwechsel = neu anlegen, Original löschen). Ist ein Artikel in WinMAX schon offen, die Dokumentenablage mit "Aktualisieren" neu laden. Rücknahme bei Bedarf: ruecknahme_vorschau mit vorgang "${vorgang}" (nur einzelne Artikel: zusätzlich artikelnummern).`,
      }, null, 2),
    }],
  };
}

module.exports = {
  registerBildTools,
  intern: {
    fuehreBildAus, ladeDokumente, standDerAblage, schrittAnzeige, pruefeZielname, zerlegeName, rollenVon, MAX_BILD_BYTES, VORSCHAU_TTL_MS, MAX_STAPEL_ARTIKEL,
  },
  _test: {
    zerlegeName, mitRolle, ohneRollen, dateiBasis, eindeutigerName, dateienAusBaum, rollenVon, findeDokument,
    istOeffentlich, pruefeUrl, erkenneTyp, analysiereBild, planeBisherige, pruefeZielname, schrittAnzeige,
    ordneSchritte, rollenBefund, pruefeSchreibziel, mitSperre, standDerAblage,
    vorschauen, speichereVorschau, baueStapelVorschau, fuehreStapelAus, KONTROLLBILD, MAX_SPEICHER,
    kachelZeilen, neuKachelUnten, stapelZeile, nameDoppelt, gleichesVorhanden, infoAusWinmax, aufbereitungVon, MAX_BILD_BYTES, MAX_ORIGINAL_BYTES,
    // Zeitbudget/Abbruch der Ausführung ersetzen (null = wieder laufSteuerung aus vorgang.js)
    setzeSteuerung(fn) {
      neueSteuerung = fn || laufSteuerung;
    },
  },
};
