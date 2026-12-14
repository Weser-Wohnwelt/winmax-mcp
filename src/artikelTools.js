// Werkzeuge für den Connector "WinMax Artikelpflege" (/artikel).
// Geschrieben wird über die XcalibuR-Schnittstelle der WinMAX-API (PUT /api/XCALIBUR/ARTIKEL)
// mit dem WinMAX-Benutzer aus WINMAX_WRITE_USER. Jede Änderung braucht vorher eine Vorschau
// (alt -> neu) und deren Bestätigungscode.
const crypto = require('crypto');
const { z } = require('zod');
const winmax = require('./winmaxClient');
const { REGELN_TEXT, pruefeArtikel } = require('./artikelRegeln');
const feldkatalog = require('./feldkatalog');
const vorschauFormat = require('./vorschauFormat');
const {
  protokolliere, neueVorgangsId, mitSperre, laufSteuerung, starteVorgang, beendeVorgang, ANHALTE_TEXT, offeneSperren, sperreText, naechsterSchritt,
} = require('./vorgang');

const MAX_ARTIKEL = 50;
const MAX_SUCHE = 50;
const VORSCHAU_TTL_MS = 15 * 60 * 1000;

// Bestätigungscodes nur im Speicher: Nach einem Neustart muss die Vorschau neu erstellt werden.
const vorschauen = new Map();

// Felder, die nie geändert werden (Schlüssel, Zeitstempel, Strukturen)
const GESPERRT = new Set([
  'A1_NR', 'A1_ANDT', 'A1_AEDT', 'A1_AETIME', 'A1_EDITABLE',
  'A2_NR', 'A2_ARTIKEL', 'A2_TEIL', 'A2_ANDT', 'A2_AEDT', 'A2_AETIME',
  'TEILE', 'XCALIBUR_REFERENCES',
]);

// Felder mit Einfluss auf Kalkulation/Bestellwerte: in der Vorschau besonders markieren
const PREISFELD = /^A[12]_(VKP\d|BEKP|NEKP|NNEKP|EKP\d?|RAB\d|SKTO\d?|KAA\d|BST|KZ|FPROV|VPROV|PROV)$/;

// Beim Anlegen nie aus einer Vorlage übernehmen: Identität, Referenzen, Zeitstempel.
// A1_BST ist das Kennzeichen/Warenherkunft (z. B. E = ohne Einkaufspreis) und wird übernommen.
const NICHT_AUS_VORLAGE = new Set([
  'A1_NR', 'A1_ANDT', 'A1_AEDT', 'A1_AETIME', 'A1_ANTIME', 'A1_EDITABLE', 'A1_VIEWED',
  'A1_VBNR', 'A1_LIEFART', 'A1_BARCODE', 'A1_CMI_REF', 'A1_PRDT',
  'TEILE', 'XCALIBUR_REFERENCES',
]);
const MAX_ANLEGEN = 20;
const MAX_TEILE = 20;

// Teilefelder, die beim Anhängen gesetzt werden dürfen (Nummern, Datumsfelder, Referenzen vergibt WinMAX)
const A2_FELDER = new Set([
  'A2_KZ', 'A2_MODELL', 'A2_AUSF', 'A2_LIEFART', 'A2_BARCODE', 'A2_BEKP', 'A2_BESTELLMENGE', 'A2_BREITE', 'A2_FLAECHE',
  'A2_GEWICHT', 'A2_HOEHE', 'A2_MENGE', 'A2_MINDESBESTAND', 'A2_TIEFE', 'A2_VKP1', 'A2_VKP2', 'A2_VKP3', 'A2_VKP4',
  'A2_DURCHMESSER', 'A2_LAYOUT', 'A2_VBNR', 'A2_COLLY', 'A2_ECO_MOBILIE', 'A2_VOLUMEN', 'A2_BEM_ENERGIELABEL',
  'A2_FREMDEKP', 'A2_VPE',
]);

// Typografische Zeichen, die das WinMAX-PHP selbst ersetzt
const PHP_ERSETZT = { '„': '"', '“': '"', '–': '-' };

function asText(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function asError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function heute() {
  return new Date().toISOString();
}

function istZahl(s) {
  return typeof s === 'string' && /^-?\d+(\.\d+)?$/.test(s.trim());
}

// Dezimalfelder (Preise, Rabatte, Maße, Mengen) per Name; dazu jedes Feld im WinMAX-Format "123.45000".
// Alle anderen Felder (Lief.-Art.-Nr., EAN, Nummern, Kennzeichen) sind Text und werden exakt verglichen.
// Liste ergänzt durch Schreibtest an einem Testartikel (WinMAX liefert diese als "26.00000")
const DEZIMALFELD = /^A[12]_(VKP\d|BEKP|NEKP|NNEKP|EKP\d?|RAB\d|SKTO\d?|KAA\d|FPROV|VPROV|VPROVWERT|ZPROV|PROV|PLANUNGSPROV|BONUSPROV|BESTELLMENGE|BESTELLWERT|BREITE|HOEHE|TIEFE|GEWICHT|MENGE|DURCHMESSER|SITZHOEHE|SITZTIEFE|VPE|MOEBELFIRST_EKP|FLAECHE|FRACHT|HSP\d|MINDESBESTAND|MINDESTWERT|NEBENKOSTEN|VOLUMEN|FREMDEKP)$/;
const WINMAX_DEZIMAL = /^-?\d+\.\d{5}$/;

function istDezimalfeld(feld, ...werte) {
  return DEZIMALFELD.test(feld) || werte.some((w) => w !== null && w !== undefined && WINMAX_DEZIMAL.test(String(w).trim()));
}

// Zahleneingabe streng prüfen und in WinMAX-Form ("1169.50") bringen.
function normalisiereZahl(neu) {
  if (typeof neu === 'number') {
    const s = String(neu);
    if (!Number.isFinite(neu) || /e/i.test(s)) throw new Error(`"${s}" ist keine gültige Zahl`);
    return s;
  }
  const t = String(neu).trim();
  if (t === '') return '';
  if (/^-?\d+$/.test(t)) return t;                                    // 1169
  if (/^-?\d+,\d+$/.test(t)) return t.replace(',', '.');              // 849,50
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(t)) return t.replace(/\./g, '').replace(',', '.'); // 1.169,00
  if (/^-?\d{1,3}(\.\d{3})+$/.test(t)) {
    throw new Error(`"${t}" ist mehrdeutig (Tausenderpunkt oder Dezimalpunkt?). Bitte z. B. 1169 oder 1169,00 schreiben`);
  }
  if (/^-?\d+\.\d+$/.test(t)) return t;                               // 799.5
  throw new Error(`"${t}" ist keine gültige Zahl. Bitte z. B. 1169 oder 1169,50 schreiben (kein englisches Format wie 1,169.00)`);
}

// Wert aus der Eingabe in die Form bringen, die WinMAX erwartet.
function normalisiere(neu, dezimal) {
  if (neu === null || neu === undefined) return '';
  return dezimal ? normalisiereZahl(neu) : String(neu);
}

// Vergleich: Dezimalfelder numerisch, alles andere als Text (rechts/links getrimmt, CHAR-Felder sind aufgefüllt)
function gleich(a, b, dezimal = false) {
  const sa = a === null || a === undefined ? '' : String(a).trim();
  const sb = b === null || b === undefined ? '' : String(b).trim();
  if (dezimal && istZahl(sa) && istZahl(sb)) return Number(sa) === Number(sb);
  return sa === sb;
}

// Gespeicherter Wert entspricht dem Sollwert? Wie gleich(), zusätzlich gilt bei Zahlenfeldern leer = 0
// (WinMAX speichert ein geleertes Zahlenfeld teils als 0.00000).
function gleichGespeichert(ist, soll, dezimal = false) {
  if (gleich(ist, soll, dezimal)) return true;
  const leerOderNull = (w) => {
    const s = w === null || w === undefined ? '' : String(w).trim();
    return s === '' || (istZahl(s) && Number(s) === 0);
  };
  return dezimal && leerOderNull(ist) && leerOderNull(soll);
}

// Was WinMAX beim Speichern aus einem Text macht (Apostrophe entfernt, typografische Zeichen ersetzt)
function wieWinmaxSpeichert(s) {
  let r = String(s).replace(/'/g, '');
  for (const [von, nach] of Object.entries(PHP_ERSETZT)) r = r.split(von).join(nach);
  return r;
}

// Einkaufspreise wie WinMAX: Rabatte nacheinander (10 % und 5 % = erst 10 %, dann vom Rest 5 %),
// Netto-Netto-EKP = Netto-EKP abzüglich Skonto. Gegen die Werte von WinMAX geprüft.
function zahlOderNull(v) {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s === '' ? 0 : Number(s);
}

function berechneNetto(werte, p = 'A1_') {
  const bekp = zahlOderNull(werte[`${p}BEKP`]);
  let nekp = bekp;
  for (let i = 1; i <= 9; i++) nekp *= 1 - zahlOderNull(werte[`${p}RAB${i}`]) / 100;
  const nnekp = nekp * (1 - zahlOderNull(werte[`${p}SKTO`]) / 100);
  return { nekp: nekp.toFixed(5), nnekp: nnekp.toFixed(5), bekp };
}

// ---- Kalkulation wie WinMAX (gegen mehrteilige Artikel in WinMAX geprüft) ----
// Teile-Kennzeichen A2_KZ: 0 = Standard (zählt zum Kopfpreis), 1 = Zusatz (Upgrade/Zubehör, zählt nicht).
// Kopf-Brutto-EK und Kopf-VKP 1–4 = Summe (Teilwert × Menge) der Standardteile.
// Teil-NNetto-EKP = Teil-Brutto-EK × Kopfrabatte (nacheinander) × (1 − Kopfskonto). KAA = VKP ÷ NNetto-EKP × 100.
const KZ_BEKANNT = { '0': 'Standard', '1': 'Zusatz' };
const KOPF_PREISFELDER = /^A1_(BEKP|RAB\d|SKTO|VKP[1-4]|NEKP|NNEKP|KAA[1-4])$/;
const TEIL_PREISFELDER = /^A2_(BEKP|VKP[1-4]|MENGE|KZ|NNEKP|KAA[1-4])$/;
const TOLERANZ = 0.005;
const HINWEIS_WINMAX = 'Bitte sicherstellen, dass der Artikel in WinMAX nicht gleichzeitig zum Bearbeiten geöffnet ist (sonst Sperre, oder die Maske überschreibt die Änderung beim Schließen).';

function fest(n) {
  return (Math.round(n * 100000) / 100000).toFixed(5);
}

function kaa(vkp, nnekp) {
  const n = zahlOderNull(nnekp);
  return n > 0 ? fest((zahlOderNull(vkp) / n) * 100) : null;
}

function fastGleich(a, b) {
  return Math.abs(zahlOderNull(a) - zahlOderNull(b)) <= TOLERANZ;
}

// Berechnet aus dem Zielzustand (Kopf + Teile) die abhängigen Werte.
// kopf: Kopffelder nach der Änderung; teile: { teilnr: Teilefelder nach der Änderung }
// opt.kopfEk: Netto-EKP/NNetto-EKP des Kopfes neu rechnen (sonst bleibt der vorhandene, z. B. mit Zusatzrabatt)
// opt.teileEk: Set der Teile, deren NNetto-EKP neu gerechnet wird (sonst bleibt der vorhandene)
function kalkulation(kopf, teile, opt = { kopfEk: true, teileEk: null }) {
  const fehler = [];
  const k = {};
  const t = {};
  let rab = 1;
  for (let i = 1; i <= 9; i++) rab *= 1 - zahlOderNull(kopf[`A1_RAB${i}`]) / 100;
  const skonto = 1 - zahlOderNull(kopf.A1_SKTO) / 100;
  const nummern = Object.keys(teile);
  const teilNeu = (nr) => !opt.teileEk || opt.teileEk.has(nr);

  if (nummern.length) {
    let bekp = 0;
    const vkp = [0, 0, 0, 0];
    for (const nr of nummern) {
      const teil = teile[nr];
      const kz = String(teil.A2_KZ ?? '').trim();
      if (!(kz in KZ_BEKANNT)) {
        fehler.push(`Teil ${nr.trim()} hat das Kennzeichen "${kz || 'leer'}" – Bedeutung unbekannt (nur Standard 0 / Zusatz 1). Bitte in WinMAX bearbeiten oder Kennzeichen klären.`);
        continue;
      }
      t[nr] = {};
      let nn = zahlOderNull(teil.A2_NNEKP);
      if (teilNeu(nr)) {
        nn = zahlOderNull(teil.A2_BEKP) * rab * skonto;
        t[nr].A2_NNEKP = fest(nn);
      }
      for (let i = 1; i <= 4; i++) {
        const x = kaa(teil[`A2_VKP${i}`], nn);
        if (x !== null) t[nr][`A2_KAA${i}`] = x;
      }
      if (kz === '0') {
        const menge = zahlOderNull(teil.A2_MENGE) || 1;
        bekp += zahlOderNull(teil.A2_BEKP) * menge;
        for (let i = 1; i <= 4; i++) vkp[i - 1] += zahlOderNull(teil[`A2_VKP${i}`]) * menge;
      }
    }
    // Summe nur, wenn Teile überhaupt einen Wert haben – sonst ist es ein eigener Kopfpreis
    // (geprüft: VKP 3/4 oft nur am Kopf, z. B. Abhol-/Aktionspreis des Gesamtprodukts)
    const teileHaben = (feld) => nummern.some((nr) => zahlOderNull(teile[nr][feld]) !== 0);
    if (teileHaben('A2_BEKP')) k.A1_BEKP = fest(bekp);
    for (let i = 1; i <= 4; i++) if (teileHaben(`A2_VKP${i}`)) k[`A1_VKP${i}`] = fest(vkp[i - 1]);
  }
  let nnekp = zahlOderNull(kopf.A1_NNEKP);
  if (opt.kopfEk) {
    const bekpKopf = 'A1_BEKP' in k ? zahlOderNull(k.A1_BEKP) : zahlOderNull(kopf.A1_BEKP);
    const nekp = bekpKopf * rab;
    nnekp = nekp * skonto;
    k.A1_NEKP = fest(nekp);
    k.A1_NNEKP = fest(nnekp);
  }
  for (let i = 1; i <= 4; i++) {
    const x = kaa(`A1_VKP${i}` in k ? k[`A1_VKP${i}`] : kopf[`A1_VKP${i}`], nnekp);
    if (x !== null) k[`A1_KAA${i}`] = x;
  }
  return { kopf: k, teile: t, fehler };
}

// Zieht nach einer Änderung (kopfNeu/teileNeu) alle abhängigen Werte nach und liefert zusätzliche Diffs.
// neueTeile: { schluessel: Teilefelder } für anzuhängende Teile (nur Kalkulation, kein Diff)
function nachziehen(artikel, kopfNeu, teileNeu, neueTeile = {}, erzwingen = false) {
  const fehler = [];
  const hinweise = [];
  const diffs = [];
  const neueBerechnet = {};
  const teileVorher = artikel.TEILE || {};
  const hatTeile = Object.keys(teileVorher).length + Object.keys(neueTeile).length > 0;
  const geaendert = (o, re) => Object.keys(o).some((f) => re.test(f));

  const kopfPreis = geaendert(kopfNeu, KOPF_PREISFELDER);
  const teilPreis = Object.values(teileNeu).some((o) => geaendert(o, TEIL_PREISFELDER)) || Object.keys(neueTeile).length > 0;
  if (!kopfPreis && !teilPreis && !erzwingen) return { fehler, hinweise, diffs, neueBerechnet };

  if (hatTeile) {
    // Kopfpreis direkt ändern nur, wenn kein Teil diesen Preis führt (sonst ist er die Teilesumme)
    const zielTeile = [
      ...Object.entries(teileVorher).map(([nr, t]) => ({ ...t, ...(teileNeu[nr] || {}) })),
      ...Object.values(neueTeile),
    ];
    for (const f of Object.keys(kopfNeu)) {
      const m = f.match(/^A1_(BEKP|VKP[1-4])$/);
      if (m && zielTeile.some((t) => zahlOderNull(t[`A2_${m[1]}`]) !== 0)) {
        fehler.push(`${f}: Der Artikel hat Teile mit diesem Preis – der Kopfwert ist die Summe der Standardteile. Bitte die Teilepreise ändern.`);
      }
    }
  }

  const kopfRabSkonto = geaendert(kopfNeu, /^A1_(RAB\d|SKTO)$/);
  const teileEk = new Set();
  for (const nr of Object.keys(teileVorher)) {
    if (erzwingen || kopfRabSkonto || geaendert(teileNeu[nr] || {}, /^A2_BEKP$/)) teileEk.add(nr);
  }
  for (const nr of Object.keys(neueTeile)) teileEk.add(nr);
  const kopfEk = erzwingen || geaendert(kopfNeu, /^A1_(BEKP|RAB\d|SKTO|NEKP|NNEKP)$/)
    || Object.values(teileNeu).some((o) => geaendert(o, /^A2_(BEKP|MENGE|KZ)$/))
    || Object.keys(neueTeile).length > 0;

  // Bisheriger Stand plausibel? (nur Hinweis)
  const vorher = kalkulation(artikel, teileVorher, { kopfEk: true, teileEk: null });
  const abweichend = Object.entries(vorher.kopf)
    .filter(([f, w]) => /^A1_(BEKP|VKP1|NEKP|NNEKP)$/.test(f) && f in artikel && !fastGleich(artikel[f], w))
    .map(([f, w]) => `${f} ${zahlOderNull(artikel[f]).toFixed(2)} (nach Kalkulation ${zahlOderNull(w).toFixed(2)})`);
  if (abweichend.length) hinweise.push(`Bisherige Werte passen nicht zur WinMAX-Kalkulation: ${abweichend.join(', ')} – evtl. Zusatzrabatt oder veraltet. Bitte prüfen.`);

  const ziel = {};
  for (const [nr, teil] of Object.entries(teileVorher)) ziel[nr] = { ...teil, ...(teileNeu[nr] || {}) };
  for (const [nr, teil] of Object.entries(neueTeile)) ziel[nr] = teil;
  const k = kalkulation({ ...artikel, ...kopfNeu }, ziel, { kopfEk, teileEk });
  fehler.push(...k.fehler);

  const setze = (teil, feld, wert, alt) => {
    const eigene = teil ? teileNeu[teil] || {} : kopfNeu;
    if (feld in eigene) {
      if (!fastGleich(eigene[feld], wert)) {
        fehler.push(`${teil ? `${teil.trim()} ` : ''}${feld} ${eigene[feld]} passt nicht zur Kalkulation (berechnet ${zahlOderNull(wert).toFixed(2)}). Berechnete Felder bitte weglassen – der Connector rechnet sie selbst.`);
      }
      return;
    }
    if (!fastGleich(alt, wert)) diffs.push({ teil: teil || null, feld, alt: alt ?? '', neu: wert, dezimal: true, preisrelevant: true, berechnet: true });
  };
  for (const [f, w] of Object.entries(k.kopf)) if (f in artikel) setze(null, f, w, artikel[f]);
  for (const [nr, o] of Object.entries(k.teile)) {
    if (neueTeile[nr]) { neueBerechnet[nr] = o; continue; }
    for (const [f, w] of Object.entries(o)) setze(nr, f, w, teileVorher[nr][f]);
  }
  return { fehler, hinweise, diffs, neueBerechnet };
}

function zeichenProbleme(s) {
  const hinweise = [];
  const fehler = [];
  if (/'/.test(s)) hinweise.push('Apostrophe (\') entfernt WinMAX beim Speichern');
  for (const ch of String(s)) {
    const code = ch.codePointAt(0);
    if (code > 0xff && !PHP_ERSETZT[ch]) {
      fehler.push(`Zeichen "${ch}" (U+${code.toString(16).toUpperCase().padStart(4, '0')}) kann WinMAX nicht speichern`);
    }
  }
  return { hinweise, fehler };
}

function kurzinfo(a) {
  return {
    artikelnr: a.A1_NR,
    bezeichnung: a.A1_BEZEICHNUNG || '',
    modell: a.A1_MODELL || '',
    lieferant: a.A1_LIEFNR || '',
    lief_artnr: a.A1_LIEFART || '',
    warengruppe: a.A1_WGRNR || '',
    vkp1: a.A1_VKP1 || '',
    teile: a.TEILE ? Object.keys(a.TEILE).length : 0,
    geaendert: a.A1_AEDT || '',
  };
}

function nurGefuellt(obj) {
  const r = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'TEILE' || k === 'XCALIBUR_REFERENCES') continue;
    if (v === null || v === undefined || String(v).trim() === '') continue;
    r[k] = v;
  }
  return r;
}

