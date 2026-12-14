// Datei-Upload für den Lieferanten-Abgleich (Phase C).
// claude.ai kann Chat-Dateien nicht an einen Connector übergeben. Deshalb: Ein Werkzeug gibt einen kurzlebigen,
// einmaligen Upload-Link aus; Claudes Code-Umgebung schickt die Originaldatei per curl dorthin (oder der Benutzer
// lädt sie über dieselbe Adresse im Browser hoch). Der Server liest die Datei selbst – es wird nichts abgetippt.
// Der Link ist der einzige Schutz des Upload-Wegs: 32 Byte Zufall, 10 Minuten, einmalig, an den Login gebunden.
// Unbekannte Links werden abgewiesen, bevor der Inhalt gelesen wird. Eine IP-Bremse gibt es bewusst nicht: Hinter dem
// Reverse-Proxy haben alle Anfragen dieselbe Adresse, eine Bremse würde also alle gleichzeitig treffen.
const crypto = require('crypto');
const express = require('express');
const { leseTabelle } = require('./tabellen');

const TICKET_TTL_MS = 10 * 60 * 1000;
const DATEI_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_BYTES = 10 * 1024 * 1024; // wie client_max_body_size in nginx (10M)
const MAX_TICKETS_JE_LOGIN = 10;
const MAX_DATEIEN = 10;
const MAX_ZEICHEN_DATEI = 30 * 1000 * 1000; // Zellinhalt einer Datei
const MAX_ZEICHEN_GESAMT = 80 * 1000 * 1000; // Zellinhalt aller abgelegten Dateien zusammen
// Speicher deckeln: Zeichen allein reichen nicht, kurze Zellen und Zeilen kosten je eigenen Overhead
// (Node 24 ohne Pointer-Compression, Heap-Grenze im Container ~560 MB). Schätzung in Byte siehe schaetzeKosten.
const MAX_KOSTEN_DATEI = 60 * 1000 * 1000; // geschätzte Byte einer Datei
const MAX_KOSTEN_GESAMT = 150 * 1000 * 1000; // geschätzte Byte aller abgelegten Dateien zusammen
const MAX_PRUEFSUMMEN_FEHLER = 3;

const tickets = new Map(); // token -> { login, dateiname, sha256, ablauf, laeuft, fehler }
const dateien = new Map(); // id -> { id, login, dateiname, groesse, sha256, typ, blaetter, hinweise, zeichen, kosten, zeit, ablauf }

function aufraeumen(jetzt = Date.now()) {
  for (const [k, t] of tickets) if (jetzt > t.ablauf) tickets.delete(k);
  for (const [k, d] of dateien) if (jetzt > d.ablauf) dateien.delete(k);
}

function sicherName(s) {
  return String(s || 'datei').replace(/[^\w.\- äöüÄÖÜß()]/g, '_').slice(0, 120) || 'datei';
}

function istSha(s) {
  return /^[0-9a-f]{64}$/i.test(String(s));
}

// Neues Upload-Ticket für einen Login
function neuesTicket(login, { dateiname, sha256 } = {}) {
  aufraeumen();
  const offen = [...tickets.values()].filter((t) => t.login === login).length;
  if (offen >= MAX_TICKETS_JE_LOGIN) throw new Error('Zu viele offene Upload-Links für diesen Login – bitte vorhandene nutzen oder 10 Minuten warten.');
  if (sha256 !== undefined && sha256 !== null && sha256 !== '' && !istSha(sha256)) throw new Error('sha256 muss 64 Hex-Zeichen haben.');
  const token = crypto.randomBytes(32).toString('base64url');
  const ablauf = Date.now() + TICKET_TTL_MS;
  tickets.set(token, { login, dateiname: sicherName(dateiname), sha256: sha256 ? String(sha256).toLowerCase() : null, ablauf, laeuft: false, fehler: 0 });
  return { token, ablauf };
}

function holeDatei(id, login) {
  aufraeumen();
  const d = dateien.get(String(id || ''));
  if (!d) throw new Error(`Datei ${id} unbekannt oder abgelaufen (Dateien bleiben 4 Stunden) – bitte erneut hochladen.`);
  if (d.login !== login) throw new Error('Diese Datei gehört zu einem anderen Login.');
  return d;
}

function listeDateien(login) {
  aufraeumen();
  return [...dateien.values()].filter((d) => d.login === login);
}

// Geschätzter Heap-Bedarf in Byte. Geeicht an Messungen (Node 24, --expose-gc) mit Zeilen wie aus dem Parser:
// 499.999 Zeilen × 1 Zelle ≈ 108 MB, 100.000 Zeilen × 5 Zellen à 6 Zeichen ≈ 31 MB. Nach kuerzeZeilen liegt der
// tatsächliche Bedarf deutlich darunter (44 bzw. 22 MB) – die Schätzung bleibt bewusst auf der sicheren Seite.
function schaetzeKosten(zeichen, zellen, zeilen) {
  return 2 * zeichen + 48 * zellen + 220 * zeilen;
}

