// Gemeinsame Bausteine für Schreibvorgänge der Artikelpflege (Phase A):
// - Vorgangs-ID je eingelöstem Bestätigungscode, steht in jeder Protokollzeile
// - Pflicht-Protokoll: Lässt sich das Protokoll nicht schreiben, wird nicht (weiter) in WinMAX geschrieben
// - Sperre je Artikel über alle Schreibwerkzeuge (Felder, Teile, Bilder, Rücknahme)
// - Zeitbudget und Abbruch: Ein Aufruf hält rechtzeitig vor dem Zeitlimit von claude.ai (240 s) zwischen zwei Artikeln an
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, 'data', 'artikel-aenderungen.jsonl');
// claude.ai bricht einen Werkzeugaufruf nach 240 s ab. Ein Artikel kann im schlechtesten Fall Wartezeit auf die
// Artikel-Sperre, Warteschlange der WinMAX-Bremse, Lesen (20 s), Schreiben (60 s) und Nachlesen (20 s) brauchen –
// deshalb nach 75 s keinen neuen Artikel mehr beginnen; in der Artikel-Sperre wird vor dem Lesen erneut geprüft.
// Der theoretisch schlechteste Fall (volle Warteschlange bei jedem Aufruf) liegt darüber – praktisch hält jeder
// Stapel bei der ersten Sperre ohnehin an.
const ZEITBUDGET_MS = 75000;

function logDatei() {
  return process.env.ARTIKELPFLEGE_LOG || LOG_FILE;
}

// Pflicht-Protokoll: wirft, wenn die Zeile nicht geschrieben werden kann.
function protokolliere(eintrag) {
  const datei = logDatei();
  fs.mkdirSync(path.dirname(datei), { recursive: true });
  fs.appendFileSync(datei, JSON.stringify(eintrag) + '\n');
}

// Nur für Begleitinformationen ohne Schreibzugriff auf WinMAX (z. B. Downloads in der Vorschau)
function protokolliereLeise(eintrag) {
  try {
    protokolliere(eintrag);
  } catch (e) {
    console.error('Artikelpflege: Protokoll konnte nicht geschrieben werden:', e.message);
  }
}