async function mitBegrenzung(liste, n, fn) {
  const ergebnis = new Array(liste.length);
  let i = 0;
  async function arbeiter() {
    while (i < liste.length) {
      const idx = i++;
      try {
        ergebnis[idx] = await fn(liste[idx]);
      } catch (e) {
        const eingabe = liste[idx];
        const artikelnr = typeof eingabe === 'string' ? eingabe : eingabe && eingabe.artikelnr ? String(eingabe.artikelnr).trim() : undefined;
        ergebnis[idx] = { artikelnr, fehler: [e.message], diffs: [], hinweise: [] };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, liste.length) }, arbeiter));
  return ergebnis;
}

// Protokollzeile nach einem Schreibzugriff: Fehler nicht werfen (geschrieben ist schon), sondern melden,
// damit der Lauf anhält.
function protokolliereNach(eintrag) {
  try {
    protokolliere(eintrag);
    return null;
  } catch (e) {
    console.error('Artikelpflege: Protokoll konnte nicht geschrieben werden:', e.message);
    return `ACHTUNG: Protokollzeile konnte nicht geschrieben werden (${e.message}) – Lauf angehalten.`;
  }
}

// Ist eine hängende Änderung (Sperre) inzwischen angekommen? Felder: alle diffs haben den neuen Wert.
// Teile: neue Teile mit denselben Bezeichnungen sind da. Ohne Nachweis: nein.
function haengendAngekommen(haengend, artikel) {
  if (!haengend || !artikel) return false;
  const feldWert = (a, d) => {
    const q = d.teil ? (a.TEILE ? a.TEILE[d.teil] : null) : a;
    return q ? q[d.feld] : undefined;
  };
  const felderOk = Array.isArray(haengend.diffs) && haengend.diffs.length
    ? haengend.diffs.every((d) => gleichGespeichert(feldWert(artikel, d), wieWinmaxSpeichert(d.neu), d.dezimal || istDezimalfeld(d.feld, feldWert(artikel, d))))
    : null;
  let teileOk = null;
  if (Array.isArray(haengend.neueTeile) && Array.isArray(haengend.teileVorher)) {
    const neu = Object.entries(artikel.TEILE || {}).filter(([nr]) => !haengend.teileVorher.includes(nr)).map(([, t]) => String(t.A2_MODELL || '').trim());
    teileOk = haengend.neueTeile.every((t) => neu.includes(String((t.felder || {}).A2_MODELL || '').trim()));
  }
  if (felderOk === null && teileOk === null) return false;
  return felderOk !== false && teileOk !== false;
}

// Ein Artikel aus einer bestätigten Änderung: vorher prüfen, schreiben, nachlesen, protokollieren.
// Liefert { ergebnis, anhalten } – anhalten: null (weiter), 'sperre', 'unklar', 'fehler' oder 'protokoll'.
async function aendereArtikel(art, { userId, vorgang, ruecknahmeVon, ruecknahmeVorgaenge, haengend }) {
  const zeit = heute();
  const log = (eintrag) => protokolliereNach({
    zeit, login: userId, vorgang, ruecknahme_von: ruecknahmeVon, ruecknahme_vorgaenge: ruecknahmeVorgaenge && ruecknahmeVorgaenge.length ? ruecknahmeVorgaenge : undefined, artikelnr: art.artikelnr, ...eintrag,
  });
  const mitLog = (ergebnis, eintrag, anhalten) => {
    const warnung = log(eintrag);
    return warnung ? { ergebnis: { ...ergebnis, protokoll: warnung }, anhalten: 'protokoll' } : { ergebnis, anhalten };
  };
  const feldWert = (artikel, d) => {
    const quelle = d.teil ? (artikel && artikel.TEILE ? artikel.TEILE[d.teil] : null) : artikel;
    return quelle ? quelle[d.feld] : undefined;
  };

  // 1. Seit der Vorschau verändert?
  let aktuell;
  try {
    aktuell = await winmax.xcrArtikel(art.artikelnr);
  } catch (e) {
    return mitLog(
      { artikelnr: art.artikelnr, status: 'nicht gespeichert', grund: `Artikel konnte vorher nicht gelesen werden: ${e.message}` },
      { status: 'nicht gespeichert', grund: e.message, diffs: art.diffs },
      'fehler'
    );
  }
  if (!aktuell) {
    return mitLog(
      { artikelnr: art.artikelnr, status: 'nicht gespeichert', grund: 'Artikel nicht mehr vorhanden' },
      { status: 'nicht gespeichert', grund: 'Artikel nicht mehr vorhanden', diffs: art.diffs },
      null
    );
  }
  // Hängt noch ein früherer Schreibzugriff (Sperre)? Dann nicht schreiben – außer er ist inzwischen angekommen.
  if (haengend) {
    if (!haengendAngekommen(haengend, aktuell)) {
      return mitLog(
        { artikelnr: art.artikelnr, status: 'nicht ausgeführt – hängende Änderung', grund: sperreText(haengend) },
        { status: 'nicht ausgeführt (hängende Änderung)', grund: `wartet seit ${haengend.zeit}${haengend.vorgang ? ` (${haengend.vorgang})` : ''}`, diffs: art.diffs },
        'sperre'
      );
    }
  }
  const konflikte = art.diffs.filter((d) => feldWert(aktuell, d) === undefined || !gleich(feldWert(aktuell, d), d.alt, d.dezimal));
  if (konflikte.length) {
    return mitLog(
      { artikelnr: art.artikelnr, status: 'übersprungen', grund: 'seit der Vorschau in WinMAX geändert', felder: konflikte.map((d) => d.feld) },
      { status: 'konflikt', diffs: art.diffs },
      null
    );
  }

  // 2. Schreiben
  const kopf = {};
  const teile = {};
  for (const d of art.diffs) {
    if (d.teil) {
      teile[d.teil] = teile[d.teil] || { A2_AEDT: 'x' }; // A2_AEDT setzt WinMAX auf heute
      teile[d.teil][d.feld] = d.neu;
    } else {
      kopf[d.feld] = d.neu;
    }
  }
  const liefnr = kopf.A1_LIEFNR !== undefined ? kopf.A1_LIEFNR : aktuell.A1_LIEFNR;
  const payload = {
    [art.artikelnr]: { A1_LIEFNR: liefnr, ...kopf, A1_AEDT: 'x', ...(Object.keys(teile).length ? { TEILE: teile } : {}) },
  };
  let schreibFehler = null;
  let sperre = false;
  try {
    await winmax.xcrArtikelAendern(payload);
  } catch (e) {
    schreibFehler = e.message;
    sperre = e instanceof winmax.SperrVerdacht;
  }

  // 3. Nachlesen – auch nach einem Fehler, denn WinMAX kann trotzdem Teile geschrieben haben
  let nachher = null;
  let leseFehler = null;
  try {
    nachher = await winmax.xcrArtikel(art.artikelnr);
  } catch (e) {
    leseFehler = e.message;
  }

  let status;
  let abweichungen = [];
  if (!nachher) {
    status = sperre ? 'wartet – Artikel in WinMAX gesperrt, Nachlesen fehlgeschlagen' : 'unklar – bitte in WinMAX prüfen';
  } else {
    // Zahlenfeld auch dann, wenn WinMAX den gespeicherten Wert im Dezimalformat zurückgibt
    const neuOk = (d) => gleichGespeichert(feldWert(nachher, d), wieWinmaxSpeichert(d.neu), d.dezimal || istDezimalfeld(d.feld, feldWert(nachher, d)));
    const altOk = (d) => gleich(feldWert(nachher, d), d.alt, d.dezimal);
    abweichungen = art.diffs.filter((d) => !neuOk(d)).map((d) => ({
      teil: d.teil, feld: d.feld, alt: d.alt, erwartet: d.neu, gespeichert: feldWert(nachher, d) ?? null,
    }));
    if (!abweichungen.length) status = 'gespeichert';
    else if (sperre) status = 'wartet – Artikel in WinMAX gesperrt, Änderung kann nachträglich durchgehen';
    else if (art.diffs.every(altOk)) status = 'nicht gespeichert';
    else status = 'teilweise gespeichert – bitte prüfen';
  }
  const grund = [schreibFehler && `WinMAX: ${schreibFehler}`, leseFehler && `Nachlesen: ${leseFehler}`].filter(Boolean).join(' | ') || undefined;
  let anhalten = null;
  if (status !== 'gespeichert') anhalten = sperre ? 'sperre' : status.startsWith('unklar') || status.startsWith('teilweise') ? 'unklar' : 'fehler';
  return mitLog(
    { artikelnr: art.artikelnr, status, felder: art.diffs.length, abweichungen, grund },
    { status, diffs: art.diffs, abweichungen, grund },
    anhalten
  );
}