// Zeichen, Zellen und Zeilen aller Blätter (Maß für den Speicherbedarf) und Spaltenzahl je Blatt –
// ohne Spread, auch bei 100.000+ Zeilen
function vermesse(blaetter) {
  let zeichen = 0;
  let zellen = 0;
  let zeilen = 0;
  const uebersicht = blaetter.map((b) => {
    let spalten = 0;
    for (const z of b.zeilen) {
      if (z.length > spalten) spalten = z.length;
      zellen += z.length;
      for (const c of z) zeichen += c == null ? 0 : String(c).length;
    }
    zeilen += b.zeilen.length;
    return { name: b.name, zeilen: b.zeilen.length, spalten };
  });
  return { zeichen, zellen, zeilen, kosten: schaetzeKosten(zeichen, zellen, zeilen), uebersicht };
}

// Zeilen ohne Reserveplätze ablegen: Per push gewachsene Arrays behalten bis zu 17 freie Plätze à 8 Byte.
// Gemessen: 499.999 Zeilen × 1 Zelle 108,6 → 44,0 MB, 100.000 × 5 Zellen 31,3 → 21,6 MB, Aufwand ≤ 15 ms.
function kuerzeZeilen(blaetter) {
  for (const b of blaetter) {
    const z = b.zeilen;
    for (let i = 0; i < z.length; i++) if (Array.isArray(z[i])) z[i] = z[i].slice();
    b.zeilen = z.slice();
  }
}

function gesamtZeichen() {
  let n = 0;
  for (const d of dateien.values()) n += d.zeichen || 0;
  return n;
}

function gesamtKosten() {
  let n = 0;
  for (const d of dateien.values()) n += d.kosten || 0;
  return n;
}

