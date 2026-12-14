// Verlustfreie, kurze Darstellung der Vorschauen (Phase B).
// Grundsatz: Keine Änderung verschwindet. Jede Feldänderung steht entweder einzeln in "aenderungen" oder – wenn sie
// bei mindestens GRUPPE_AB Artikeln gleich ist – einmal in "gleiche_aenderungen" mit ALLEN Artikelnummern.
// Preise, Kennungen und Steuerfelder stehen immer einzeln je Artikel. Auffälliges steht zusätzlich oben.

const { erwarteteWarengruppe } = require('./artikelRegeln');

const GRUPPE_AB = 3;
// Immer einzeln je Artikel: Preise/Kalkulation, Kennungen, Kennzeichen, Webshop, MwSt, Preistexte, Lieferant, Teilemerker
const IMMER_EINZELN = /^A[12]_(VKP\d|BEKP|NEKP|NNEKP|EKP\d?|RAB\d|SKTO\d?|KAA\d|BARCODE|LIEFART|LIEFNR|BST|WEBSPERRE|MWST|TPR\d|KZ|STG)$/;
const MASSFELD = /^A[12]_(BREITE|HOEHE|TIEFE|GEWICHT|VOLUMEN|SITZHOEHE|SITZTIEFE|DURCHMESSER|FLAECHE)$/;
const KENNUNG = /^A[12]_(BARCODE|LIEFART|VBNR)$/;
const PREIS_SPRUNG = /^A[12]_(VKP\d|BEKP)$/;
const NETTO = /^A[12]_(NEKP|NNEKP)$/;
const DIFF_FELDER_VOLUMEN = new Set(['A1_VOLUMEN', 'A1_BREITE', 'A1_HOEHE', 'A1_TIEFE']);
// Hinweise aus vergleiche()/nachziehen(), die eine Entscheidung brauchen -> auch nach oben
const WICHTIGER_HINWEIS = /^(ACHTUNG|Kalkulation VKP)|passen nicht|Apostroph|RÜCKFRAGE/;

