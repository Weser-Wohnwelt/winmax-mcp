// Feldkatalog und Wertelisten direkt aus WinMAX (XcalibuR: GET /ARTIKEL?INFO, /METADATA und die Nachschlage-Routen).
// Damit prüfen die Vorschauen gegen WinMAX selbst: Anzeigename, änderbar, Pflicht, Länge, Typ, gültige Codes.
// Zwischengespeichert (1 Stunde, unvollständig 5 Minuten); ist WinMAX nicht erreichbar, laufen die Vorschauen mit der
// Grundprüfung weiter und sagen das. Fehlt ein Wert in einer Liste, wird diese Liste vor der Ablehnung einmal neu geladen
// (neuer Lieferant / neue Warengruppe soll nicht eine Stunde lang abgewiesen werden).
const winmax = require('./winmaxClient');

const TTL_MS = 60 * 60 * 1000;
const TTL_UNVOLLSTAENDIG_MS = 5 * 60 * 1000;
const FEHLER_PAUSE_MS = 60 * 1000;
const LISTE_NEU_NACH_MS = 60 * 1000;
const LIEFERANT_NICHT_GEFUNDEN_MS = 60 * 1000;

// Felder, deren Werte aus einer Liste stammen müssen (Lookup aus ?INFO). A1_BEZEICHNUNG hat zwar einen Lookup auf
// die Warengruppen (Vorschlag), ist aber freier Text – deshalb nicht dabei.
const LISTENFELD = /^(A1_LIEFNR|A1_WGRNR|A1_BST|A1_TPR[1-4]|A1_LAYOUT|A2_LAYOUT|A1_MONTAGEART|A1_MWST|A2_KZ|A1_FIL)$/;
const GANZZAHL_TYP = /^(INTEGER|SMALLINT|BIGINT|SHORT|LONG)$/;
const TEXT_TYP = /^(VARCHAR|CHAR|VARYING|TEXT|CSTRING)$/;

let cache = null;
let laufend = null;
let letzterFehler = 0;
const lieferantenCache = new Map(); // nr -> { ablauf, daten }