// Datei aus dem Upload übernehmen (auch für Tests ohne HTTP)
function nimmDateiAn(token, buffer, { sha256Header } = {}) {
  aufraeumen();
  const t = tickets.get(String(token || ''));
  if (!t) return { status: 404, fehler: 'Upload-Link unbekannt, abgelaufen oder schon benutzt – bitte im Chat einen neuen anfordern.' };
  if (!buffer || !buffer.length) {
    tickets.delete(token);
    return { status: 400, fehler: 'Leere Datei.' };
  }
  if (buffer.length > MAX_BYTES) {
    tickets.delete(token);
    return { status: 413, fehler: `Datei größer als ${MAX_BYTES / 1048576} MB.` };
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  // Beide Prüfsummen gelten: die beim Anfordern angegebene und die im Upload mitgeschickte
  const header = sha256Header ? String(sha256Header).trim().toLowerCase() : null;
  const falsch = [t.sha256, header].find((s) => s && s !== sha256);
  if (falsch) {
    // Link bleibt (bis zu 3 Fehlversuche) gültig – ein abgebrochener Upload lässt sich so wiederholen
    t.fehler += 1;
    if (t.fehler >= MAX_PRUEFSUMMEN_FEHLER) tickets.delete(token);
    return { status: 422, fehler: `Prüfsumme stimmt nicht (erwartet ${falsch.slice(0, 12)}…, erhalten ${sha256.slice(0, 12)}…) – Datei unvollständig übertragen?` };
  }
  tickets.delete(token); // einmalig, auch wenn die Datei unbrauchbar ist
  let tabelle;
  try {
    tabelle = leseTabelle(buffer, t.dateiname);
  } catch (e) {
    return { status: 422, fehler: `Datei nicht lesbar: ${e.message}` };
  }
  const { zeichen, zellen, zeilen, kosten, uebersicht } = vermesse(tabelle.blaetter);
  if (zeichen > MAX_ZEICHEN_DATEI) return { status: 413, fehler: `Datei enthält zu viel Text (${Math.round(zeichen / 1e6)} Mio. Zeichen, höchstens ${MAX_ZEICHEN_DATEI / 1e6} Mio.) – bitte nur die nötigen Blätter/Spalten hochladen.` };
  if (kosten > MAX_KOSTEN_DATEI) {
    return {
      status: 413,
      fehler: `Datei ist zu groß für die Verarbeitung (${zeilen.toLocaleString('de-DE')} Zeilen, ${zellen.toLocaleString('de-DE')} Zellen, geschätzt ${Math.ceil(kosten / 1e6)} MB Arbeitsspeicher, höchstens ${MAX_KOSTEN_DATEI / 1e6} MB) – bitte nur das nötige Tabellenblatt und die nötigen Spalten hochladen (z. B. als eigene CSV-Datei).`,
    };
  }
  kuerzeZeilen(tabelle.blaetter);
  const hinweise = Array.isArray(tabelle.hinweise) && tabelle.hinweise.length ? tabelle.hinweise : undefined;
  const id = `D${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  // Ergebnis vollständig bauen, bevor die Datei abgelegt wird
  const ergebnis = {
    datei_id: id, dateiname: t.dateiname, typ: tabelle.typ, groesse: buffer.length, sha256,
    blaetter: uebersicht,
    hinweise,
    hinweis: 'Im Chat mit dieser datei_id weiterarbeiten (datei_info, abgleich_vorschau).',
  };
  // Platz schaffen: älteste Dateien zuerst
  while (dateien.size && (dateien.size >= MAX_DATEIEN || gesamtKosten() + kosten > MAX_KOSTEN_GESAMT || gesamtZeichen() + zeichen > MAX_ZEICHEN_GESAMT)) {
    dateien.delete(dateien.keys().next().value);
  }
  dateien.set(id, {
    id, login: t.login, dateiname: t.dateiname, groesse: buffer.length, sha256, typ: tabelle.typ, blaetter: tabelle.blaetter, hinweise, zeichen, kosten,
    zeit: new Date().toISOString(), ablauf: Date.now() + DATEI_TTL_MS,
  });
  return { status: 200, ergebnis };
}

const SEITE = (token) => `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>WinMax – Datei hochladen</title>
<style>body{font-family:-apple-system,Segoe UI,sans-serif;max-width:520px;margin:60px auto;padding:0 16px;color:#222}
h1{font-size:1.2em}#ergebnis{margin-top:16px;white-space:pre-wrap;font-family:monospace;font-size:.9em}button{padding:8px 18px}</style></head>
<body><h1>WinMax – Herstellerdatei hochladen</h1>
<p>CSV- oder Excel-Datei (.xlsx) auswählen. Der Link gilt einmal und 10 Minuten.</p>
<input type="file" id="datei" accept=".csv,.txt,.xlsx"> <button id="los">Hochladen</button>
<div id="ergebnis"></div>
<script>
document.getElementById('los').addEventListener('click', async () => {
  const f = document.getElementById('datei').files[0];
  const aus = document.getElementById('ergebnis');
  if (!f) { aus.textContent = 'Bitte zuerst eine Datei wählen.'; return; }
  aus.textContent = 'Lade hoch …';
  try {
    const r = await fetch(location.pathname, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
    const j = await r.json();
    aus.textContent = r.ok ? 'Fertig. Diese Zeile in den Chat kopieren:\\n\\ndatei_id: ' + j.datei_id + '  (' + j.dateiname + ')' : 'Fehler: ' + (j.fehler || r.status);
  } catch (e) { aus.textContent = 'Fehler: ' + e.message; }
});
</script></body></html>`;

const UNBEKANNT = 'Upload-Link unbekannt, abgelaufen oder schon benutzt – bitte im Chat einen neuen anfordern.';

// Express-Routen: GET zeigt die Upload-Seite, PUT nimmt die Datei an
function uploadRouter() {
  const router = express.Router();
  const roh = express.raw({ type: () => true, limit: MAX_BYTES });
  router.get('/upload/:token', (req, res) => {
    aufraeumen();
    res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'", 'X-Frame-Options': 'DENY' });
    if (!tickets.has(req.params.token)) {
      res.status(404).type('text/plain; charset=utf-8').send(UNBEKANNT);
      return;
    }
    res.type('html').send(SEITE(req.params.token));
  });
  router.put('/upload/:token', (req, res, next) => {
    // Erst das Ticket prüfen, dann lesen: Unbekannte Links kosten keinen Speicher
    aufraeumen();
    res.set('Cache-Control', 'no-store');
    const t = tickets.get(req.params.token);
    if (!t) {
      res.set('Connection', 'close').status(404).json({ fehler: UNBEKANNT });
      return;
    }
    if (t.laeuft) {
      res.set('Connection', 'close').status(409).json({ fehler: 'Über diesen Link läuft gerade schon ein Upload.' });
      return;
    }
    t.laeuft = true;
    res.on('close', () => { t.laeuft = false; });
    next();
  }, roh, (req, res) => {
    // Hat ein anderer Parser (z. B. JSON) den Inhalt schon gelesen, fehlen die Originalbytes: Link nicht verbrauchen
    if (req.body !== undefined && !Buffer.isBuffer(req.body) && !(req.body && typeof req.body === 'object' && !Object.keys(req.body).length)) {
      res.status(415).json({ fehler: 'Bitte die Datei unverändert mit Content-Type application/octet-stream senden (curl --data-binary).' });
      return;
    }
    const r = nimmDateiAn(req.params.token, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { sha256Header: req.get('X-Sha256') });
    if (r.fehler) res.status(r.status).json({ fehler: r.fehler });
    else res.json(r.ergebnis);
  });
  // Zu große Dateien (express.raw) verständlich melden
  router.use('/upload', (err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      res.status(413).json({ fehler: `Datei größer als ${MAX_BYTES / 1048576} MB.` });
      return;
    }
    next(err);
  });
  return router;
}

module.exports = {
  uploadRouter, neuesTicket, holeDatei, listeDateien, nimmDateiAn, TICKET_TTL_MS, MAX_BYTES,
  _test: {
    tickets, dateien, aufraeumen, vermesse, kuerzeZeilen, schaetzeKosten,
    MAX_ZEICHEN_DATEI, MAX_ZEICHEN_GESAMT, MAX_KOSTEN_DATEI, MAX_KOSTEN_GESAMT, MAX_DATEIEN,
  },
};