function roh(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

// Vollständiger Wert für die Tabelle (nichts abschneiden), Zeilenumbrüche sichtbar
function wert(v) {
  const s = roh(v);
  return s === '' ? '(leer)' : `"${s.replace(/\r?\n/g, ' ⏎ ')}"`;
}

function zahl(v) {
  const s = roh(v).replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null;
}

function feldName(d) {
  return `${d.teil ? `Teil ${d.teil} ` : ''}${d.bezeichnung ? `${d.bezeichnung} (${d.feld})` : d.feld}`;
}

function woerter(s) {
  return roh(s).toLowerCase().split(/[^a-zäöüß]+/).filter((w) => w.length >= 3);
}

// Artikelart geändert? Zuerst über die Warengruppen-Zuordnung ("Kommode" -> "Highboard": 6040 -> 2010),
// sonst über die Wörter (Umlaut-Schreibweisen und Füllwörter angeglichen).
const FUELLWOERTER = new Set(['mit', 'und', 'für', 'inkl', 'set', 'der', 'die', 'das', 'aus', 'von']);
function artikelartGewechselt(alt, neu) {
  const ea = erwarteteWarengruppe(alt);
  const en = erwarteteWarengruppe(neu);
  if (ea && en) {
    if (ea.wgr !== en.wgr) return true;
    // gleiche Gruppe: nur gleich, wenn ein Begriff im anderen steckt (Esstisch/Tisch), sonst z. B. Tisch -> Stuhl
    const a = ea.begriff.replace(/-/g, '');
    const n = en.begriff.replace(/-/g, '');
    return !(a.endsWith(n) || n.endsWith(a));
  }
  const norm = (s) => woerter(s).map((w) => w.replace(/ae/g, 'ä').replace(/oe/g, 'ö').replace(/ue/g, 'ü')).filter((w) => !FUELLWOERTER.has(w));
  const a = norm(alt);
  const n = norm(neu);
  if (!a.length || !n.length) return false;
  // Wortstamm grob: gemeinsame Anfänge ab 4 Buchstaben (Stühle/Stuhl, Komode/Kommode bleiben gleich)
  const stamm = (w) => w.replace(/[äöü]/g, (c) => ({ ä: 'a', ö: 'o', ü: 'u' }[c])).replace(/(.)\1/g, '$1').slice(0, 4);
  const teilt = (x, y) => x.some((w) => y.some((v) => v.includes(w) || w.includes(v) || stamm(v) === stamm(w)));
  return !teilt(a, n);
}

// Gründe, warum eine einzelne Feldänderung auffällt (Kopf und Teile; kopfbezogene Prüfungen nur am Kopf)
function auffaelligGruende(d) {
  const g = [];
  const alt = roh(d.alt);
  const neu = roh(d.neu);
  if (alt !== '' && neu === '' && !(d.dezimal && zahl(alt) === 0)) g.push('Feld wird geleert');
  if (d.dezimal && neu !== '' && zahl(neu) === 0 && zahl(alt) && !d.berechnet) g.push('wird auf 0 gesetzt');
  if (KENNUNG.test(d.feld) && alt !== '' && neu !== '') {
    g.push(/_BARCODE$/.test(d.feld) ? 'EAN wird überschrieben' : /_VBNR$/.test(d.feld) ? 'Verbandsnummer wird überschrieben' : 'Lief.-Art.-Nr. wird überschrieben');
  }
  if (PREIS_SPRUNG.test(d.feld)) {
    const a = zahl(alt);
    const n = zahl(neu);
    if (a > 0 && n > 0 && (n / a >= 5 || a / n >= 5)) g.push(`Preis ändert sich um mehr als Faktor 5 (Komma/Einheit prüfen)`);
  }
  if (NETTO.test(d.feld) && d.berechnet && zahl(neu) !== null && zahl(neu) <= 0) g.push('berechneter Netto-Preis ist 0 oder negativ');
  if (MASSFELD.test(d.feld)) {
    const a = zahl(alt);
    const n = zahl(neu);
    if (a && a > 0 && n !== null && Math.abs(n - a) / a > 0.2) g.push(`Abweichung ${Math.round(((n - a) / a) * 100)} %`);
  }
  if (d.teil) return g;
  if (d.feld === 'A1_WGRNR') g.push('Warengruppe wechselt – verschiebt die Umsatzstatistik');
  if (d.feld === 'A1_BST') g.push('Artikelkennzeichen wechselt (steuert Bestellung und Verkauf)');
  if (d.feld === 'A1_WEBSPERRE') g.push(neu === '1' ? 'wird im Webshop angezeigt' : neu === '0' ? 'wird im Webshop NICHT mehr angezeigt' : 'Webshop-Freigabe wechselt');
  if (d.feld === 'A1_MWST') g.push('MwSt-Schlüssel wechselt');
  if (d.feld === 'A1_LIEFNR') g.push('Lieferant wechselt');
  if (d.feld === 'A1_BEZEICHNUNG' && artikelartGewechselt(alt, neu)) g.push('Artikelart geändert?');
  if (d.feld === 'A1_UMSATZSPERRE') g.push('Statistik/Umsatz-Sperre wechselt');
  return g;
}

// Volumen (m³) gegen Breite x Höhe x Tiefe (cm) nach der Änderung: Die Verpackung darf je Seite 15 cm größer sein
// als das Möbel, mehr nicht (Hinweis auf Einheit oder falsche Zeile). Zerlegte Möbel dürfen kleiner sein.
function volumenBefund(nachher) {
  const v = zahl(nachher.A1_VOLUMEN);
  const b = zahl(nachher.A1_BREITE);
  const h = zahl(nachher.A1_HOEHE);
  const t = zahl(nachher.A1_TIEFE);
  if (!(v > 0 && b > 0 && h > 0 && t > 0)) return null;
  const grenze = ((b + 15) * (h + 15) * (t + 15)) / 1e6;
  const de = (x) => (Math.round(x * 1000) / 1000).toString().replace('.', ',');
  if (v > grenze) return `Volumen ${de(v)} m³ ist größer als Breite x Höhe x Tiefe plus Verpackung (höchstens ${de(grenze)} m³) – Einheit oder Zeile prüfen`;
  if (Math.max(b, h, t) > 500) return `Maß über 500 cm (${de(Math.max(b, h, t))}) – Millimeter statt Zentimeter?`;
  return null;
}

// ergebnisse: je Artikel { artikelnr, bezeichnung, diffs, hinweise, regeln: { behoben[], neu[], bleiben }, nachher }
function formatiereAenderungen(ergebnisse) {
  const auffaellig = [];
  const zeilen = [];
  const gruppen = new Map(); // schlüssel -> { d, artikel[] }
  const hinweise = new Map(); // text -> artikel[]
  const behoben = new Map();
  const neuVerstoesse = [];
  let bleiben = 0;

  // Gruppierbare Änderungen zählen
  const schluessel = (d) => JSON.stringify([d.feld, roh(d.alt), roh(d.neu)]);
  const anzahl = new Map();
  for (const e of ergebnisse) {
    for (const d of e.diffs) {
      if (d.teil || IMMER_EINZELN.test(d.feld) || d.preisrelevant || d.berechnet || auffaelligGruende(d).length) continue;
      anzahl.set(schluessel(d), (anzahl.get(schluessel(d)) || 0) + 1);
    }
  }

  for (const e of ergebnisse) {
    for (const d of e.diffs) {
      const gruende = auffaelligGruende(d);
      const marker = `${d.preisrelevant ? ' [Preis]' : ''}${d.berechnet ? ' [berechnet]' : ''}`;
      if (gruende.length) auffaellig.push(`${e.artikelnr} ${feldName(d)}: ${wert(d.alt)} → ${wert(d.neu)} – ${gruende.join('; ')}`);
      const k = schluessel(d);
      if (!gruende.length && !d.teil && !IMMER_EINZELN.test(d.feld) && !d.preisrelevant && !d.berechnet && anzahl.get(k) >= GRUPPE_AB) {
        const g = gruppen.get(k) || { d, artikel: [] };
        g.artikel.push(e.artikelnr);
        gruppen.set(k, g);
      } else {
        zeilen.push(`${e.artikelnr} | ${feldName(d)} | ${wert(d.alt)} → ${wert(d.neu)}${marker}`);
      }
    }
    if (e.nachher && e.diffs.some((d) => !d.teil && DIFF_FELDER_VOLUMEN.has(d.feld))) {
      const v = volumenBefund(e.nachher);
      if (v) auffaellig.push(`${e.artikelnr}: ${v}`);
    }
    for (const h of e.hinweise || []) {
      if (WICHTIGER_HINWEIS.test(h)) auffaellig.push(`${e.artikelnr}: ${h}`);
      hinweise.set(h, [...(hinweise.get(h) || []), e.artikelnr]);
    }
    if (e.regeln) {
      for (const b of e.regeln.behoben || []) behoben.set(b, (behoben.get(b) || 0) + 1);
      for (const n of e.regeln.neu || []) {
        neuVerstoesse.push(`${e.artikelnr} ${n}`);
        auffaellig.push(`${e.artikelnr}: neuer Regelbefund – ${n}`);
      }
      bleiben += e.regeln.bleiben || 0;
    }
  }

  return {
    auffaellig,
    gleiche_aenderungen: [...gruppen.values()].map((g) => `${feldName(g.d)}: ${wert(g.d.alt)} → ${wert(g.d.neu)} – bei ${g.artikel.length} Artikeln: ${g.artikel.join(', ')}`),
    aenderungen: zeilen,
    hinweise: hinweise.size ? [...hinweise.entries()].map(([text, artikel]) => (ergebnisse.length > 1 ? `${text} (${artikel.length === ergebnisse.length ? 'alle Artikel' : artikel.join(', ')})` : text)) : undefined,
    pflegeregeln: {
      behoben: behoben.size ? Object.fromEntries([...behoben.entries()].map(([k, n]) => [k, n])) : undefined,
      neu: neuVerstoesse.length ? neuVerstoesse : undefined,
      bleiben,
    },
  };
}

// Neuanlage: Felder, die bei allen Artikeln gleich sind (Wert und Quelle), einmal; je Artikel nur der Rest.
// ergebnisse: je Artikel { nr, vorlage, felder: { FELD: { wert, bezeichnung?, quelle, preisrelevant } }, ... }
function formatiereNeuanlagen(ergebnisse) {
  const zeile = (feld, f) => `${f.bezeichnung ? `${f.bezeichnung} (${feld})` : feld} = ${wert(f.wert)} [${f.quelle}]${f.preisrelevant ? ' [Preis]' : ''}`;
  const gemeinsam = new Set();
  if (ergebnisse.length > 1) {
    const erste = ergebnisse[0].felder || {};
    for (const [feld, f] of Object.entries(erste)) {
      if (IMMER_EINZELN.test(feld) && !/^A1_(LIEFNR|BST|WEBSPERRE|MWST|TPR\d|RAB\d|SKTO|STG)$/.test(feld)) continue; // Preise und Kennungen je Artikel
      const gleich = ergebnisse.every((e) => e.felder && e.felder[feld] && roh(e.felder[feld].wert) === roh(f.wert) && e.felder[feld].quelle === f.quelle);
      if (gleich) gemeinsam.add(feld);
    }
  }
  const erste = ergebnisse[0] ? ergebnisse[0].felder || {} : {};
  return {
    gemeinsame_felder: gemeinsam.size ? [...gemeinsam].map((feld) => zeile(feld, erste[feld])) : undefined,
    artikel: ergebnisse.map(({ felder, ...rest }) => ({
      ...rest,
      felder: Object.entries(felder || {}).filter(([feld]) => !gemeinsam.has(feld)).map(([feld, f]) => zeile(feld, f)),
    })),
  };
}

module.exports = {
  GRUPPE_AB, IMMER_EINZELN, formatiereAenderungen, formatiereNeuanlagen, auffaelligGruende, volumenBefund, artikelartGewechselt, wert,
};