// Bestätigte Änderungen nacheinander ausführen (artikel_aendern und Rücknahme). Hält beim ersten Problem an
// und zwischen zwei Artikeln, wenn das Zeitbudget verbraucht ist oder der Client abbricht.
async function fuehreAenderungenAus(liste, { userId, vorgang, steuerung, ruecknahmeVon, ruecknahmeVorgaenge }) {
  const ergebnisse = [];
  let anhalten = null;
  let i = 0;
  for (; i < liste.length; i++) {
    const stopp = steuerung.anhalten();
    if (stopp) {
      anhalten = stopp;
      break;
    }
    const art = liste[i];
    const r = await mitSperre(art.artikelnr, () => {
      // Während des Wartens auf die Artikel-Sperre kann das Budget abgelaufen sein: dann den Artikel nicht anfassen
      const spaet = steuerung.anhalten();
      if (spaet) return { unberuehrt: true, anhalten: spaet };
      // Hängende Schreibzugriffe erst hier (in der Sperre) bestimmen, damit kein paralleler Lauf dazwischenkommt
      let haengend;
      try {
        haengend = offeneSperren([art.artikelnr]).get(String(art.artikelnr));
      } catch (e) {
        return { unberuehrt: true, anhalten: 'protokoll' };
      }
      return aendereArtikel(art, { userId, vorgang, ruecknahmeVon, ruecknahmeVorgaenge, haengend });
    });
    if (r.unberuehrt) {
      anhalten = r.anhalten;
      break;
    }
    ergebnisse.push(r.ergebnis);
    if (r.anhalten) {
      anhalten = r.anhalten;
      i++;
      break;
    }
  }
  return { ergebnisse, offen: liste.slice(i), anhalten };
}

function zaehleStatus(ergebnisse) {
  const zaehle = (s) => ergebnisse.filter((e) => e.status === s || e.status.startsWith(s)).length;
  return {
    gespeichert: zaehle('gespeichert'),
    nicht_gespeichert: zaehle('nicht gespeichert'),
    teilweise: zaehle('teilweise'),
    unklar: zaehle('unklar'),
    wartet: zaehle('wartet'),
    uebersprungen: zaehle('übersprungen'),
  };
}

// Texte für einen angehaltenen Lauf
// quelle: bei Vorschauen aus dem Lieferanten-Abgleich { aufruf } – dann führt der nächste Schritt zurück zum Abgleich
// (Werte kommen wieder aus der Datei, nicht abgetippt)
function anhalteAngaben(anhalten, offen, code, ablauf, werkzeug, quelle = null) {
  if (!anhalten) return {};
  const angaben = { angehalten: ANHALTE_TEXT[anhalten] || anhalten };
  if (!offen.length) return angaben;
  angaben.nicht_ausgefuehrt = offen;
  if (anhalten === 'zeit' && code) {
    angaben.fortsetzen = `Noch ${offen.length} Artikel offen. Sie gehören zur bereits bestätigten Vorschau: ${werkzeug} mit demselben Code ${code} erneut aufrufen (gültig bis ${new Date(ablauf).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' })}). Der Inhalt ist unverändert bestätigt; dem Benutzer kurz den Zwischenstand nennen.`;
  } else if (quelle && quelle.aufruf) {
    angaben.naechster_schritt = `Die restlichen Artikel wurden NICHT ausgeführt. Erst die Ursache mit dem Benutzer klären (z. B. Artikel in WinMAX schließen), dann dieselbe Abgleich-Seite neu erstellen: ${quelle.aufruf}${quelle.abSeite ? `, ab_artikelnr="${quelle.abSeite}"` : ''}. Sie zeigt den fehlgeschlagenen und die nicht ausgeführten Artikel erneut (bereits gespeicherte nicht mehr); danach mit den weiteren Seiten fortfahren, wie die neue Vorschau sie unter "weiter" nennt. Werte NICHT abtippen und nicht über artikel_aendern_vorschau nachbauen – sie kommen wieder aus der Datei.`;
  } else {
    angaben.naechster_schritt = 'Die restlichen Artikel wurden NICHT ausgeführt. Erst die Ursache mit dem Benutzer klären (z. B. Artikel in WinMAX schließen), dann eine neue Vorschau für diese Artikel erstellen – bereits gespeicherte erscheinen dort als "ohne Änderung".';
  }
  return angaben;
}

function aufraeumen() {
  const jetzt = Date.now();
  for (const [code, v] of vorschauen) if (jetzt > v.ablauf) vorschauen.delete(code);
}

// Neue Vorschau ablegen; höchstens MAX_VORSCHAUEN offen (älteste fallen zuerst weg)
const MAX_VORSCHAUEN = 200;
function speichereVorschau(code, eintrag) {
  aufraeumen();
  vorschauen.set(code, eintrag);
  while (vorschauen.size > MAX_VORSCHAUEN) vorschauen.delete(vorschauen.keys().next().value);
}

function de2(n) {
  return Number(n).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Vergleicht die Kalkulation nach der Änderung mit den Kalkulationsfaktoren (KAA) des Lieferanten.
// Nur Hinweis: Verkaufspreise entscheidet der Benutzer (Marktpreis, Rundung, Aktionen).
async function kalkulationsHinweise(artikel, diffs) {
  const kopf = diffs.filter((d) => !d.teil);
  const ekGeaendert = kopf.some((d) => /^A1_(BEKP|RAB\d|SKTO|NEKP|NNEKP)$/.test(d.feld));
  const vkpGeaendert = new Set(kopf.filter((d) => /^A1_VKP\d$/.test(d.feld)).map((d) => d.feld.slice(-1)));
  if (!ekGeaendert && !vkpGeaendert.size) return [];
  let vorgabe = {};
  try {
    vorgabe = feldkatalog.lieferantenKaa(await feldkatalog.lieferantDetail(artikel.A1_LIEFNR));
  } catch {
    return ['Kalkulationsvergleich mit den Vorgaben des Lieferanten nicht möglich (Lieferantendaten nicht abrufbar).'];
  }
  const wert = (feld) => {
    const d = kopf.find((x) => x.feld === feld);
    return zahlOderNull(d ? d.neu : artikel[feld]);
  };
  const nnekp = wert('A1_NNEKP');
  const hinweise = [];
  for (const [i, kaaV] of Object.entries(vorgabe)) {
    if (!ekGeaendert && !vkpGeaendert.has(i)) continue;
    const vkp = wert(`A1_VKP${i}`);
    if (!(nnekp > 0) || !(vkp > 0)) continue;
    const kaaIst = (vkp / nnekp) * 100;
    if (Math.abs(kaaIst - kaaV) / kaaV > 0.05) {
      hinweise.push(`Kalkulation VKP ${i}: ergibt KAA ${de2(kaaIst)}, Vorgabe des Lieferanten ${artikel.A1_LIEFNR} ist KAA ${de2(kaaV)} → VKP ${i} nach Vorgabe ${de2((nnekp * kaaV) / 100)} (nur Hinweis)`);
    }
  }
  return hinweise;
}

// Erklärt Kennzeichen-Änderungen (A1_BST) – z. B. Löschen/Sperren/Auslauf statt Löschen des Artikels
function kennzeichenHinweise(kat, diffs) {
  const d = diffs.find((x) => !x.teil && x.feld === 'A1_BST');
  if (!d) return [];
  const liste = kat && kat.listen.ARTIKELKENNZEICHEN;
  const text = (c) => (liste && liste.get(String(c).trim())) || String(c).trim() || 'leer';
  const h = [`Artikelkennzeichen: ${text(d.alt)} → ${text(d.neu)}`];
  if (/^[LS9]$/.test(String(d.neu).trim())) h.push('Löschen/Sperren/Auslauf wird in WinMAX über das Kennzeichen gesteuert – der Artikel selbst bleibt erhalten (der Connector löscht keine Artikel).');
  return h;
}

// Anzeigename aus dem WinMAX-Feldkatalog (nur wenn bekannt)
function anzeige(kat, feld) {
  const n = feldkatalog.anzeigeName(kat, feld);
  return n ? { bezeichnung: n } : {};
}

// Teilemerker-Text für Meldungen (aus WinMAX, sonst nur die bekannten)
function kzText(kat) {
  const liste = kat && kat.listen.TEILEMERKER;
  return liste ? [...liste.entries()].map(([k, v]) => `${k} = ${v}`).join(', ') : '0 = Standard, 1 = Zusatz';
}

// Prüft eine gewünschte Änderung gegen den aktuellen Artikel und liefert die Feld-Differenzen.
// kat (optional): Feldkatalog aus WinMAX – prüft änderbar, Länge, Typ und gültige Codes.
function vergleiche(artikel, felder, teile, neuBerechnen = false, kat = null) {
  const diffs = [];
  const fehler = [];
  const hinweise = [];
  const katalogPruefung = (key, neu, praefix = '') => {
    const p = feldkatalog.pruefeWert(kat, key, neu);
    fehler.push(...p.fehler.map((f) => `${praefix}${f}`));
    hinweise.push(...p.hinweise.map((h) => `${praefix}${h}`));
    return p.fehler.length === 0;
  };

  // Ein Feld je Artikel bzw. Teil nur einmal (auch nicht in anderer Groß-/Kleinschreibung)
  function doppelt(objekt, praefix) {
    const gesehen = new Set();
    let ok = true;
    for (const feld of Object.keys(objekt || {})) {
      const key = feld.toUpperCase();
      if (gesehen.has(key)) { fehler.push(`${praefix}${key} ist mehrfach angegeben`); ok = false; }
      gesehen.add(key);
    }
    return !ok;
  }

  if (!doppelt(felder, '')) {
    for (const [feld, wert] of Object.entries(felder || {})) {
      const key = feld.toUpperCase();
      if (GESPERRT.has(key)) { fehler.push(`${key} darf nicht geändert werden`); continue; }
      if (!key.startsWith('A1_')) { fehler.push(`${key}: Artikelfelder beginnen mit A1_ (Teilefelder über "teile")`); continue; }
      if (!(key in artikel)) { fehler.push(`${key} gibt es beim Artikel nicht`); continue; }
      const dezimal = istDezimalfeld(key, artikel[key]);
      let neu;
      try { neu = normalisiere(wert, dezimal); } catch (e) { fehler.push(`${key}: ${e.message}`); continue; }
      const zp = zeichenProbleme(neu);
      fehler.push(...zp.fehler.map((f) => `${key}: ${f}`));
      hinweise.push(...zp.hinweise.map((h) => `${key}: ${h}`));
      if (gleich(artikel[key], neu, dezimal)) continue;
      katalogPruefung(key, neu);
      diffs.push({ teil: null, feld: key, ...anzeige(kat, key), alt: artikel[key] ?? '', neu, dezimal, preisrelevant: PREISFELD.test(key) });
      if (key === 'A1_LIEFNR') hinweise.push('A1_LIEFNR: Lieferant wird gewechselt');
    }

  }

  for (const [teilnr, tfelder] of Object.entries(teile || {})) {
    const teil = artikel.TEILE && artikel.TEILE[teilnr];
    if (!teil) { fehler.push(`Teil ${teilnr} gibt es bei Artikel ${artikel.A1_NR} nicht (vorhanden: ${Object.keys(artikel.TEILE || {}).join(', ') || 'keine'})`); continue; }
    if (doppelt(tfelder, `${teilnr} `)) continue;
    for (const [feld, wert] of Object.entries(tfelder || {})) {
      const key = feld.toUpperCase();
      if (GESPERRT.has(key)) { fehler.push(`${teilnr} ${key} darf nicht geändert werden`); continue; }
      if (!key.startsWith('A2_')) { fehler.push(`${teilnr} ${key}: Teilefelder beginnen mit A2_`); continue; }
      if (!(key in teil)) { fehler.push(`${teilnr} ${key} gibt es beim Teil nicht`); continue; }
      const dezimal = istDezimalfeld(key, teil[key]);
      let neu;
      try { neu = normalisiere(wert, dezimal); } catch (e) { fehler.push(`${teilnr} ${key}: ${e.message}`); continue; }
      const zp = zeichenProbleme(neu);
      fehler.push(...zp.fehler.map((f) => `${teilnr} ${key}: ${f}`));
      hinweise.push(...zp.hinweise.map((h) => `${teilnr} ${key}: ${h}`));
      if (gleich(teil[key], neu, dezimal)) continue;
      if (key !== 'A2_KZ') katalogPruefung(key, neu, `${teilnr} `);
      diffs.push({ teil: teilnr, feld: key, ...anzeige(kat, key), alt: teil[key] ?? '', neu, dezimal, preisrelevant: PREISFELD.test(key) });
    }
    const kz = diffs.find((d) => d.teil === teilnr && d.feld === 'A2_KZ');
    if (kz && !(String(kz.neu).trim() in KZ_BEKANNT)) {
      fehler.push(`${teilnr} A2_KZ: Der Connector setzt nur 0 (Standard) oder 1 (Zusatz) – wie WinMAX bei anderen Merkern (${kzText(kat)}) den Kopfpreis rechnet, ist nicht belegt. Diese bitte in WinMAX setzen.`);
    }
  }

  // Abhängige Werte (Netto-EKP, Kopfsummen aus Standardteilen, KAA) wie WinMAX nachziehen
  const kopfNeu = Object.fromEntries(diffs.filter((d) => !d.teil).map((d) => [d.feld, d.neu]));
  const teileNeu = {};
  for (const d of diffs.filter((x) => x.teil)) (teileNeu[d.teil] = teileNeu[d.teil] || {})[d.feld] = d.neu;
  const nz = nachziehen(artikel, kopfNeu, teileNeu, {}, neuBerechnen);
  fehler.push(...nz.fehler);
  hinweise.push(...nz.hinweise);
  diffs.push(...nz.diffs);
  return { diffs, fehler, hinweise };
}

// Änderungsvorschau bauen (artikel_aendern_vorschau und Lieferanten-Abgleich). artikelQuelle: optional Map
// artikelnr -> frisch gelesener Artikel. toleriereFehler (Abgleich): fehlerhafte Kopffelder einzeln weglassen und
// melden; nur wenn das nicht reicht, den ganzen Artikel – nie stillschweigend. quelle: Herkunft (Abgleich) für
// den nächsten Schritt nach einem Anhalten.
const FELD_AM_ANFANG = /^(A1_[A-Z0-9_]+)\b/;
// Felder, die nur gemeinsam geschrieben werden dürfen (Aufrücken; Ausstattung wandert in die Zusatzinformation)
const ZUSAMMEN = [['A1_AUS1', 'A1_AUS2', 'A1_AUS3', 'A1_BEMA']];
// Felder, die die Kalkulation auslösen – bei Kalkulationsfehlern ohne Feldbezug zuerst diese zurückhalten
const KALK_FELD = /^A1_(BEKP|NEKP|NNEKP|RAB\d|SKTO\d?|VKP\d|KAA\d)$/;
function wertKurz(w) {
  const s = String(w ?? '').replace(/\s+/g, ' ').trim();
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}
function vergleicheTolerant(artikel, aend, kat) {
  let felder = { ...(aend.felder || {}) };
  let v = vergleiche(artikel, felder, aend.teile, !!aend.neuBerechnen, kat);
  const zurueck = [];
  for (let runde = 0; runde < 4 && v.fehler.length; runde++) {
    const ohneBezug = v.fehler.filter((f) => !FELD_AM_ANFANG.test(f));
    let schlecht;
    let grundOhneBezug = '';
    if (ohneBezug.length) {
      // Fehler ohne Feldbezug kommen aus der Kalkulation: erst die preisführenden Felder zurückhalten,
      // reicht das nicht, fällt der ganze Artikel weg
      const kalk = Object.keys(felder).filter((k) => KALK_FELD.test(k.toUpperCase()));
      if (!kalk.length) break;
      schlecht = new Set(kalk.map((k) => k.toUpperCase()));
      grundOhneBezug = `Kalkulation: ${ohneBezug.join(' ')}`;
    } else {
      schlecht = new Set(v.fehler.map((f) => f.match(FELD_AM_ANFANG)[1]));
    }
    for (const gruppe of ZUSAMMEN) if (gruppe.some((g) => schlecht.has(g))) for (const g of gruppe) schlecht.add(g);
    const raus = Object.keys(felder).filter((k) => schlecht.has(k.toUpperCase()));
    if (!raus.length) break;
    for (const k of raus) {
      const key = k.toUpperCase();
      const grund = v.fehler.filter((f) => f.startsWith(key)).join(' ') || grundOhneBezug || 'gehört zu einem zurückgehaltenen Feld (Ausführungen und Zusatzinformation nur gemeinsam)';
      zurueck.push({ feld: key, alt: wertKurz(artikel[key]), neu: wertKurz(felder[k]), grund });
      delete felder[k];
    }
    if (!Object.keys(felder).length && !Object.keys(aend.teile || {}).length) {
      return { diffs: [], fehler: v.fehler, hinweise: v.hinweise, zurueckgehalten: zurueck };
    }
    v = vergleiche(artikel, felder, aend.teile, !!aend.neuBerechnen, kat);
  }
  return { ...v, zurueckgehalten: zurueck };
}

async function baueAenderungsVorschau(aenderungen, { userId, artikelQuelle = null, toleriereFehler = false, quelle = null } = {}) {
  aufraeumen();
  const doppelt = aenderungen.map((a) => a.artikelnr.trim()).filter((nr, i, arr) => arr.indexOf(nr) !== i);
  if (doppelt.length) return { fehler: `Artikel mehrfach angegeben: ${[...new Set(doppelt)].join(', ')}. Bitte je Artikel einen Eintrag.` };

  const kat = await feldkatalog.katalog();
  let haengendVorschau = new Map();
  try {
    haengendVorschau = offeneSperren(aenderungen.map((a) => a.artikelnr.trim()));
  } catch { /* nur Hinweis */ }
  const ergebnisse = await mitBegrenzung(aenderungen, 5, async (aend) => {
    const nr = aend.artikelnr.trim();
    if (!Object.keys(aend.felder || {}).length && !Object.keys(aend.teile || {}).length && !aend.neuBerechnen) {
      return { artikelnr: nr, fehler: ['Weder felder noch teile noch neuBerechnen angegeben'], diffs: [], hinweise: [] };
    }
    const artikel = artikelQuelle && artikelQuelle.has(nr) ? artikelQuelle.get(nr) : await winmax.xcrArtikel(nr);
    if (!artikel) return { artikelnr: nr, fehler: ['Artikel nicht gefunden'], diffs: [], hinweise: [] };
    await feldkatalog.frischeListen(kat, [
      ...Object.entries(aend.felder || {}).map(([k, w]) => [k.toUpperCase(), w]),
      ...Object.values(aend.teile || {}).flatMap((t) => Object.entries(t || {}).map(([k, w]) => [k.toUpperCase(), w])),
    ]);
    const v = toleriereFehler ? vergleicheTolerant(artikel, aend, kat) : vergleiche(artikel, aend.felder, aend.teile, !!aend.neuBerechnen, kat);
    if (toleriereFehler && v.fehler.length) {
      // Ganzer Artikel zurückgehalten: sagen, welche Änderungen damit fehlen
      v.geplant = Object.entries(aend.felder || {}).map(([k, w]) => `${k.toUpperCase()} "${wertKurz(artikel[k.toUpperCase()])}" → "${wertKurz(w)}"`);
    }
    if (haengendVorschau.has(nr)) v.hinweise.push(`ACHTUNG: ${sperreText(haengendVorschau.get(nr))}`);
    v.hinweise.push(...await kalkulationsHinweise(artikel, v.diffs));
    v.hinweise.push(...kennzeichenHinweise(kat, v.diffs));
    // Pflegeregeln: Befunde vorher und nachher (nur Kopffelder), damit sichtbar wird, ob die Änderung hilft
    const nachher = { ...artikel };
    for (const d of v.diffs) if (!d.teil) nachher[d.feld] = d.neu;
    const schluessel = (b) => b.id || `${b.feld}|${b.regel}`;
    const vorherBefunde = new Map(pruefeArtikel(artikel).map((b) => [schluessel(b), b]));
    const vorher = new Set(vorherBefunde.keys());
    const danach = pruefeArtikel(nachher);
    const regeln = {
      behoben: [...vorher].filter((k) => !danach.some((b) => schluessel(b) === k)).map((k) => `${vorherBefunde.get(k).feld}: ${vorherBefunde.get(k).regel}`),
      neu: danach.filter((b) => !vorher.has(schluessel(b))).map((b) => `${b.feld}: ${b.regel}`),
      bleiben: danach.filter((b) => vorher.has(schluessel(b))).length,
    };
    return {
      artikelnr: nr,
      bezeichnung: [artikel.A1_BEZEICHNUNG, artikel.A1_MODELL].filter(Boolean).join(' '),
      lieferant: artikel.A1_LIEFNR,
      regeln,
      nachher: { A1_VOLUMEN: nachher.A1_VOLUMEN, A1_BREITE: nachher.A1_BREITE, A1_HOEHE: nachher.A1_HOEHE, A1_TIEFE: nachher.A1_TIEFE },
      ...v,
    };
  });

  const mitFehler = ergebnisse.filter((e) => e.fehler && e.fehler.length);
  const mitAenderung = ergebnisse.filter((e) => !(e.fehler && e.fehler.length) && e.diffs.length);
  const ohneAenderung = ergebnisse.filter((e) => !(e.fehler && e.fehler.length) && !e.diffs.length).map((e) => e.artikelnr);

  let code = null;
  if (mitAenderung.length && (!mitFehler.length || toleriereFehler)) {
    code = crypto.randomBytes(4).toString('hex').toUpperCase();
    speichereVorschau(code, {
      typ: 'aendern',
      userId,
      quelle: quelle || undefined,
      ablauf: Date.now() + VORSCHAU_TTL_MS,
      artikel: mitAenderung.map((e) => ({ artikelnr: e.artikelnr, lieferant: e.lieferant, diffs: e.diffs })),
      details: Object.fromEntries(mitAenderung.map((e) => [e.artikelnr, { artikelnr: e.artikelnr, bezeichnung: e.bezeichnung, diffs: e.diffs, hinweise: e.hinweise, pflegeregeln: e.regeln }])),
    });
  }

  const kurz = vorschauFormat.formatiereAenderungen(mitAenderung);
  return {
    status: mitFehler.length && !code
      ? 'FEHLER – bitte korrigieren und neue Vorschau erstellen (kein Code vergeben)'
      : code
        ? 'VORSCHAU – noch nichts geändert. Weiter siehe naechster_schritt.'
        : 'Keine Änderungen nötig – alle Werte sind bereits so gespeichert.',
    bestaetigungscode: code,
    naechster_schritt: code ? naechsterSchritt('artikel_aendern', code) : undefined,
    hinweis_winmax: code ? HINWEIS_WINMAX : undefined,
    feldkatalog: feldkatalog.katalogHinweis(kat),
    gueltig_bis: code ? new Date(Date.now() + VORSCHAU_TTL_MS).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }) : null,
    artikel_mit_aenderung: mitAenderung.length,
    felder_gesamt: mitAenderung.reduce((n, e) => n + e.diffs.length, 0),
    preisrelevante_felder: mitAenderung.reduce((n, e) => n + e.diffs.filter((d) => d.preisrelevant).length, 0),
    auffaellig: kurz.auffaellig.length ? kurz.auffaellig : undefined,
    gleiche_aenderungen: kurz.gleiche_aenderungen.length ? kurz.gleiche_aenderungen : undefined,
    aenderungen: kurz.aenderungen,
    hinweise: kurz.hinweise,
    pflegeregeln: mitAenderung.length ? kurz.pflegeregeln : undefined,
    bezeichnungen: mitAenderung.length > 1 ? Object.fromEntries(mitAenderung.map((e) => [e.artikelnr, e.bezeichnung])) : mitAenderung.map((e) => `${e.artikelnr} ${e.bezeichnung}`)[0],
    [toleriereFehler ? 'nicht_uebernommen' : 'fehler']: mitFehler.length || !toleriereFehler
      ? mitFehler.map((e) => ({ artikelnr: e.artikelnr, fehler: e.fehler, damit_nicht_geaendert: e.geplant && e.geplant.length ? e.geplant : undefined }))
      : undefined,
    felder_zurueckgehalten: toleriereFehler && ergebnisse.some((e) => !(e.fehler && e.fehler.length) && e.zurueckgehalten && e.zurueckgehalten.length)
      ? ergebnisse.filter((e) => !(e.fehler && e.fehler.length) && e.zurueckgehalten && e.zurueckgehalten.length)
        .map((e) => `${e.artikelnr}: ${e.zurueckgehalten.map((z) => `${z.feld} "${z.alt}" → "${z.neu}" NICHT übernommen (${z.grund})`).join('; ')}`)
      : undefined,
    ohne_aenderung: ohneAenderung,
    details: code ? 'Volle Vorschau einzelner Artikel (alle Felder als Objekt): artikel_vorschau_details mit diesem Code.' : undefined,
  };
}