// Alle Zeilen des Protokolls (defekte Zeilen werden übersprungen). Zwischengespeichert: Es wird nur der seit dem
// letzten Lesen angehängte Teil gelesen (das Protokoll wächst nur); wird die Datei kleiner, alles neu.
const cache = { datei: null, groesse: 0, rest: '', zeilen: [] };
function leseProtokoll() {
  const datei = logDatei();
  let st;
  try {
    st = fs.statSync(datei);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  if (!st.isFile()) throw new Error(`${datei} ist keine Datei`);
  if (cache.datei !== datei || st.size < cache.groesse) Object.assign(cache, { datei, groesse: 0, rest: '', zeilen: [] });
  if (st.size > cache.groesse) {
    const fd = fs.openSync(datei, 'r');
    try {
      const buf = Buffer.alloc(st.size - cache.groesse);
      fs.readSync(fd, buf, 0, buf.length, cache.groesse);
      const text = cache.rest + buf.toString('utf8');
      const teile = text.split('\n');
      cache.rest = teile.pop(); // unvollständige letzte Zeile
      for (const z of teile) {
        if (!z.trim()) continue;
        try {
          cache.zeilen.push(JSON.parse(z));
        } catch {
          /* defekte Zeile überspringen */
        }
      }
      cache.groesse = st.size;
    } finally {
      fs.closeSync(fd);
    }
  }
  return cache.zeilen.slice();
}

function berlinTeile(d) {
  const t = Object.fromEntries(new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin', year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return t;
}

// z. B. "V261109-1430-3F2A9C01": Datum und Uhrzeit (Berlin) plus 32 Bit Zufall
function neueVorgangsId(jetzt = new Date()) {
  const t = berlinTeile(jetzt);
  return `V${t.year}${t.month}${t.day}-${t.hour}${t.minute}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

// Auch ältere IDs mit 4 Zeichen Zufallsteil bleiben gültig
const VORGANG_RE = /^V\d{6}-\d{4}-[0-9A-F]{4}(?:[0-9A-F]{4})?$/;

// Uhrzeit für Ausgaben (Berlin)
function zeitText(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  const t = berlinTeile(d);
  return `${t.day}.${t.month}.20${t.year} ${t.hour}:${t.minute}:${t.second}`;
}

// "JJJJ-MM-TT", "JJJJ-MM-TT HH:MM", "TT.MM.JJJJ" oder "TT.MM.JJJJ HH:MM" (Berliner Zeit) -> Date (UTC)
function berlinZuDatum(text) {
  const s = String(text || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  let j, mo, ta, h = 0, mi = 0;
  if (m) {
    [j, mo, ta] = [m[1], m[2], m[3]].map(Number);
    if (m[4] !== undefined) [h, mi] = [Number(m[4]), Number(m[5])];
  } else {
    m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
    if (!m) throw new Error(`Zeitangabe "${s}" nicht erkannt – bitte "TT.MM.JJJJ" oder "TT.MM.JJJJ HH:MM" (Berliner Zeit)`);
    [ta, mo, j] = [m[1], m[2], m[3]].map(Number);
    if (m[4] !== undefined) [h, mi] = [Number(m[4]), Number(m[5])];
  }
  return berlinOrtszeit(j, mo, ta, h, mi, s);
}

// Berliner Ortszeit -> Date (UTC). Ungültige Tage (31.02.) werden abgelehnt, nicht verschoben.
function berlinOrtszeit(j, mo, ta, h = 0, mi = 0, text = '') {
  const alsUtc = Date.UTC(j, mo - 1, ta, h, mi);
  const p = new Date(alsUtc);
  if (h > 23 || mi > 59 || p.getUTCFullYear() !== j || p.getUTCMonth() !== mo - 1 || p.getUTCDate() !== ta) {
    throw new Error(`Zeitangabe "${text || `${ta}.${mo}.${j}`}" ungültig`);
  }
  // Versatz Berlin–UTC zweimal bestimmen, damit auch Zeiten kurz nach der Sommer-/Winterzeit-Umstellung stimmen
  const versatz = (ms) => {
    const t = berlinTeile(new Date(ms));
    return Date.UTC(2000 + Number(t.year), Number(t.month) - 1, Number(t.day), Number(t.hour), Number(t.minute)) - ms;
  };
  const vorlaeufig = alsUtc - versatz(alsUtc);
  return new Date(alsUtc - versatz(vorlaeufig));
}

// Beginn des folgenden Kalendertags (Berlin) zu einer Zeitangabe – Tage haben an Umstellungstagen 23 bzw. 25 Stunden
function berlinTagesende(text) {
  const d = berlinZuDatum(text);
  const t = berlinTeile(d);
  const folgetag = new Date(Date.UTC(2000 + Number(t.year), Number(t.month) - 1, Number(t.day) + 1));
  return berlinOrtszeit(folgetag.getUTCFullYear(), folgetag.getUTCMonth() + 1, folgetag.getUTCDate());
}

// --- Hängende Schreibzugriffe ---
// Nach einer Sperre (Artikel in WinMAX offen) läuft der Schreibauftrag in WinMAX weiter und kann noch durchgehen,
// sobald die Maske geschlossen wird. Solange darf kein neuer Schreibzugriff auf diesen Artikel folgen, sonst könnte
// der alte ihn überholen. Das Protokoll ist die Quelle (übersteht einen Neustart).
const SPERRE_FRIST_MS = 15 * 60 * 1000;

// Teile: länger sperren (doppelte Teile lassen sich über den Connector nicht entfernen)
const SPERRE_FRIST_TEILE_MS = 60 * 60 * 1000;
const ERFOLG_RE = /^(gespeichert|angelegt|erledigt)/;

function istHaengend(z) {
  return /^wartet/.test(String(z.status || '')) || z.sperre === true;
}

function sperreFrist(z) {
  return z.aktion === 'teile_anlegen' ? SPERRE_FRIST_TEILE_MS : SPERRE_FRIST_MS;
}

// Liefert Map artikelnr -> jüngste offene "wartet"-Zeile (für die angefragten Artikel). Offen ist sie innerhalb der
// Frist, solange danach kein erfolgreicher Schreibzugriff auf denselben Artikel folgt – der beweist, dass die
// Satzsperre frei war.
function offeneSperren(nummern, { jetzt = Date.now(), zeilen } = {}) {
  const gesucht = new Set([...nummern].map(String));
  const treffer = new Map();
  for (const z of zeilen || leseProtokoll()) {
    const nr = String(z.artikelnr);
    if (!gesucht.has(nr)) continue;
    if (istHaengend(z)) {
      if (Date.parse(z.zeit) >= jetzt - sperreFrist(z)) treffer.set(nr, z);
    } else if (ERFOLG_RE.test(String(z.status || ''))) {
      const offen = treffer.get(nr);
      if (!offen || !offen.vorgang || offen.vorgang !== z.vorgang) treffer.delete(nr);
    }
  }
  return treffer;
}

// Text für die Meldung
function sperreText(z) {
  return `Am ${zeitText(z.zeit)} hing ein Schreibzugriff auf diesen Artikel an einer Sperre${z.vorgang ? ` (Vorgang ${z.vorgang})` : ''} und kann noch nachträglich durchgehen. Erst klären, dass der Artikel in WinMAX bei niemandem mehr geöffnet ist (mit "Abbrechen" schließen), dann den Artikel neu lesen. Neue Schreibzugriffe auf diesen Artikel sind bis ${zeitText(new Date(Date.parse(z.zeit) + sperreFrist(z)).toISOString()).slice(11, 16)} gesperrt, außer die hängende Änderung ist inzwischen angekommen.`;
}

// --- Sperre je Artikel (alle Schreibwerkzeuge teilen sie) ---
const SPERREN = new Map();
function mitSperre(artikelnr, fn) {
  const schluessel = String(artikelnr);
  const vorher = SPERREN.get(schluessel) || Promise.resolve();
  const lauf = vorher.then(fn, fn);
  const kette = lauf.catch(() => {});
  SPERREN.set(schluessel, kette);
  kette.then(() => {
    if (SPERREN.get(schluessel) === kette) SPERREN.delete(schluessel);
  });
  return lauf;
}

// --- Zeitbudget und Abbruch ---
// anhalten() liefert null (weiter), "abgebrochen" (Client hat den Aufruf abgebrochen) oder "zeit" (Budget verbraucht)
function laufSteuerung({ signal, budgetMs = ZEITBUDGET_MS, jetzt = Date.now } = {}) {
  const ende = jetzt() + budgetMs;
  return {
    anhalten() {
      if (signal && signal.aborted) return 'abgebrochen';
      if (jetzt() > ende) return 'zeit';
      return null;
    },
  };
}

// Freigabe: Die Rückfrage von claude.ai vor jedem Schreibwerkzeug ist die Bestätigung des
// Benutzers. Die fünf Schreibwerkzeuge müssen in claude.ai deshalb auf "fragen" stehen, nicht auf "immer erlauben".
function naechsterSchritt(werkzeug, code) {
  return `Vorschau dem Benutzer zeigen und im selben Zug ${werkzeug} mit dem Code ${code} aufrufen. claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis – das ist seine Bestätigung, also NICHT zusätzlich im Chat fragen. Ausnahme: Enthält die Vorschau offene Rückfragen oder Punkte, die der Benutzer erst entscheiden muss, oder wollte er nur eine Vorschau sehen, dann zuerst klären.`;
}

const ANHALTE_TEXT = {
  zeit: 'Zeitbudget dieses Aufrufs erreicht (claude.ai bricht Werkzeugaufrufe nach 240 s ab)',
  abgebrochen: 'Aufruf wurde vom Client abgebrochen',
  sperre: 'Artikel in WinMAX gesperrt (vermutlich zum Bearbeiten geöffnet)',
  unklar: 'Ergebnis eines Artikels unklar',
  fehler: 'Fehler beim Schreiben oder Lesen',
  protokoll: 'Protokoll konnte nicht geschrieben werden',
};

// Beginn eines Vorgangs protokollieren – wirft, wenn das Protokoll nicht schreibbar ist (dann wird nichts geschrieben)
function starteVorgang({ vorgang, login, typ, artikel, anzahl, fortsetzung = false, ...rest }) {
  protokolliere({ zeit: new Date().toISOString(), login, vorgang, aktion: 'vorgang_start', typ, artikel, anzahl, fortsetzung: fortsetzung || undefined, ...rest });
}

// Ende eines Vorgangs protokollieren – liefert einen Hinweistext, falls das nicht ging (geschrieben ist dann schon)
function beendeVorgang({ vorgang, login, typ, status, erledigt, offen, grund }) {
  try {
    protokolliere({ zeit: new Date().toISOString(), login, vorgang, aktion: 'vorgang_ende', typ, status, erledigt, offen: offen && offen.length ? offen : undefined, grund });
    return null;
  } catch (e) {
    return `ACHTUNG: Das Ende des Vorgangs ${vorgang} konnte nicht protokolliert werden (${e.message}). Die einzelnen Artikel sind protokolliert.`;
  }
}

module.exports = {
  LOG_FILE,
  ZEITBUDGET_MS,
  ANHALTE_TEXT,
  VORGANG_RE,
  logDatei,
  protokolliere,
  protokolliereLeise,
  leseProtokoll,
  neueVorgangsId,
  zeitText,
  berlinZuDatum,
  berlinTagesende,
  mitSperre,
  offeneSperren,
  sperreText,
  istHaengend,
  SPERRE_FRIST_MS,
  laufSteuerung,
  starteVorgang,
  beendeVorgang,
  naechsterSchritt,
};