function text(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

const istObjekt = (v) => v && typeof v === 'object' && !Array.isArray(v);

// Antwort einer Nachschlage-Route in eine Map code -> Text. Wirft bei unerwarteter Form (-> Liste gilt als fehlend).
function listeAusAntwort(name, daten) {
  const m = new Map();
  const zeilen = () => {
    if (!Array.isArray(daten)) throw new Error(`${name}: Liste erwartet`);
    return daten.filter((e) => e && typeof e === 'object');
  };
  switch (name) {
    case 'PREISTEXTE':
      for (const e of zeilen()) m.set(text(e.TX_NR), text(e.TX_TEXT).replace(/\s+/g, ' '));
      break;
    case 'STEUER':
      for (const e of zeilen()) m.set(String(Number(e.ST_NR)), `${Number(e.ST_MWST).toLocaleString('de-DE')} %`);
      break;
    case 'PREISSCHILDER':
      for (const e of zeilen()) {
        const n = text(Array.isArray(e) ? e[0] : e);
        if (n) m.set(n, n);
      }
      break;
    case 'FILIALEN':
      for (const e of zeilen()) m.set(text(e.F2_NR), text(e.F2_NAM1));
      break;
    case 'WARENGRUPPEN':
      for (const e of zeilen()) m.set(text(e.W1_NR), [text(e.W1_HAUPT), text(e.W1_NEBEN)].filter(Boolean).join(' / '));
      break;
    case 'LIEFERANTEN':
      for (const e of zeilen()) m.set(text(e.L1_NR), [text(e.L1_NAM1), text(e.L1_NAM2)].filter(Boolean).join(' '));
      break;
    default: // ARTIKELKENNZEICHEN, TEILEMERKER, MONTAGEART: { code: text }
      if (!istObjekt(daten) || 'ERROR' in daten) throw new Error(`${name}: Objekt erwartet`);
      for (const [k, v] of Object.entries(daten)) m.set(text(k), text(v));
  }
  m.delete('');
  if (!m.size) throw new Error(`${name}: leer`);
  return m;
}

const LISTEN = ['PREISTEXTE', 'STEUER', 'PREISSCHILDER', 'FILIALEN', 'ARTIKELKENNZEICHEN', 'TEILEMERKER', 'MONTAGEART', 'WARENGRUPPEN', 'LIEFERANTEN'];

async function ladeListe(name) {
  return listeAusAntwort(name, await winmax.xcrLesen(`/${name}`));
}

async function ladeNeu() {
  const [info, meta, ...listen] = await Promise.all([
    winmax.xcrLesen('/ARTIKEL?INFO'),
    winmax.xcrLesen('/METADATA').catch(() => null), // kann bei Umlauten leer sein – dann ohne
    ...LISTEN.map((l) => ladeListe(l).catch((e) => { console.error(`Werteliste ${l} nicht geladen:`, e.message); return null; })),
  ]);
  if (!istObjekt(info) && !Array.isArray(info)) throw new Error('Feldkatalog (?INFO) leer');
  const felder = new Map();
  for (const f of Object.values(info)) {
    if (!f || !f.Name) continue;
    const call = text(f.LookupValueCall).replace(/^XCALIBUR\//, '');
    felder.set(f.Name, {
      name: f.Name,
      tabelle: f.Relation,
      anzeige: text(f.DisplayName) || f.Name,
      laenge: Number(f.Length) || null,
      typ: text(f.Type).toUpperCase(),
      liste: LISTENFELD.test(f.Name) && LISTEN.includes(call) ? call : null,
      vorschlagsliste: call || null,
      aenderbar: f.Changeable !== false,
      pflicht: f.Mandatory === true,
      formel: text(f.ValueFormula).replace(/\s+/g, ' ') || null,
      lieferantFeld: text(f.SupplierDefaultField) || null,
      beschreibung: text(f.Description) || null,
      standard: text(f.DefaultValue) || null,
    });
  }
  if (!felder.size) throw new Error('Feldkatalog (?INFO) ohne Felder');
  const metaMap = new Map();
  for (const e of Array.isArray(meta) ? meta : []) {
    if (!e || !e.FIELD_NAME) continue;
    metaMap.set(text(e.FIELD_NAME), { typ: text(e.FIELD_TYPE).toUpperCase(), laenge: Number(e.FIELD_LENGTH) || null, scale: Number(e.FIELD_SCALE) || 0 });
  }
  const werte = {};
  const stand = {};
  const jetzt = Date.now();
  LISTEN.forEach((l, i) => {
    werte[l] = listen[i];
    stand[l] = jetzt;
  });
  const fehlend = LISTEN.filter((l) => !werte[l]);
  return { felder, meta: metaMap, listen: werte, listenStand: stand, fehlend, geladen: new Date() };
}

// Katalog holen (zwischengespeichert). Liefert null, wenn WinMAX ihn nicht liefert (dann 1 min Pause bis zum nächsten Versuch).
async function katalog() {
  if (cache) {
    const alter = Date.now() - cache.geladen.getTime();
    if (alter < (cache.fehlend.length ? TTL_UNVOLLSTAENDIG_MS : TTL_MS)) return cache;
  }
  if (Date.now() - letzterFehler < FEHLER_PAUSE_MS) return cache;
  if (!laufend) {
    laufend = ladeNeu()
      .then((k) => { cache = k; return k; })
      .catch((e) => {
        letzterFehler = Date.now();
        console.error('Feldkatalog nicht geladen:', e.message);
        return cache; // alten Stand weiter nutzen
      })
      .finally(() => { laufend = null; });
  }
  return laufend;
}

// Hinweis für die Vorschauen, wenn nicht vollständig gegen WinMAX geprüft wurde
function katalogHinweis(kat) {
  if (!kat) return 'WinMAX-Feldkatalog nicht erreichbar – nur Grundprüfung (Länge, Codes und "änderbar" nicht geprüft)';
  if (kat.fehlend && kat.fehlend.length) return `Wertelisten nicht geladen, Codes dort nicht geprüft: ${kat.fehlend.join(', ')}`;
  return undefined;
}

// Vor der Prüfung: Fehlen Werte in einer Liste, die älter als 1 min ist, die Liste einmal neu laden.
// paare: Liste von [feld, wert]
async function frischeListen(kat, paare) {
  if (!kat) return;
  const neu = new Set();
  for (const [feld, wert] of paare) {
    const f = kat.felder.get(feld);
    const w = text(wert);
    if (!f || !f.liste || !w) continue;
    const liste = kat.listen[f.liste];
    const schluessel = f.liste === 'STEUER' && /^\d+$/.test(w) ? String(Number(w)) : w;
    const fehlt = !liste || !liste.has(schluessel);
    if (fehlt && Date.now() - ((kat.listenStand && kat.listenStand[f.liste]) || 0) > LISTE_NEU_NACH_MS) neu.add(f.liste);
  }
  for (const l of neu) {
    try {
      kat.listen[l] = await ladeListe(l);
      kat.fehlend = (kat.fehlend || []).filter((x) => x !== l);
    } catch (e) {
      console.error(`Werteliste ${l} nicht neu geladen:`, e.message);
    }
    if (kat.listenStand) kat.listenStand[l] = Date.now();
  }
}

function anzeigeName(kat, feld) {
  const f = kat && kat.felder.get(feld);
  return f ? f.anzeige : null;
}

function typVon(kat, feld) {
  const f = kat.felder.get(feld);
  const m = kat.meta.get(feld);
  const roh = (f && f.typ) || (m && m.typ) || '';
  if (/^NUMERIC|^DECIMAL|^DOUBLE|^FLOAT/.test(roh) || (m && /INT64/.test(m.typ) && m.scale < 0)) return 'zahl';
  if (GANZZAHL_TYP.test(roh) || (m && /INT64/.test(m.typ) && !m.scale)) return 'ganzzahl';
  if (TEXT_TYP.test(roh)) return 'text';
  if (/DATE|TIMESTAMP/.test(roh)) return 'datum';
  if (/BLOB/.test(roh)) return 'langtext';
  return null;
}

function maxZeichen(kat, feld) {
  if (typVon(kat, feld) !== 'text') return null;
  const f = kat.felder.get(feld);
  const m = kat.meta.get(feld);
  return (f && f.laenge) || (m && m.laenge) || null;
}

function kurzListe(liste, n = 25) {
  const e = [...liste.entries()].map(([k, v]) => (k === v ? k : `${k} = ${v}`));
  return e.length > n ? `${e.slice(0, n).join(', ')} … (${e.length} Werte, siehe Werkzeug wertelisten)` : e.join(', ');
}

// Prüft einen (bereits normalisierten) Wert gegen den Katalog. anlegen=true: Felder, die WinMAX nur beim
// Anlegen setzt (z. B. Lieferant), sind erlaubt.
function pruefeWert(kat, feld, wert, { anlegen = false } = {}) {
  const fehler = [];
  const hinweise = [];
  if (!kat) return { fehler, hinweise };
  const f = kat.felder.get(feld);
  const name = f ? `${feld} (${f.anzeige})` : feld;
  const w = text(wert);
  if (f && !f.aenderbar && !anlegen) fehler.push(`${name} ist in WinMAX nicht änderbar`);
  if (!w) {
    if (f && f.pflicht) fehler.push(`${name} ist ein Pflichtfeld und darf nicht leer sein`);
    return { fehler, hinweise };
  }
  const typ = typVon(kat, feld);
  const max = maxZeichen(kat, feld);
  if (max && w.length > max) fehler.push(`${name}: höchstens ${max} Zeichen (sind ${w.length})`);
  if (typ === 'ganzzahl' && !/^-?\d+$/.test(w)) fehler.push(`${name}: nur ganze Zahlen (WinMAX-Feldtyp Ganzzahl)`);
  if (f && f.liste) {
    const liste = kat.listen[f.liste];
    if (liste && liste.size) {
      const schluessel = f.liste === 'STEUER' && /^\d+$/.test(w) ? String(Number(w)) : w;
      if (!liste.has(schluessel)) {
        const vorschlag = /^\d$/.test(w) && liste.has(`0${w}`) ? ` – gemeint ist vermutlich "0${w}"` : '';
        fehler.push(`${name}: "${w}" ist kein gültiger Wert${vorschlag}. Gültig: ${kurzListe(liste)}`);
      }
    }
  }
  return { fehler, hinweise };
}

// Lieferanten-Konditionen (Rabatte, Skonto, KAA, Lieferzeit …) aus /LIEFERANTEN/<Nr>?DETAIL.
// Gefunden: 1 h zwischengespeichert; nicht gefunden (leere Antwort): 1 min; Abruffehler: nicht gespeichert, wird geworfen.
async function lieferantDetail(nr) {
  const key = text(nr);
  if (!/^\d{1,7}$/.test(key)) return null;
  const c = lieferantenCache.get(key);
  if (c && c.ablauf > Date.now()) return c.daten;
  const antwort = await winmax.xcrLesen(`/LIEFERANTEN/${key}?DETAIL`); // Fehler gehen an den Aufrufer
  const daten = Array.isArray(antwort) && antwort.length && istObjekt(antwort[0]) ? antwort[0] : null;
  if (lieferantenCache.size > 2000) lieferantenCache.clear();
  lieferantenCache.set(key, { ablauf: Date.now() + (daten ? TTL_MS : LIEFERANT_NICHT_GEFUNDEN_MS), daten });
  return daten;
}

// Konditionen gehören zusammen (Rabattkette, Skonto, Zahlungsziele): stammen sie aus der Vorlage oder eigenen
// Angaben, werden sie nicht feldweise mit Lieferanten-Werten aufgefüllt.
const KONDITIONSFELD = /^A1_(RAB\d|SKTO|STG|VTG)$/;

// Vorgabewerte des Lieferanten für einen neuen Artikel (wie WinMAX: SupplierDefaultField aus ?INFO).
// KAA wird nicht übernommen (ergibt sich aus dem VKP) – sie dient nur dem VK-Vorschlag.
// vorhanden: bereits belegte Felder (Vorlage + eigene); vorlage: true, wenn eine Vorlage verwendet wird.
// Liefert { vorgaben, nichtUebernommen } – nichtUebernommen = Konditionen des Lieferanten, die wegen Vorlage/eigener
// Konditionen nicht eingesetzt wurden (nur zur Information).
function lieferantenVorgaben(kat, lieferant, vorhanden = {}, vorlage = false) {
  const vorgaben = {};
  const nichtUebernommen = {};
  if (!kat || !lieferant) return { vorgaben, nichtUebernommen };
  const eigeneKonditionen = vorlage || Object.keys(vorhanden).some((k) => KONDITIONSFELD.test(k) && text(vorhanden[k]) !== '' && Number(vorhanden[k]) !== 0);
  for (const f of kat.felder.values()) {
    if (!f.lieferantFeld || f.tabelle !== 'FART_1' || /^A1_KAA\d$/.test(f.name)) continue;
    const w = text(lieferant[f.lieferantFeld]);
    if (w === '' || Number(w) === 0) continue;
    if (f.name in vorhanden && text(vorhanden[f.name]) !== '') continue;
    if (KONDITIONSFELD.test(f.name) && eigeneKonditionen) {
      nichtUebernommen[f.name] = w;
      continue;
    }
    vorgaben[f.name] = w;
  }
  return { vorgaben, nichtUebernommen };
}

function lieferantenKaa(lieferant) {
  const kaa = {};
  if (!lieferant) return kaa;
  for (let i = 1; i <= 4; i++) {
    const w = Number(text(lieferant[`L1_${i}KAA`]));
    if (w > 0) kaa[i] = w;
  }
  return kaa;
}

module.exports = {
  katalog, katalogHinweis, frischeListen, pruefeWert, anzeigeName, lieferantDetail, lieferantenVorgaben, lieferantenKaa, maxZeichen, typVon, kurzListe, LISTEN, KONDITIONSFELD,
  _test: { listeAusAntwort, setzeCache: (k) => { cache = k; } },
};