function registerArtikelTools(server, { userId }) {
  server.registerTool(
    'artikel_lesen',
    {
      title: 'Artikel lesen (alle Felder)',
      description:
        'Liefert einen WinMAX-Artikel mit allen Stammfeldern (A1_…) und seinen Teilen (A2_…), so wie sie über die XcalibuR-Schnittstelle geändert werden können. Leere Felder werden weggelassen, außer alleFelder=true.',
      inputSchema: {
        artikelnr: z.string().describe('WinMAX-Artikelnummer (A1_NR), z. B. 50000002'),
        alleFelder: z.boolean().optional().describe('true = auch leere Felder anzeigen (z. B. um Feldnamen zu finden)'),
      },
    },
    async ({ artikelnr, alleFelder }) => {
      const a = await winmax.xcrArtikel(artikelnr.trim());
      if (!a) return asError(`Artikel ${artikelnr} nicht gefunden.`);
      const teile = {};
      for (const [nr, t] of Object.entries(a.TEILE || {})) teile[nr] = alleFelder ? t : nurGefuellt(t);
      return asText({ artikel: alleFelder ? { ...a, TEILE: undefined, XCALIBUR_REFERENCES: undefined } : nurGefuellt(a), teile });
    }
  );

  server.registerTool(
    'artikel_suchen',
    {
      title: 'Artikel suchen',
      description:
        `Sucht WinMAX-Artikel per Suchbegriff (wie die XcalibuR-Artikelsuche) oder listet Artikel eines Lieferanten und/oder einer Warengruppe. Liefert je Artikel Nummer, Bezeichnung, Modell, Lieferant, Lief.-Art.-Nr., Warengruppe, VKP1. Höchstens ${MAX_SUCHE} Artikel je Aufruf; für weitere "ab" erhöhen.`,
      inputSchema: {
        suchbegriff: z.string().optional().describe('Freier Suchbegriff, z. B. Modellname "Emily"'),
        lieferant: z.string().optional().describe('Lieferantennummer, z. B. 1001'),
        warengruppe: z.string().optional().describe('Warengruppennummer, z. B. 1020'),
        anzahl: z.number().int().min(1).max(MAX_SUCHE).optional().describe(`Anzahl Treffer (Standard 25, max. ${MAX_SUCHE})`),
        ab: z.number().int().min(0).optional().describe('Überspringen (für die nächste Seite)'),
      },
    },
    async ({ suchbegriff, lieferant, warengruppe, anzahl = 25, ab = 0 }) => {
      if (suchbegriff && suchbegriff.trim()) {
        // Lieferant/Warengruppe filtert WinMAX selbst (ARTIKELSUCHE ?LIEFNR / ?WGRNR)
        const nummern = await winmax.xcrArtikelsuche(suchbegriff.trim(), { lieferant: lieferant && lieferant.trim(), warengruppe: warengruppe && warengruppe.trim() });
        const artikel = await mitBegrenzung(nummern.slice(ab, ab + anzahl), 5, async (nr) => {
          const a = await winmax.xcrArtikel(nr);
          return a ? kurzinfo(a) : { artikelnr: nr, fehler: ['nicht gefunden'] };
        });
        return asText({ treffer_gesamt: nummern.length, angezeigt: artikel.length, ab, artikel });
      }
      if (!lieferant && !warengruppe) return asError('Bitte suchbegriff, lieferant oder warengruppe angeben.');
      const liste = await winmax.xcrArtikelListe(lieferant || '*', warengruppe || '*', anzahl, ab);
      return asText({ angezeigt: liste.length, ab, artikel: liste.map(kurzinfo) });
    }
  );

  server.registerTool(
    'artikel_aendern_vorschau',
    {
      title: 'Artikeländerung vorbereiten (Vorschau)',
      description:
        `Erster Schritt jeder Artikeländerung. Prüft die gewünschten Änderungen gegen die aktuellen WinMAX-Daten und liefert einen Bestätigungscode. Es wird noch NICHTS geändert. Die Vorschau ist verlustfrei verdichtet: "auffaellig" (Feld geleert, EAN/Lief.-Art.-Nr. überschrieben, Warengruppe/Kennzeichen/Webshop/MwSt wechselt, Artikelart geändert?, Maße/Gewicht/Volumen über 20 % anders, unplausibles Volumen, Kalkulation abweichend, neue Regelbefunde), "gleiche_aenderungen" (dieselbe Änderung bei mehreren Artikeln, mit allen Artikelnummern) und "aenderungen" (alle übrigen Änderungen einzeln: Artikel | Feld | alt → neu; [Preis] = preisrelevant). Zeige dem Benutzer immer "auffaellig" und "hinweise" vollständig und alle Zeilen mit [Preis]; die übrigen Zeilen vollständig oder bei großen Stapeln zusammengefasst mit Angebot, sie ganz zu zeigen. Alle Felder eines Artikels als Objekt: artikel_vorschau_details. Danach zeigst du dem Benutzer die Vorschau und rufst im selben Zug artikel_aendern mit dem Code auf: claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis, das ist seine Bestätigung – frage NICHT zusätzlich im Chat. Erst klären statt ausführen, wenn die Vorschau Fehler oder offene Rückfragen enthält (RÜCKFRAGE, Entscheidung nötig) oder der Benutzer nur eine Vorschau sehen wollte. Höchstens ${MAX_ARTIKEL} Artikel je Vorschau. Feldnamen wie bei artikel_lesen (A1_… für den Artikel, A2_… für Teile). Leerer Text "" leert ein Feld. Zahlen dürfen ein deutsches Komma haben.`,
      inputSchema: {
        aenderungen: z
          .array(
            z.strictObject({
              artikelnr: z.string().describe('WinMAX-Artikelnummer (A1_NR)'),
              felder: z.record(z.string(), z.union([z.string(), z.number()])).optional()
                .describe('Artikelfelder, z. B. {"A1_AUS1": "Korpus weiß", "A1_VKP1": "849,00"}'),
              teile: z.record(z.string(), z.record(z.string(), z.union([z.string(), z.number()]))).optional()
                .describe('Teilefelder je Teilenummer (A2_NR), z. B. {"50000002001": {"A2_VKP1": "399"}}'),
              neuBerechnen: z.boolean().optional()
                .describe('true = Netto-EKP, Kopfsummen aus den Standardteilen und KAA nach WinMAX-Kalkulation neu berechnen, auch ohne Feldänderung (z. B. wenn Kopf und Teile nicht zusammenpassen). Überschreibt dabei abweichende Nettopreise (Zusatzrabatte) – Vorschau genau prüfen.'),
            })
          )
          .min(1)
          .max(MAX_ARTIKEL),
      },
    },
    async ({ aenderungen }) => {
      const r = await baueAenderungsVorschau(aenderungen, { userId });
      return r.fehler && !r.status ? asError(r.fehler) : asText(r);
    }
  );

  server.registerTool(
    'artikel_aendern',
    {
      title: 'Artikeländerung ausführen',
      description:
        'Führt eine zuvor mit artikel_aendern_vorschau erstellte und vom Benutzer ausdrücklich bestätigte Änderung in WinMAX aus. Vor dem Schreiben wird geprüft, ob sich die Artikel seit der Vorschau geändert haben; betroffene Artikel werden dann übersprungen. Nach dem Schreiben wird jeder Artikel neu gelesen und das Ergebnis geprüft. Beim ersten Problem (Sperre, unklares Ergebnis, Fehler) hält der Lauf an; die restlichen Artikel werden nicht ausgeführt. Jeder Lauf bekommt eine Vorgangs-ID (Rücknahme mit ruecknahme_vorschau). Aufrufen, sobald die Vorschau gezeigt wurde: Die Rückfrage von claude.ai vor diesem Werkzeug ist die Bestätigung des Benutzers (nicht zusätzlich im Chat fragen). Lehnt der Benutzer dort ab, nichts tun und nachfragen. Nie ohne vorher gezeigte Vorschau aufrufen. Meldet das Ergebnis "fortsetzen" (Zeitbudget erreicht), denselben Code erneut aufrufen – der Inhalt ist schon bestätigt.',
      inputSchema: {
        bestaetigungscode: z.string().describe('Code aus artikel_aendern_vorschau'),
      },
    },
    async ({ bestaetigungscode }, extra) => {
      aufraeumen();
      if (!winmax.hasWriteAccess()) return asError('Schreibzugang nicht eingerichtet (WINMAX_WRITE_USER/WINMAX_WRITE_PASS fehlen).');
      const code = String(bestaetigungscode).trim().toUpperCase();
      const v = vorschauen.get(code);
      if (!v) return asError('Bestätigungscode unbekannt oder abgelaufen (15 Minuten). Bitte neue Vorschau erstellen.');
      if (v.userId !== userId) return asError('Dieser Bestätigungscode gehört zu einem anderen Login.');
      if (v.typ !== 'aendern') return asError('Dieser Code gehört zu einer Neuanlage. Bitte artikel_anlegen verwenden.');
      try {
        offeneSperren([]); // Protokoll lesbar? (sonst Code behalten, nichts tun)
      } catch (e) {
        return asError(`Das Änderungsprotokoll ist nicht lesbar (${e.message}) – es wurde NICHTS geändert. Der Code bleibt gültig.`);
      }
      vorschauen.delete(code); // Einmalgebrauch

      // Ohne Protokoll kein Schreiben
      const vorgang = v.vorgang || neueVorgangsId();
      try {
        starteVorgang({ vorgang, login: userId, typ: 'aendern', artikel: v.artikel.map((a) => a.artikelnr), anzahl: v.artikel.length, fortsetzung: !!v.vorgang });
      } catch (e) {
        vorschauen.set(code, v);
        return asError(`Das Änderungsprotokoll ist nicht schreibbar (${e.message}) – es wurde NICHTS geändert. Bitte den Administrator informieren.`);
      }

      const steuerung = laufSteuerung({ signal: extra && extra.signal });
      const { ergebnisse, offen, anhalten } = await fuehreAenderungenAus(v.artikel, { userId, vorgang, steuerung });
      let ablauf = null;
      if (anhalten === 'zeit' && offen.length) {
        ablauf = Date.now() + VORSCHAU_TTL_MS;
        const details = v.details ? Object.fromEntries(offen.filter((a) => v.details[a.artikelnr]).map((a) => [a.artikelnr, v.details[a.artikelnr]])) : undefined;
        vorschauen.set(code, { ...v, vorgang, artikel: offen, details, ablauf });
      }
      const warnung = beendeVorgang({
        vorgang, login: userId, typ: 'aendern', status: anhalten ? 'angehalten' : 'fertig',
        erledigt: ergebnisse.length, offen: offen.map((a) => a.artikelnr), grund: anhalten ? ANHALTE_TEXT[anhalten] : undefined,
      });
      return asText({
        vorgang,
        ...zaehleStatus(ergebnisse),
        ...anhalteAngaben(anhalten, offen.map((a) => a.artikelnr), ablauf ? code : null, ablauf, 'artikel_aendern', v.quelle),
        abgleich_weiter: v.quelle && !anhalten
          ? v.quelle.weiter || `Das war die letzte Abgleich-Seite. Zur Kontrolle ${v.quelle.aufruf} ohne ab_artikelnr erneut aufrufen – übrig bleiben sollten nur Artikel, die nicht übernommen werden konnten.`
          : undefined,
        ergebnisse,
        protokoll_warnung: warnung || undefined,
        hinweis: `In WinMAX steht im Protokoll "Artikel bearbeitet (XcalibuR)". Preisänderungen schreibt WinMAX zusätzlich in die Artikelhistorie. Rücknahme bei Bedarf: ruecknahme_vorschau mit vorgang "${vorgang}".`,
      });
    }
  );

  server.registerTool(
    'artikel_anlegen_vorschau',
    {
      title: 'Neuen Artikel vorbereiten (Vorschau)',
      description:
        `Erster Schritt einer Artikel-Neuanlage. Stellt die Felder des neuen Artikels zusammen (optional aus einer Vorlage, d. h. einem bestehenden Artikel, plus eigene Felder), prüft Pflichtfelder (A1_LIEFNR, A1_BEZEICHNUNG, A1_WGRNR), Feldnamen, Zahlen, Zeichen, Pflegeregeln (inkl. Warengruppe), Kalkulation und mögliche Dubletten und liefert einen Bestätigungscode. Es wird noch NICHTS angelegt. Die Artikelnummer vergibt WinMAX beim Anlegen selbst. Aus einer Vorlage werden nie übernommen: Artikelnummer, Lief.-Art.-Nr., Verbandsnummer, EAN, Referenzen, Datumsfelder (das Kennzeichen A1_BST wird übernommen). Mehrere Artikel nur mit Lief.-Art.-Nr. Die Vorschau ist verlustfrei verdichtet: "auffaellig", "gemeinsame_felder" (bei allen Artikeln gleich) und je Artikel die übrigen Felder als "Feld = Wert [Quelle]". Zeige dem Benutzer "auffaellig", die gemeinsamen Felder und je Artikel die Felder, Hinweise und Regelbefunde vollständig. Danach zeigst du dem Benutzer die Vorschau und rufst im selben Zug artikel_anlegen mit dem Code auf: claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis, das ist seine Bestätigung – frage NICHT zusätzlich im Chat. Erst klären statt ausführen, wenn die Vorschau Fehler oder offene Rückfragen enthält (RÜCKFRAGE, Entscheidung nötig) oder der Benutzer nur eine Vorschau sehen wollte. Höchstens ${MAX_ANLEGEN} Artikel je Vorschau.`,
      inputSchema: {
        artikel: z
          .array(
            z.strictObject({
              vorlage: z.string().optional().describe('Artikelnummer eines bestehenden Artikels, dessen Felder übernommen werden'),
              felder: z.record(z.string(), z.union([z.string(), z.number()]))
                .describe('Felder des neuen Artikels (A1_…), überschreiben die Vorlage, z. B. {"A1_LIEFNR":"1001","A1_WGRNR":"1020","A1_BEZEICHNUNG":"Kleiderschrank 4-trg.","A1_LIEFART":"1631799","A1_VKP1":"999"}'),
              dublette_erlaubt: z.boolean().optional().describe('true, wenn trotz gleicher Lief.-Art.-Nr. beim selben Lieferanten angelegt werden soll – oder wenn die Dublettenprüfung unvollständig war und der Benutzer in WinMAX geprüft hat'),
              lieferantenVorgaben: z.boolean().optional().describe('Standard true: leere Felder mit den Vorgaben des Lieferanten füllen wie WinMAX (Rabatte, Skonto, Skontotage, Lieferzeit, Kulanztage, Provision). false = nicht übernehmen'),
            })
          )
          .min(1)
          .max(MAX_ANLEGEN),
      },
    },
    async ({ artikel }) => {
      aufraeumen();
      const kat = await feldkatalog.katalog();
      const ergebnisse = [];
      for (const [idx, eintrag] of artikel.entries()) {
        const fehler = [];
        const hinweise = [];
        let basis = {};
        let referenz = null;

        if (eintrag.vorlage) {
          const v = await winmax.xcrArtikel(eintrag.vorlage.trim());
          if (!v) { ergebnisse.push({ nr: idx + 1, fehler: [`Vorlage ${eintrag.vorlage} nicht gefunden`], hinweise, felder: {}, rohfelder: {}, regelbefunde: [] }); continue; }
          referenz = v;
          for (const [k, w] of Object.entries(v)) {
            if (NICHT_AUS_VORLAGE.has(k) || !k.startsWith('A1_')) continue;
            if (w === null || w === undefined || String(w).trim() === '') continue;
            basis[k] = String(w);
          }
        }

        const eigene = {};
        for (const [k, w] of Object.entries(eintrag.felder || {})) {
          const key = k.toUpperCase();
          if (key in eigene) fehler.push(`${key} ist mehrfach angegeben`);
          eigene[key] = w;
        }
        const lief = String(eigene.A1_LIEFNR ?? basis.A1_LIEFNR ?? '').trim();

        // Feldnamen und Zahlenformat gegen einen bestehenden Artikel prüfen
        if (!referenz && lief) {
          const liste = await winmax.xcrArtikelListe(lief, '*', 1, 0);
          referenz = liste.length ? await winmax.xcrArtikel(liste[0].A1_NR) : null;
          if (!referenz) hinweise.push(`Lieferant ${lief} hat noch keinen Artikel – Lieferantennummer bitte prüfen`);
        }
        if (!referenz) {
          const liste = await winmax.xcrArtikelListe('*', '*', 1, 0);
          referenz = liste.length ? await winmax.xcrArtikel(liste[0].A1_NR) : null;
        }

        await feldkatalog.frischeListen(kat, Object.entries(eigene));
        const felder = { ...basis };
        for (const [k, w] of Object.entries(eigene)) {
          if (NICHT_AUS_VORLAGE.has(k) && !['A1_LIEFART', 'A1_VBNR', 'A1_BARCODE', 'A1_PRDT', 'A1_BST'].includes(k)) { fehler.push(`${k} kann beim Anlegen nicht gesetzt werden`); continue; }
          if (!k.startsWith('A1_')) { fehler.push(`${k}: Artikelfelder beginnen mit A1_`); continue; }
          if (referenz && !(k in referenz)) { fehler.push(`${k} gibt es bei WinMAX-Artikeln nicht`); continue; }
          try { felder[k] = normalisiere(w, istDezimalfeld(k, referenz ? referenz[k] : undefined)); } catch (e) { fehler.push(`${k}: ${e.message}`); continue; }
          fehler.push(...feldkatalog.pruefeWert(kat, k, felder[k], { anlegen: true }).fehler);
        }

        // Vorgaben des Lieferanten für leere Felder (wie WinMAX beim Anlegen): Rabatte, Skonto, Lieferzeit …
        const vorbelegt = new Set();
        let lieferantDaten = null;
        if (lief && /^\d{1,7}$/.test(lief)) {
          let abrufFehler = null;
          try {
            lieferantDaten = await feldkatalog.lieferantDetail(lief);
          } catch (e) {
            abrufFehler = e.message;
          }
          if (eintrag.lieferantenVorgaben !== false) {
            if (abrufFehler || !kat) {
              fehler.push(`Vorgaben des Lieferanten ${lief} konnten nicht geladen werden (${abrufFehler || 'Feldkatalog nicht erreichbar'}) – Vorschau wiederholen oder lieferantenVorgaben=false setzen`);
            } else if (!lieferantDaten) {
              fehler.push(`Lieferant ${lief} nicht gefunden`);
            } else {
              // Konditionen (Rabatte, Skonto, Zahlungsziele) als Ganzes: aus Vorlage/eigenen Angaben ODER vom Lieferanten
              const lv = feldkatalog.lieferantenVorgaben(kat, lieferantDaten, felder, !!eintrag.vorlage);
              for (const [k, w] of Object.entries(lv.vorgaben)) {
                if (k in felder || (referenz && !(k in referenz))) continue;
                try { felder[k] = normalisiere(w, istDezimalfeld(k, w)); vorbelegt.add(k); } catch { /* ungültige Vorgabe nicht übernehmen */ }
              }
              const nicht = Object.entries(lv.nichtUebernommen);
              if (nicht.length) {
                hinweise.push(`Konditionen aus ${eintrag.vorlage ? 'der Vorlage' : 'den eigenen Angaben'} gelten als Ganzes – Vorgaben des Lieferanten nicht ergänzt: ${nicht.map(([k, w]) => `${feldkatalog.anzeigeName(kat, k) || k} ${w}`).join(', ')}`);
              }
            }
          }
        }

        // Netto-EKP, NNetto-EKP und KAA wie WinMAX berechnen (neuer Artikel ohne Teile)
        const berechnet = new Set();
        if (zahlOderNull(felder.A1_BEKP)) {
          const k = kalkulation(felder, {}, { kopfEk: true, teileEk: null });
          for (const [feld, wert] of Object.entries(k.kopf)) {
            if (feld in eigene) {
              if (!fastGleich(felder[feld], wert)) {
                fehler.push(`${feld} ${felder[feld]} passt nicht zur Kalkulation (berechnet ${Number(wert).toFixed(2)}). Berechnete Felder bitte weglassen – der Connector rechnet sie selbst.`);
              }
            } else {
              felder[feld] = wert;
              berechnet.add(feld);
            }
          }
        }

        for (const pflicht of ['A1_LIEFNR', 'A1_BEZEICHNUNG', 'A1_WGRNR']) {
          if (!felder[pflicht] || !String(felder[pflicht]).trim()) fehler.push(`${pflicht} fehlt (Pflichtfeld)`);
        }
        // Im Stapel nur mit Lief.-Art.-Nr.: Sonst erkennt die Dublettenprüfung einen schon angelegten Artikel nicht,
        // wenn ein angehaltener Stapel neu vorbereitet wird.
        if (artikel.length > 1 && !String(felder.A1_LIEFART || '').trim()) {
          fehler.push('A1_LIEFART (Lief.-Art.-Nr.) fehlt: Mehrere Artikel auf einmal nur mit Lief.-Art.-Nr. anlegen (Schutz vor doppelter Anlage nach einem Abbruch). Ohne Lief.-Art.-Nr. bitte einzeln anlegen.');
        }
        for (const [k, w] of Object.entries(felder)) {
          const zp = zeichenProbleme(w);
          fehler.push(...zp.fehler.map((f) => `${k}: ${f}`));
          hinweise.push(...zp.hinweise.map((h) => `${k}: ${h}`));
        }

        // Dubletten (gleiche Lief.-Art.-Nr. beim selben Lieferanten) und Ausführungs-Logik von WinMAX
        const lieferantFilter = /^\d{1,7}$/.test(lief) ? { lieferant: lief } : {};
        if (felder.A1_LIEFART && lief) {
          const alle = await winmax.xcrArtikelsuche(felder.A1_LIEFART, lieferantFilter);
          if (alle.length > 50) (eintrag.dublette_erlaubt ? hinweise : fehler).push(`Dublettenprüfung unvollständig: Die Suche nach Lief.-Art.-Nr. ${felder.A1_LIEFART} liefert ${alle.length} Treffer – bitte in WinMAX prüfen, ob es den Artikel schon gibt`);
          const gelesen = await mitBegrenzung(alle.slice(0, 50), 5, (nr) => winmax.xcrArtikel(nr));
          if (gelesen.some((a) => a && a.fehler)) (eintrag.dublette_erlaubt ? hinweise : fehler).push('Dublettenprüfung unvollständig (WinMAX-Artikel nicht lesbar) – Vorschau bitte wiederholen');
          const treffer = gelesen
            .filter((a) => a && !a.fehler && String(a.A1_LIEFNR).trim() === lief && gleich(a.A1_LIEFART, felder.A1_LIEFART));
          if (treffer.length) {
            const text = `Lief.-Art.-Nr. ${felder.A1_LIEFART} gibt es bei Lieferant ${lief} schon: ${treffer.map((a) => a.A1_NR).join(', ')}`;
            if (eintrag.dublette_erlaubt) hinweise.push(text); else fehler.push(`${text} (zum Anlegen trotzdem dublette_erlaubt=true setzen)`);
          }
        }
        if (felder.A1_INTMODELL && lief) {
          const nummern = (await winmax.xcrArtikelsuche(felder.A1_INTMODELL, lieferantFilter)).slice(0, 30);
          const gelesen = await mitBegrenzung(nummern, 5, (nr) => winmax.xcrArtikel(nr));
          if (gelesen.some((a) => a && a.fehler)) hinweise.push('Prüfung auf vorhandene Ausführungen (internes Modell) unvollständig – WinMAX-Artikel nicht lesbar');
          const treffer = gelesen
            .filter((a) => a && !a.fehler && String(a.A1_LIEFNR).trim() === lief && gleich(a.A1_INTMODELL, felder.A1_INTMODELL));
          if (treffer.length) {
            hinweise.push(`Internes Modell "${felder.A1_INTMODELL}" gibt es bei Lieferant ${lief} schon (${treffer.map((a) => a.A1_NR).join(', ')}): WinMAX legt den Artikel dann möglicherweise als Ausführung dieser Artikelfamilie an (Nummer abgeleitet)`);
          }
        }

        // Pflegeregeln auf den künftigen Artikel anwenden
        const regelbefunde = pruefeArtikel(felder).map(({ feld, art, regel, vorschlag }) => ({ feld, art, regel, ...(vorschlag ? { vorschlag } : {}) }));

        // VK-Vorschlag aus den Kalkulationsfaktoren des Lieferanten für leere VKP (nur Vorschlag, wird nicht gesetzt)
        const vkVorschlag = {};
        const nnekp = zahlOderNull(felder.A1_NNEKP);
        for (const [i, kaaV] of Object.entries(feldkatalog.lieferantenKaa(lieferantDaten))) {
          if (nnekp > 0 && !zahlOderNull(felder[`A1_VKP${i}`])) vkVorschlag[`A1_VKP${i}`] = `${de2((nnekp * kaaV) / 100)} (KAA ${de2(kaaV)} des Lieferanten)`;
        }
        if (vorbelegt.size) hinweise.push(`Vom Lieferanten ${lief} vorbelegt: ${[...vorbelegt].map((k) => `${feldkatalog.anzeigeName(kat, k) || k} ${felder[k]}`).join(', ')} (abschalten mit lieferantenVorgaben=false)`);
        // Angegebene VKP gegen die Kalkulationsfaktoren des Lieferanten (wie bei Preisänderungen, nur Hinweis)
        const vkpFelder = Object.keys(felder).filter((k) => /^A1_VKP\d$/.test(k) && zahlOderNull(felder[k]) > 0);
        if (lief && vkpFelder.length && zahlOderNull(felder.A1_NNEKP) > 0) {
          hinweise.push(...await kalkulationsHinweise({ ...felder, A1_LIEFNR: lief }, vkpFelder.map((k) => ({ teil: null, feld: k, neu: felder[k] }))));
        }

        const preisfelder = Object.keys(felder).filter((k) => PREISFELD.test(k));
        const quelleVon = (k) => (berechnet.has(k) ? 'berechnet' : k in eigene ? 'neu' : vorbelegt.has(k) ? 'Lieferant' : 'Vorlage');
        ergebnisse.push({
          nr: idx + 1,
          vorlage: eintrag.vorlage || null,
          felder: Object.fromEntries(Object.entries(felder).map(([k, w]) => [k, { wert: w, ...anzeige(kat, k), quelle: quelleVon(k), preisrelevant: PREISFELD.test(k) }])),
          preisfelder,
          vk_vorschlag: Object.keys(vkVorschlag).length ? vkVorschlag : undefined,
          fehler,
          hinweise,
          regelbefunde,
          rohfelder: felder,
        });
      }

      const mitFehler = ergebnisse.filter((e) => e.fehler.length);
      let code = null;
      if (!mitFehler.length) {
        code = crypto.randomBytes(4).toString('hex').toUpperCase();
        speichereVorschau(code, {
          typ: 'anlegen',
          userId,
          ablauf: Date.now() + VORSCHAU_TTL_MS,
          artikel: ergebnisse.map((e) => ({ nr: e.nr, vorlage: e.vorlage, felder: e.rohfelder })),
          details: Object.fromEntries(ergebnisse.map(({ rohfelder, ...rest }) => [String(rest.nr), rest])),
        });
      }
      const kurz = vorschauFormat.formatiereNeuanlagen(ergebnisse.map(({ rohfelder, preisfelder, ...rest }) => rest));
      const auffaellig = ergebnisse.flatMap((e) => {
        const roh = e.rohfelder || {};
        const bst = String(roh.A1_BST || '').trim();
        return [
          ...(/^[9LS]$/.test(bst)
            ? [`Nr. ${e.nr}: Artikelkennzeichen A1_BST = ${bst} (${{ 9: 'Auslauf', L: 'Löschen', S: 'Sperren' }[bst]})${e.vorlage ? ' aus der Vorlage' : ''} – für einen neuen Artikel wirklich gewollt?`]
            : []),
          // Verstöße und alle Warengruppen-Befunde (ein neuer Artikel soll gleich richtig einsortiert sein)
          ...(e.regelbefunde || []).filter((b) => b.art === 'Verstoß' || b.feld === 'A1_WGRNR').map((b) => `Nr. ${e.nr}: ${b.art === 'Verstoß' ? 'Regelverstoß' : 'Hinweis'} ${b.feld} – ${b.regel}`),
          ...(e.hinweise || []).filter((h) => /^Kalkulation VKP|noch keinen Artikel|Dublettenprüfung unvollständig|gibt es bei Lieferant/.test(h)).map((h) => `Nr. ${e.nr}: ${h}`),
        ];
      });
      return asText({
        status: mitFehler.length
          ? 'FEHLER – bitte korrigieren und neue Vorschau erstellen (kein Code vergeben)'
          : 'VORSCHAU – noch nichts angelegt. Weiter siehe naechster_schritt.',
        bestaetigungscode: code,
        naechster_schritt: code ? naechsterSchritt('artikel_anlegen', code) : undefined,
        feldkatalog: feldkatalog.katalogHinweis(kat),
        gueltig_bis: code ? new Date(Date.now() + VORSCHAU_TTL_MS).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }) : null,
        auffaellig: auffaellig.length ? auffaellig : undefined,
        gemeinsame_felder: kurz.gemeinsame_felder,
        artikel: kurz.artikel,
        legende: 'Feld = Wert [Quelle: neu = eigene Angabe, Vorlage, Lieferant = Vorgabe des Lieferanten, berechnet]; [Preis] = preisrelevant. "gemeinsame_felder" gelten für alle Artikel dieser Vorschau.',
        details: code ? 'Alle Felder eines Artikels als Objekt: artikel_vorschau_details mit diesem Code und artikel ["1", …].' : undefined,
      });
    }
  );

  server.registerTool(
    'artikel_anlegen',
    {
      title: 'Neuen Artikel anlegen',
      description:
        'Legt die mit artikel_anlegen_vorschau vorbereiteten und vom Benutzer ausdrücklich bestätigten Artikel in WinMAX an. WinMAX vergibt die Artikelnummern. Danach wird jeder neue Artikel gelesen und geprüft. Beim ersten Fehler oder bei Abweichungen hält der Lauf an; die restlichen Artikel werden nicht angelegt. Jeder Lauf bekommt eine Vorgangs-ID. Neuanlagen lassen sich nicht zurücknehmen (Löschen gibt es nicht) – höchstens per Kennzeichen sperren. Aufrufen, sobald die Vorschau gezeigt wurde: Die Rückfrage von claude.ai vor diesem Werkzeug ist die Bestätigung des Benutzers (nicht zusätzlich im Chat fragen). Lehnt der Benutzer dort ab, nichts tun und nachfragen. Nie ohne vorher gezeigte Vorschau aufrufen. Meldet das Ergebnis "fortsetzen" (Zeitbudget erreicht), denselben Code erneut aufrufen – der Inhalt ist schon bestätigt.',
      inputSchema: {
        bestaetigungscode: z.string().describe('Code aus artikel_anlegen_vorschau'),
      },
    },
    async ({ bestaetigungscode }, extra) => {
      aufraeumen();
      if (!winmax.hasWriteAccess()) return asError('Schreibzugang nicht eingerichtet (WINMAX_WRITE_USER/WINMAX_WRITE_PASS fehlen).');
      const code = String(bestaetigungscode).trim().toUpperCase();
      const v = vorschauen.get(code);
      if (!v) return asError('Bestätigungscode unbekannt oder abgelaufen (15 Minuten). Bitte neue Vorschau erstellen.');
      if (v.userId !== userId) return asError('Dieser Bestätigungscode gehört zu einem anderen Login.');
      if (v.typ !== 'anlegen') return asError('Dieser Code gehört zu einer Änderung. Bitte artikel_aendern verwenden.');
      vorschauen.delete(code); // Einmalgebrauch

      const vorgang = v.vorgang || neueVorgangsId();
      try {
        starteVorgang({ vorgang, login: userId, typ: 'anlegen', artikel: v.artikel.map((a) => a.felder.A1_LIEFART || a.felder.A1_BEZEICHNUNG), anzahl: v.artikel.length, fortsetzung: !!v.vorgang });
      } catch (e) {
        vorschauen.set(code, v);
        return asError(`Das Änderungsprotokoll ist nicht schreibbar (${e.message}) – es wurde NICHTS angelegt. Bitte den Administrator informieren.`);
      }

      const steuerung = laufSteuerung({ signal: extra && extra.signal });
      const ergebnisse = [];
      let anhalten = null;
      let i = 0;
      for (; i < v.artikel.length; i++) {
        const stopp = steuerung.anhalten();
        if (stopp) {
          anhalten = stopp;
          break;
        }
        const art = v.artikel[i];
        const zeit = heute();
        let gesendet = false;
        let artikelnr = null;
        try {
          gesendet = true;
          const antwort = await winmax.xcrArtikelAnlegen({ INSERT1: { A1_NR: '', ...art.felder, A1_ANDT: 'x', A1_AEDT: 'x' } });
          const neueNummern = antwort && typeof antwort === 'object' && !Array.isArray(antwort) ? Object.keys(antwort) : [];
          if (neueNummern.length !== 1) throw new Error(`Unerwartete Antwort von WinMAX (Artikelnummer nicht eindeutig): ${JSON.stringify(antwort).slice(0, 300)}`);
          if (!/^\d{1,15}$/.test(neueNummern[0])) throw new Error(`Unerwartete Antwort von WinMAX (keine Artikelnummer): ${JSON.stringify(antwort).slice(0, 300)}`);
          artikelnr = neueNummern[0];
          let neu;
          try {
            neu = await winmax.xcrArtikel(artikelnr);
          } catch (e) {
            // Angelegt, aber nicht nachlesbar: Nummer festhalten, nicht als Fehler werten (sonst droht doppelte Anlage)
            const ergebnis = { nr: art.nr, artikelnr, status: 'angelegt – nicht geprüft', bezeichnung: art.felder.A1_BEZEICHNUNG, grund: `Nachlesen fehlgeschlagen: ${e.message} – Artikel ${artikelnr} mit artikel_lesen prüfen, NICHT erneut anlegen` };
            const warnung = protokolliereNach({ zeit, login: userId, vorgang, aktion: 'anlegen', artikelnr, status: 'angelegt – nicht geprüft', vorlage: art.vorlage, felder: art.felder, grund: e.message });
            if (warnung) ergebnis.protokoll = warnung;
            ergebnisse.push(ergebnis);
            anhalten = warnung ? 'protokoll' : 'unklar';
            i++;
            break;
          }
          const abweichungen = neu
            ? Object.entries(art.felder)
              .filter(([k, w]) => !gleich(neu[k], wieWinmaxSpeichert(w), istDezimalfeld(k, w, neu[k])))
              .map(([k, w]) => ({ feld: k, erwartet: w, gespeichert: neu[k] ?? null }))
            : [{ feld: '*', erwartet: 'Artikel lesbar', gespeichert: 'nicht gefunden' }];
          const status = abweichungen.length ? 'angelegt mit Abweichungen' : 'angelegt';
          const ergebnis = { nr: art.nr, artikelnr, status, bezeichnung: art.felder.A1_BEZEICHNUNG, abweichungen };
          const warnung = protokolliereNach({ zeit, login: userId, vorgang, aktion: 'anlegen', artikelnr, status, vorlage: art.vorlage, felder: art.felder, abweichungen });
          if (warnung) ergebnis.protokoll = warnung;
          ergebnisse.push(ergebnis);
          if (warnung) anhalten = 'protokoll';
          else if (abweichungen.length) anhalten = 'unklar';
        } catch (e) {
          const grund = gesendet
            ? `${e.message} – Achtung: Die Anfrage wurde an WinMAX gesendet. Bitte im WinMAX-Protokoll ("Artikel angelegt (XcalibuR)") prüfen, ob der Artikel trotzdem angelegt wurde, bevor erneut angelegt wird.`
            : e.message;
          const ergebnis = { nr: art.nr, artikelnr: artikelnr || undefined, status: 'Fehler', grund };
          const warnung = protokolliereNach({ zeit, login: userId, vorgang, aktion: 'anlegen', artikelnr: artikelnr || undefined, status: 'fehler', grund: e.message, gesendet, felder: art.felder });
          if (warnung) ergebnis.protokoll = warnung;
          ergebnisse.push(ergebnis);
          anhalten = warnung ? 'protokoll' : e instanceof winmax.SperrVerdacht ? 'sperre' : 'fehler';
        }
        if (anhalten) {
          i++;
          break;
        }
      }
      const offen = v.artikel.slice(i);
      let ablauf = null;
      if (anhalten === 'zeit' && offen.length) {
        ablauf = Date.now() + VORSCHAU_TTL_MS;
        const details = v.details ? Object.fromEntries(offen.filter((a) => v.details[String(a.nr)]).map((a) => [String(a.nr), v.details[String(a.nr)]])) : undefined;
        vorschauen.set(code, { ...v, vorgang, artikel: offen, details, ablauf });
      }
      const offenText = offen.map((a) => `Nr. ${a.nr} ${a.felder.A1_BEZEICHNUNG || ''}`.trim());
      const warnung = beendeVorgang({
        vorgang, login: userId, typ: 'anlegen', status: anhalten ? 'angehalten' : 'fertig',
        erledigt: ergebnisse.length, offen: offenText, grund: anhalten ? ANHALTE_TEXT[anhalten] : undefined,
      });
      return asText({
        vorgang,
        angelegt: ergebnisse.filter((e) => e.status.startsWith('angelegt')).length,
        fehler: ergebnisse.filter((e) => e.status === 'Fehler').length,
        ...anhalteAngaben(anhalten, offenText, ablauf ? code : null, ablauf, 'artikel_anlegen'),
        ergebnisse,
        protokoll_warnung: warnung || undefined,
        hinweis: 'In WinMAX steht im Protokoll "Artikel angelegt (XcalibuR)".',
      });
    }
  );

  server.registerTool(
    'artikel_teile_anlegen_vorschau',
    {
      title: 'Teile an einen Artikel anhängen (Vorschau)',
      description:
        `Erster Schritt zum Anhängen neuer Teile an einen bestehenden Artikel. Pflicht je Teil: A2_MODELL (Bezeichnung des Teils) und A2_KZ ("0" = Standard: gehört zum vollständigen Produkt und zählt zum Kopfpreis; "1" = Zusatz: Upgrade/Zubehör wie Beleuchtung oder Motor, zählt nicht). A2_MENGE Standard 1. Preise: A2_BEKP (Brutto-EK), A2_VKP1–4. NNetto-EKP und KAA des Teils sowie die Kopfpreise (Summe der Standardteile × Menge, Netto-EKP, KAA) rechnet der Connector selbst. Es wird noch NICHTS angelegt. Teilenummern vergibt WinMAX (nächste Zehnerstelle). Höchstens ${MAX_TEILE} Teile je Vorschau. Danach zeigst du dem Benutzer die Vorschau und rufst im selben Zug artikel_teile_anlegen mit dem Code auf: claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis, das ist seine Bestätigung – frage NICHT zusätzlich im Chat. Erst klären statt ausführen, wenn die Vorschau Fehler oder offene Rückfragen enthält (RÜCKFRAGE, Entscheidung nötig) oder der Benutzer nur eine Vorschau sehen wollte.`,
      inputSchema: {
        artikelnr: z.string().describe('Artikelnummer (A1_NR) des bestehenden Artikels'),
        teile: z.array(z.strictObject({
          felder: z.record(z.string(), z.union([z.string(), z.number()]))
            .describe('Teilefelder, z. B. {"A2_MODELL":"Beleuchtung LED","A2_KZ":"1","A2_BEKP":"40","A2_VKP1":"99"}'),
        })).min(1).max(MAX_TEILE),
      },
    },
    async ({ artikelnr, teile }) => {
      aufraeumen();
      const nr = artikelnr.trim();
      const artikel = await winmax.xcrArtikel(nr);
      if (!artikel) return asError(`Artikel ${nr} nicht gefunden.`);
      try {
        const haengend = offeneSperren([nr]).get(nr);
        if (haengend && !haengendAngekommen(haengend, artikel)) return asError(`Keine Vorschau: ${sperreText(haengend)}`);
      } catch { /* Prüfung beim Ausführen wiederholt */ }
      const kat = await feldkatalog.katalog();
      await feldkatalog.frischeListen(kat, teile.flatMap((t) => Object.entries(t.felder || {}).map(([k, w]) => [k.toUpperCase(), w])));
      const fehler = [];
      const hinweise = [];
      const neueTeile = {};
      teile.forEach((eintrag, idx) => {
        const schluessel = `NEU${idx + 1}`;
        const felder = {};
        for (const [feld, wert] of Object.entries(eintrag.felder || {})) {
          const key = feld.toUpperCase();
          if (key in felder) { fehler.push(`${schluessel} ${key} ist mehrfach angegeben`); continue; }
          if (/^A2_(NNEKP|KAA[1-4])$/.test(key)) { fehler.push(`${schluessel} ${key} wird berechnet – bitte weglassen`); continue; }
          if (!A2_FELDER.has(key)) { fehler.push(`${schluessel} ${key} kann bei Teilen nicht gesetzt werden`); continue; }
          try { felder[key] = normalisiere(wert, istDezimalfeld(key)); } catch (e) { fehler.push(`${schluessel} ${key}: ${e.message}`); continue; }
          if (key !== 'A2_KZ') fehler.push(...feldkatalog.pruefeWert(kat, key, felder[key], { anlegen: true }).fehler.map((f) => `${schluessel} ${f}`));
          const zp = zeichenProbleme(felder[key]);
          fehler.push(...zp.fehler.map((f) => `${schluessel} ${key}: ${f}`));
          hinweise.push(...zp.hinweise.map((h) => `${schluessel} ${key}: ${h}`));
        }
        if (!String(felder.A2_MODELL || '').trim()) fehler.push(`${schluessel}: A2_MODELL (Bezeichnung des Teils) fehlt`);
        if (!(String(felder.A2_KZ ?? '').trim() in KZ_BEKANNT)) fehler.push(`${schluessel}: A2_KZ muss "0" (Standard) oder "1" (Zusatz) sein (weitere Merker in WinMAX: ${kzText(kat)} – diese bitte in WinMAX setzen)`);
        if (!('A2_MENGE' in felder)) felder.A2_MENGE = '1';
        neueTeile[schluessel] = felder;
      });

      const nz = nachziehen(artikel, {}, {}, neueTeile);
      fehler.push(...nz.fehler);
      hinweise.push(...nz.hinweise);
      if (!Object.keys(artikel.TEILE || {}).length) {
        hinweise.push('Der Artikel hat bisher keine Teile: Ab jetzt ergeben sich Brutto-EK und VKP des Kopfes aus den Standardteilen.');
      }

      let code = null;
      if (!fehler.length) {
        code = crypto.randomBytes(4).toString('hex').toUpperCase();
        speichereVorschau(code, {
          typ: 'teile_anlegen',
          userId,
          ablauf: Date.now() + VORSCHAU_TTL_MS,
          artikelnr: nr,
          lieferant: artikel.A1_LIEFNR,
          teileVorher: Object.keys(artikel.TEILE || {}),
          neueTeile: Object.entries(neueTeile).map(([k, f]) => ({ schluessel: k, felder: f, berechnet: nz.neueBerechnet[k] || {} })),
          diffs: nz.diffs,
        });
      }
      return asText({
        status: fehler.length
          ? 'FEHLER – bitte korrigieren und neue Vorschau erstellen (kein Code vergeben)'
          : 'VORSCHAU – noch nichts angelegt. Weiter siehe naechster_schritt.',
        bestaetigungscode: code,
        naechster_schritt: code ? naechsterSchritt('artikel_teile_anlegen', code) : undefined,
        hinweis_winmax: code ? HINWEIS_WINMAX : undefined,
        feldkatalog: feldkatalog.katalogHinweis(kat),
        gueltig_bis: code ? new Date(Date.now() + VORSCHAU_TTL_MS).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }) : null,
        artikelnr: nr,
        bezeichnung: [artikel.A1_BEZEICHNUNG, artikel.A1_MODELL].filter(Boolean).join(' '),
        vorhandene_teile: Object.keys(artikel.TEILE || {}).length,
        neue_teile: Object.entries(neueTeile).map(([k, f]) => ({ neu: k, art: KZ_BEKANNT[String(f.A2_KZ).trim()] || '?', felder: f, berechnet: nz.neueBerechnet[k] || {} })),
        weitere_aenderungen: nz.diffs,
        hinweise,
        fehler,
      });
    }
  );

  server.registerTool(
    'artikel_teile_anlegen',
    {
      title: 'Teile an einen Artikel anhängen',
      description: 'Hängt die mit artikel_teile_anlegen_vorschau vorbereiteten und vom Benutzer ausdrücklich bestätigten Teile an und zieht die Kopfpreise nach. Danach wird alles neu gelesen und geprüft. Aufrufen, sobald die Vorschau gezeigt wurde: Die Rückfrage von claude.ai vor diesem Werkzeug ist die Bestätigung des Benutzers (nicht zusätzlich im Chat fragen). Lehnt der Benutzer dort ab, nichts tun und nachfragen. Nie ohne vorher gezeigte Vorschau aufrufen.',
      inputSchema: { bestaetigungscode: z.string().describe('Code aus artikel_teile_anlegen_vorschau') },
    },
    async ({ bestaetigungscode }) => {
      aufraeumen();
      if (!winmax.hasWriteAccess()) return asError('Schreibzugang nicht eingerichtet (WINMAX_WRITE_USER/WINMAX_WRITE_PASS fehlen).');
      const code = String(bestaetigungscode).trim().toUpperCase();
      const v = vorschauen.get(code);
      if (!v) return asError('Bestätigungscode unbekannt oder abgelaufen (15 Minuten). Bitte neue Vorschau erstellen.');
      if (v.userId !== userId) return asError('Dieser Bestätigungscode gehört zu einem anderen Login.');
      if (v.typ !== 'teile_anlegen') return asError('Dieser Code gehört nicht zum Anhängen von Teilen.');
      vorschauen.delete(code);
      let haengend;
      try {
        haengend = offeneSperren([v.artikelnr]).get(String(v.artikelnr));
      } catch (e) {
        vorschauen.set(code, v);
        return asError(`Das Änderungsprotokoll ist nicht lesbar (${e.message}) – es wurde NICHTS angelegt.`);
      }
      if (haengend && !haengendAngekommen(haengend, await winmax.xcrArtikel(v.artikelnr).catch(() => null))) return asError(`Nichts angelegt: ${sperreText(haengend)} (Bei Teilen entstünden sonst Dubletten.)`);
      const vorgang = neueVorgangsId();
      try {
        starteVorgang({ vorgang, login: userId, typ: 'teile_anlegen', artikel: [v.artikelnr], anzahl: v.neueTeile.length });
      } catch (e) {
        vorschauen.set(code, v);
        return asError(`Das Änderungsprotokoll ist nicht schreibbar (${e.message}) – es wurde NICHTS angelegt. Bitte den Administrator informieren.`);
      }
      try {
        return await mitSperre(v.artikelnr, () => teileAnlegenAusfuehren(v, vorgang));
      } finally {
        beendeVorgang({ vorgang, login: userId, typ: 'teile_anlegen', status: 'beendet', erledigt: 1 });
      }
    }
  );

  // Teile anhängen und Kopf nachziehen (innerhalb der Artikel-Sperre)
  async function teileAnlegenAusfuehren(v, vorgang) {
    {
      // In der Sperre erneut prüfen, ob ein früheres Anlegen noch hängt
      let haengendJetzt = null;
      try {
        haengendJetzt = offeneSperren([v.artikelnr]).get(String(v.artikelnr));
      } catch (e) {
        return asError(`Das Änderungsprotokoll ist nicht lesbar (${e.message}) – es wurde NICHTS angelegt.`);
      }
      if (haengendJetzt && !haengendAngekommen(haengendJetzt, await winmax.xcrArtikel(v.artikelnr).catch(() => null))) return asError(`Nichts angelegt: ${sperreText(haengendJetzt)}`);
      const zeit = heute();
      const warnungen = [];
      const protokolliere = (eintrag) => {
        const w = protokolliereNach({ ...eintrag, vorgang });
        if (w) warnungen.push(w);
      };
      const feldWert = (a, d) => {
        const q = d.teil ? (a && a.TEILE ? a.TEILE[d.teil] : null) : a;
        return q ? q[d.feld] : undefined;
      };

      // 1. Unverändert seit der Vorschau?
      const vorher = await winmax.xcrArtikel(v.artikelnr);
      if (!vorher) {
        protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status: 'nicht ausgeführt', grund: 'Artikel nicht mehr vorhanden' });
        return asError(`Artikel ${v.artikelnr} nicht mehr vorhanden.`);
      }
      const teileJetzt = Object.keys(vorher.TEILE || {});
      const konflikt = teileJetzt.length !== v.teileVorher.length || teileJetzt.some((t) => !v.teileVorher.includes(t))
        || v.diffs.some((d) => !fastGleich(feldWert(vorher, d), d.alt) && !gleich(feldWert(vorher, d), d.alt));
      if (konflikt) {
        protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status: 'konflikt' });
        return asError('Der Artikel wurde seit der Vorschau in WinMAX geändert – nichts angelegt. Bitte neue Vorschau erstellen.');
      }

      // 2. Teile anlegen (POST mit bestehender Artikelnummer: WinMAX legt nur die Teile an)
      const insert = {};
      v.neueTeile.forEach((t, i) => {
        insert[`INSERT${i + 1}`] = { A2_NR: '', A2_ARTIKEL: '', A2_TEIL: '', ...t.felder, ...t.berechnet, A2_ANDT: 'x', A2_AEDT: 'x' };
      });
      let fehlerPost = null;
      try {
        await winmax.xcrArtikelAnlegen({ [v.artikelnr]: { A1_NR: v.artikelnr, A1_LIEFNR: v.lieferant, TEILE: insert } });
      } catch (e) {
        fehlerPost = e.message;
        if (e instanceof winmax.SperrVerdacht) {
          protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status: 'wartet (Sperre)', neueTeile: v.neueTeile, teileVorher: v.teileVorher });
          return asText({ vorgang, status: 'wartet – Artikel in WinMAX gesperrt', grund: e.message, protokoll_warnung: warnungen.length ? warnungen : undefined, hinweis: 'Teile NICHT erneut anlegen. Erst klären, dass der Artikel in WinMAX bei niemandem mehr geöffnet ist (mit "Abbrechen" schließen), dann den Artikel neu lesen – der hängende Auftrag kann noch durchgehen, sonst entstehen doppelte Teile. Kopfpreise danach mit artikel_aendern_vorschau (neuBerechnen) nachziehen. Der Connector sperrt neue Schreibzugriffe auf diesen Artikel (auch Feldänderungen) für bis zu 60 Minuten, bis die Teile angekommen sind.' });
        }
      }
      let leseFehlerPost = null;
      const nachPost = await winmax.xcrArtikel(v.artikelnr).catch((e) => { leseFehlerPost = e.message; return null; });
      if (!nachPost) {
        const grund = `Nachlesen nach dem Anlegen fehlgeschlagen (${leseFehlerPost || 'Artikel nicht gefunden'})${fehlerPost ? ` | WinMAX: ${fehlerPost}` : ''}. Teile vermutlich angelegt – Kopfpreise NICHT nachgezogen.`;
        protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status: 'unklar', grund, neueTeile: v.neueTeile });
        return asText({ vorgang, status: 'unklar – bitte Artikel neu lesen', grund, protokoll_warnung: warnungen.length ? warnungen : undefined, hinweis: 'Teile NICHT erneut anlegen, bevor der Artikel neu gelesen wurde – sonst entstehen doppelte Teile.' });
      }
      const neuNummern = Object.keys(nachPost.TEILE || {}).filter((t) => !v.teileVorher.includes(t)).sort();
      if (neuNummern.length !== v.neueTeile.length) {
        const grund = `Es wurden ${neuNummern.length} von ${v.neueTeile.length} Teilen angelegt${fehlerPost ? ` (WinMAX: ${fehlerPost})` : ''}. Kopfpreise NICHT nachgezogen – bitte in WinMAX prüfen.`;
        protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status: 'unvollständig', grund, neuNummern });
        return asText({ vorgang, status: 'unvollständig – bitte prüfen', grund, angelegte_teile: neuNummern, protokoll_warnung: warnungen.length ? warnungen : undefined });
      }

      // 3. Kopf (und ggf. vorhandene Teile) nachziehen
      let fehlerPut = null;
      if (v.diffs.length) {
        const kopf = {};
        const teileAend = {};
        for (const d of v.diffs) {
          if (d.teil) (teileAend[d.teil] = teileAend[d.teil] || { A2_AEDT: 'x' })[d.feld] = d.neu;
          else kopf[d.feld] = d.neu;
        }
        try {
          await winmax.xcrArtikelAendern({ [v.artikelnr]: { A1_LIEFNR: v.lieferant, ...kopf, A1_AEDT: 'x', ...(Object.keys(teileAend).length ? { TEILE: teileAend } : {}) } });
        } catch (e) {
          fehlerPut = e.message;
          if (e instanceof winmax.SperrVerdacht) {
            protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status: 'wartet (Sperre, Kopf)', sperre: true, diffs: v.diffs });
          }
        }
      }

      // 4. Prüfen
      const nachher = await winmax.xcrArtikel(v.artikelnr).catch(() => null);
      const abweichungen = [];
      v.neueTeile.forEach((t, i) => {
        const teil = nachher && nachher.TEILE ? nachher.TEILE[neuNummern[i]] : null;
        for (const [f, w] of Object.entries({ ...t.felder, ...t.berechnet })) {
          const ist = teil ? teil[f] : undefined;
          if (!gleich(ist, wieWinmaxSpeichert(w), istDezimalfeld(f, w, ist)) && !(istDezimalfeld(f, w, ist) && fastGleich(ist, w))) {
            abweichungen.push({ teil: neuNummern[i], feld: f, erwartet: w, gespeichert: ist ?? null });
          }
        }
      });
      for (const d of v.diffs) {
        if (!fastGleich(feldWert(nachher, d), d.neu)) abweichungen.push({ teil: d.teil, feld: d.feld, erwartet: d.neu, gespeichert: feldWert(nachher, d) ?? null });
      }
      const kopfGesperrt = /nach \d+ s nicht/.test(String(fehlerPut || ''));
      // Hing das Nachziehen des Kopfes, darf die Abschlusszeile die Sperre nicht als "Erfolg" aufheben
      const status = kopfGesperrt
        ? 'wartet – Teile angelegt, Kopf gesperrt'
        : !nachher ? 'unklar – bitte in WinMAX prüfen' : abweichungen.length ? 'angelegt mit Abweichungen – bitte prüfen' : 'angelegt';
      const grund = [fehlerPost && `Anlegen: ${fehlerPost}`, fehlerPut && `Kopf nachziehen: ${fehlerPut}`].filter(Boolean).join(' | ') || undefined;
      protokolliere({ zeit, login: userId, aktion: 'teile_anlegen', artikelnr: v.artikelnr, status, neuNummern, neueTeile: v.neueTeile, diffs: v.diffs, abweichungen, grund });
      return asText({
        vorgang,
        status,
        artikelnr: v.artikelnr,
        angelegte_teile: neuNummern.map((t, i) => ({ teil: t, bezeichnung: v.neueTeile[i].felder.A2_MODELL, art: KZ_BEKANNT[String(v.neueTeile[i].felder.A2_KZ).trim()] })),
        kopf_nachgezogen: v.diffs.filter((d) => !d.teil).map((d) => `${d.feld}: ${d.alt} → ${d.neu}`),
        abweichungen,
        grund,
        protokoll_warnung: warnungen.length ? warnungen : undefined,
        hinweis: 'In WinMAX stehen im Protokoll "Artikelteil … erfasst (XcalibuR)" und "Artikel bearbeitet (XcalibuR)". Angehängte Teile lassen sich über den Connector nicht zurücknehmen.',
      });
    }
  }

  server.registerTool(
    'artikel_vorschau_details',
    {
      title: 'Vorschau im Detail',
      description:
        'Liefert zu einer offenen Vorschau (artikel_aendern_vorschau oder artikel_anlegen_vorschau) alle Angaben einzelner Artikel als Objekt: bei Änderungen jedes Feld mit alt/neu, Anzeigename, Preis-/Berechnungs-Kennzeichen, Hinweisen und Pflegeregeln; bei Neuanlagen jedes Feld mit Wert und Quelle. Ändert nichts und verbraucht den Bestätigungscode nicht.',
      inputSchema: {
        bestaetigungscode: z.string().describe('Code der offenen Vorschau'),
        artikel: z.array(z.string()).max(10).optional()
          .describe('Bei Änderungen Artikelnummern, bei Neuanlagen die laufende Nr. ("1", "2" …); ohne Angabe die ersten 5'),
      },
    },
    async ({ bestaetigungscode, artikel }) => {
      aufraeumen();
      const code = String(bestaetigungscode).trim().toUpperCase();
      const v = vorschauen.get(code);
      if (!v) return asError('Bestätigungscode unbekannt oder abgelaufen. Bitte neue Vorschau erstellen.');
      if (v.userId !== userId) return asError('Dieser Bestätigungscode gehört zu einem anderen Login.');
      if (!v.details) return asError('Zu dieser Vorschau gibt es keine Details (nur bei Änderungen und Neuanlagen).');
      const alle = Object.keys(v.details);
      const gewuenscht = artikel && artikel.length ? artikel.map((a) => String(a).trim()) : alle.slice(0, 5);
      const unbekannt = gewuenscht.filter((a) => !v.details[a]);
      return asText({
        typ: v.typ,
        in_vorschau: alle.length,
        artikel: gewuenscht.filter((a) => v.details[a]).map((a) => v.details[a]),
        unbekannt: unbekannt.length ? unbekannt : undefined,
        weitere: alle.length > gewuenscht.length ? `Weitere in dieser Vorschau: ${alle.filter((a) => !gewuenscht.includes(a)).join(', ')}` : undefined,
      });
    }
  );

  server.registerTool(
    'artikel_regeln',
    {
      title: 'Pflegeregeln für Artikelstammdaten',
      description: 'Liefert die verbindlichen Pflegeregeln des Hauses für Artikelstammdaten (Bezeichnung, Modelle, Ausführungen, Lieferzeit, EAN, Lieferantenartikelnummer, Preise) samt Feldzuordnung in WinMAX. Vor jeder Pflege lesen.',
      inputSchema: {},
    },
    async () => ({ content: [{ type: 'text', text: REGELN_TEXT }] })
  );

  server.registerTool(
    'artikel_pruefen',
    {
      title: 'Artikel gegen die Pflegeregeln prüfen',
      description:
        'Prüft Artikel gegen die Pflegeregeln (siehe artikel_regeln) und liefert je Artikel die Befunde (Verstoß/Hinweis) mit Feld, Regel und – wo eindeutig – einem Korrekturvorschlag. Ändert nichts. Auswahl über Artikelnummern, Suchbegriff, Lieferant und/oder Warengruppe. Korrekturen danach über artikel_aendern_vorschau. Vorschläge, die eine inhaltliche Entscheidung brauchen (z. B. Kundenmodellname), nicht raten, sondern mit dem Benutzer klären.',
      inputSchema: {
        artikelnummern: z.array(z.string()).max(MAX_ARTIKEL).optional().describe(`Bestimmte Artikel (max. ${MAX_ARTIKEL})`),
        suchbegriff: z.string().optional().describe('Suchbegriff wie bei artikel_suchen'),
        lieferant: z.string().optional().describe('Lieferantennummer'),
        warengruppe: z.string().optional().describe('Warengruppennummer'),
        anzahl: z.number().int().min(1).max(200).optional().describe('Anzahl Artikel (Standard 50, max. 200)'),
        ab: z.number().int().min(0).optional().describe('Überspringen (nächste Seite)'),
        nurMitBefunden: z.boolean().optional().describe('Nur Artikel mit Befunden ausgeben (Standard true)'),
      },
    },
    async ({ artikelnummern, suchbegriff, lieferant, warengruppe, anzahl = 50, ab = 0, nurMitBefunden = true }) => {
      let artikel = [];
      let hinweis;
      const passt = (a) => (!lieferant || String(a.A1_LIEFNR).trim() === lieferant.trim())
        && (!warengruppe || String(a.A1_WGRNR).trim() === warengruppe.trim());

      if (artikelnummern && artikelnummern.length) {
        artikel = await mitBegrenzung(artikelnummern.map((n) => n.trim()), 5, async (nr) => (await winmax.xcrArtikel(nr)) || { artikelnr: nr, fehler: ['nicht gefunden'] });
      } else if (suchbegriff && suchbegriff.trim()) {
        const nummern = await winmax.xcrArtikelsuche(suchbegriff.trim(), { lieferant: lieferant && lieferant.trim(), warengruppe: warengruppe && warengruppe.trim() });
        if (nummern.length > ab + anzahl) hinweis = `${nummern.length} Treffer – geprüft ${ab + 1} bis ${ab + anzahl}; weitere mit "ab".`;
        const alle = await mitBegrenzung(nummern.slice(ab, ab + anzahl), 5, async (nr) => (await winmax.xcrArtikel(nr)) || { artikelnr: nr, fehler: ['nicht gefunden'] });
        artikel = alle.filter((a) => a.fehler || passt(a));
      } else if (lieferant || warengruppe) {
        artikel = await winmax.xcrArtikelListe(lieferant || '*', warengruppe || '*', anzahl, ab);
      } else {
        return asError('Bitte artikelnummern, suchbegriff, lieferant oder warengruppe angeben.');
      }

      const ergebnisse = artikel.map((a) => {
        if (a.fehler) return { artikelnr: a.artikelnr, fehler: a.fehler };
        const befunde = pruefeArtikel(a);
        return {
          artikelnr: a.A1_NR,
          bezeichnung: [a.A1_BEZEICHNUNG, a.A1_MODELL].filter(Boolean).join(' '),
          verstoesse: befunde.filter((x) => x.art === 'Verstoß').length,
          hinweise: befunde.filter((x) => x.art === 'Hinweis').length,
          befunde,
        };
      });
      const zaehler = {};
      for (const e of ergebnisse) for (const b of e.befunde || []) {
        const k = `${b.feld} (${b.art})`;
        zaehler[k] = (zaehler[k] || 0) + 1;
      }
      const ausgabe = nurMitBefunden ? ergebnisse.filter((e) => e.fehler || (e.befunde && e.befunde.length)) : ergebnisse;
      return asText({
        geprueft: ergebnisse.length,
        ab,
        mit_verstoessen: ergebnisse.filter((e) => e.verstoesse > 0).length,
        ohne_befund: ergebnisse.filter((e) => e.befunde && !e.befunde.length).length,
        befunde_nach_feld: Object.fromEntries(Object.entries(zaehler).sort((x, y) => y[1] - x[1])),
        hinweis,
        artikel: ausgabe,
      });
    }
  );

  server.registerTool(
    'lieferanten_liste',
    {
      title: 'Lieferanten auflisten',
      description: 'Liefert alle WinMAX-Lieferanten (Nummer, Name, Zentralregulierungsnummern).',
      inputSchema: {},
    },
    async () => asText(await winmax.listSuppliers())
  );

  server.registerTool(
    'warengruppen_liste',
    {
      title: 'Warengruppen auflisten',
      description: 'Liefert alle WinMAX-Warengruppen und Verbandswarengruppen.',
      inputSchema: {},
    },
    async () => asText(await winmax.listArticleGroups())
  );
}

module.exports = {
  registerArtikelTools,
  normalisiereZahl,
  intern: {
    baueAenderungsVorschau, vergleicheTolerant, fuehreAenderungenAus, zaehleStatus, anhalteAngaben, haengendAngekommen, gleich, gleichGespeichert, istDezimalfeld, wieWinmaxSpeichert, PREISFELD, MAX_ARTIKEL, VORSCHAU_TTL_MS,
  },
  _test: { kennzeichenHinweise, normalisiere, normalisiereZahl, istDezimalfeld, gleich, vergleiche, wieWinmaxSpeichert, zeichenProbleme, berechneNetto, kalkulation, nachziehen },
};
