// Werkzeuge "protokoll_lesen", "ruecknahme_vorschau" und "ruecknahme" für den Connector "WinMax Artikelpflege"
// (Phase A). Grundlage ist das Änderungsprotokoll data/artikel-aenderungen.jsonl:
// Feldänderungen mit alt/neu je Feld, Bildschritte mit Ergebnis. Zurückgenommen wird nur, was noch so in WinMAX
// steht, wie der Connector es geschrieben hat – spätere Änderungen (von Hand oder per Connector) bleiben unberührt.
const crypto = require('crypto');
const { z } = require('zod');
const winmax = require('./winmaxClient');
const vg = require('./vorgang');
const { intern: art } = require('./artikelTools');
const { intern: bild } = require('./bildTools');

const MAX_ZEILEN = 200;
const MAX_RUECK_BILDARTIKEL = 20;
const VORSCHAU_TTL_MS = 15 * 60 * 1000;

// Rücknahme-Vorschauen nur im Speicher (Einmalgebrauch, 15 Minuten)
const vorschauen = new Map();

function asText(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function asError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function aufraeumen() {
  const jetzt = Date.now();
  for (const [code, v] of vorschauen) if (jetzt > v.ablauf) vorschauen.delete(code);
}

function kurz(w, n = 60) {
  const s = String(w ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// Zeilen, in denen Feldänderungen in WinMAX angekommen sein können (konflikt / nicht gespeichert: nichts geschrieben).
// "fehler" stammt aus sehr alten Zeilen (frühe Versionen); ob dort etwas ankam, entscheidet der Vergleich mit WinMAX.
const FELD_STATUS_RE = /^(gespeichert|teilweise|wartet|unklar|fehler)/;
function istFeldzeile(z) {
  return !z.aktion && z.artikelnr && Array.isArray(z.diffs) && FELD_STATUS_RE.test(String(z.status || ''));
}
function istBildzeile(z) {
  return /^bild_/.test(String(z.aktion || '')) && z.aktion !== 'bild_download' && Array.isArray(z.schritte) && Array.isArray(z.ergebnisse);
}

// --- Auswahl ---

// Zeitraum: "bis" ohne Uhrzeit meint das Ende dieses Tages
function zeitraum(seit, bis) {
  const von = vg.berlinZuDatum(seit).getTime();
  let ende = Infinity;
  if (bis) ende = (/\d:\d/.test(String(bis)) ? vg.berlinZuDatum(bis) : vg.berlinTagesende(bis)).getTime();
  if (ende <= von) throw new Error('"bis" liegt nicht nach "seit".');
  return { von, ende };
}

// Vorgang allein: alle Zeilen; Vorgang + Artikelnummern: nur diese Artikel des Vorgangs (z. B. aus einem Bild-Stapel)
function waehleZeilen(zeilen, { vorgang, artikelnummern, seit, bis }) {
  if (vorgang) {
    const imVorgang = zeilen.filter((z) => z.vorgang === vorgang);
    if (!artikelnummern || !artikelnummern.length) return imVorgang;
    const nummern = new Set(artikelnummern.map((n) => String(n).trim()));
    const fremd = [...nummern].filter((n) => !imVorgang.some((z) => String(z.artikelnr) === n));
    if (fremd.length && imVorgang.length) throw new Error(`Artikel ${fremd.join(', ')} kommt in Vorgang ${vorgang} nicht vor.`);
    return imVorgang.filter((z) => nummern.has(String(z.artikelnr)));
  }
  const { von, ende } = zeitraum(seit, bis);
  const nummern = new Set(artikelnummern.map((n) => String(n).trim()));
  return zeilen.filter((z) => {
    const t = Date.parse(z.zeit);
    return nummern.has(String(z.artikelnr)) && t >= von && t < ende;
  });
}

// --- Planung Felder (rein, testbar) ---

function feldWert(artikel, teil, feld) {
  const quelle = teil ? (artikel && artikel.TEILE ? artikel.TEILE[teil] : null) : artikel;
  return quelle ? quelle[feld] : undefined;
}

// zeilen: Feldzeilen EINES Artikels. Je Feld gilt der Wert vor der ersten und nach der letzten Änderung der Auswahl.
// Zurückgesetzt wird nur, wenn WinMAX noch einen der zuletzt (möglicherweise) geschriebenen Werte hat.
// spaeter: Map "teil|feld" -> Text für Felder, die NACH der Auswahl erneut per Connector geändert wurden.
function planeFeldRuecknahme(zeilen, aktuell, { spaeter = new Map(), jetzt = Date.now() } = {}) {
  const felder = new Map();
  const sortiert = [...zeilen].sort((a, b) => String(a.zeit).localeCompare(String(b.zeit)));
  for (const z of sortiert) {
    // Eine hängende Änderung kann nur innerhalb der Sperrfrist noch durchgehen
    const wartet = vg.istHaengend(z) && Date.parse(z.zeit) >= jetzt - vg.SPERRE_FRIST_MS;
    const sicher = String(z.status || '').startsWith('gespeichert');
    const abw = new Map((z.abweichungen || []).map((a) => [`${a.teil || ''}|${a.feld}`, a]));
    for (const d of z.diffs) {
      const k = `${d.teil || ''}|${d.feld}`;
      const a = abw.get(k);
      // In WinMAX kann der Sollwert stehen (auch verspätet, z. B. nach einer Sperre) oder der nachgelesene Wert
      const moeglich = [d.neu];
      if (a && a.gespeichert !== null && a.gespeichert !== undefined) moeglich.push(a.gespeichert);
      const e = felder.get(k);
      // Ohne sicheres Nachlesen (unklar, fehler, wartet) kann auch der Wert davor noch in WinMAX stehen
      if (!sicher && !a) moeglich.push(...(e ? e.zuletzt : [d.alt ?? '']));
      if (!e) {
        felder.set(k, {
          teil: d.teil || null, feld: d.feld, bezeichnung: d.bezeichnung, ursprung: d.alt ?? '', zuletzt: moeglich, wartet,
          dezimal: !!d.dezimal, preisrelevant: !!d.preisrelevant || !!d.berechnet,
        });
      } else {
        e.zuletzt = moeglich;
        e.wartet = wartet;
        e.dezimal = e.dezimal || !!d.dezimal;
        e.preisrelevant = e.preisrelevant || !!d.preisrelevant || !!d.berechnet;
      }
    }
  }
  let diffs = [];
  const konflikte = [];
  const schonAlt = [];
  let blockiert = false;
  for (const [k, e] of felder) {
    const ist = feldWert(aktuell, e.teil, e.feld);
    const name = `${e.teil ? `Teil ${e.teil} ` : ''}${e.feld}`;
    const preis = e.preisrelevant || art.PREISFELD.test(e.feld);
    if (ist === undefined) {
      konflikte.push({ feld: name, grund: e.teil ? 'Teil nicht mehr vorhanden' : 'Feld nicht vorhanden', preis });
      continue;
    }
    const dez = e.dezimal || art.istDezimalfeld(e.feld, ist, e.ursprung);
    if (art.gleichGespeichert(ist, e.ursprung, dez)) {
      if (e.wartet) {
        // Der hängende Schreibzugriff kann noch durchgehen – dann stünde der neue Wert doch in WinMAX
        blockiert = true;
        konflikte.push({ feld: name, grund: 'Änderung hing an einer Sperre und kann noch nachträglich durchgehen – Artikel in WinMAX bei allen schließen (Abbrechen) und die Rücknahme-Vorschau später wiederholen', preis });
      } else {
        schonAlt.push(name);
      }
      continue;
    }
    if (!e.zuletzt.some((w) => art.gleichGespeichert(ist, art.wieWinmaxSpeichert(String(w)), dez))) {
      konflikte.push({ feld: name, grund: 'seitdem erneut geändert – bleibt, wie es ist', erwartet: kurz(e.zuletzt[0]), jetzt: kurz(ist), preis });
      continue;
    }
    if (spaeter.has(k)) {
      konflikte.push({ feld: name, grund: `später erneut per Connector geändert (${spaeter.get(k)}) – bitte den neuesten Vorgang zuerst zurücknehmen`, preis });
      continue;
    }
    const u = String(e.ursprung);
    if (!dez && (art.wieWinmaxSpeichert(u) !== u || /[^\u0000-ÿ]/.test(u))) {
      konflikte.push({ feld: name, grund: `über die Schnittstelle nicht exakt wiederherstellbar (Apostroph/Sonderzeichen) – bitte in WinMAX von Hand setzen: "${u}"`, preis });
      continue;
    }
    diffs.push({ teil: e.teil, feld: e.feld, bezeichnung: e.bezeichnung, alt: ist, neu: u, dezimal: dez, preisrelevant: preis });
  }
  // Preise/Kalkulation nur als Ganzes zurücksetzen: Bleibt ein Preisfeld stehen, passten Netto-EKP, KAA und
  // Kopfsummen sonst nicht mehr zusammen.
  if (konflikte.some((x) => x.preis)) {
    for (const d of diffs.filter((x) => x.preisrelevant)) {
      konflikte.push({ feld: `${d.teil ? `Teil ${d.teil} ` : ''}${d.feld}`, grund: 'Preis/Kalkulation würde unvollständig zurückgesetzt – bitte per artikel_aendern_vorschau (ggf. neuBerechnen) korrigieren', preis: true });
    }
    diffs = diffs.filter((x) => !x.preisrelevant);
  }
  // Hängende Änderung: an diesem Artikel vorerst gar nichts zurücknehmen
  if (blockiert && diffs.length) {
    for (const d of diffs) konflikte.push({ feld: `${d.teil ? `Teil ${d.teil} ` : ''}${d.feld}`, grund: 'Artikel hat eine hängende Änderung – vorerst nicht zurückgenommen' });
    diffs = [];
  }
  return { diffs, konflikte, schonAlt, blockiert };
}

// --- Planung Bilder ---

const pfadKey = (p) => String(p).toLowerCase();
function ordnerUndName(pfad) {
  const i = String(pfad).lastIndexOf('/');
  return i < 0 ? { ordner: '', datei: String(pfad) } : { ordner: pfad.slice(0, i), datei: pfad.slice(i + 1) };
}

// zeilen: Bildzeilen EINES Artikels; dokumente: aktuelle Ablage. Schritte rückwärts umkehren:
// hochladen -> hochgeladene Datei löschen (nur bei gleicher Prüfsumme), umbenennen -> zurückbenennen, löschen -> nicht möglich.
// pruefsummeVon(dok) liefert die SHA-256 der aktuellen Datei (Hex).
async function planeBildRuecknahme(zeilen, dokumente, pruefsummeVon) {
  const schritte = [];
  const nichtMoeglich = [];
  const schonZurueck = [];
  const konflikte = [];
  // Simulierter Stand der Ablage, damit Folge-Schritte gegen den Stand nach den vorherigen geprüft werden
  const stand = new Map(dokumente.map((d) => [pfadKey(d.pfad), d]));
  const sortiert = [...zeilen].sort((a, b) => String(b.zeit).localeCompare(String(a.zeit)));
  // Erledigte Schritte; Uploads mit unklarem Ergebnis ebenfalls (die Prüfsumme schützt beim Löschen).
  // Andere unklare Schritte nicht still übergehen, sondern melden.
  const erledigteSchritte = (z, melden = false) => {
    const status = new Map(z.ergebnisse.map((e) => [e.schritt, String(e.status || '')]));
    const liste = [];
    z.schritte.forEach((s, i) => {
      const st = status.get(s.schritt || i + 1) || '';
      if (st === 'erledigt') liste.push({ ...s, _ergebnis: z.ergebnisse.find((e) => e.schritt === (s.schritt || i + 1)) });
      else if (/unklar/i.test(st) && s.art === 'hochladen') liste.push({ ...s, _unklar: true });
      else if (/unklar/i.test(st) && melden) konflikte.push(`${s.ziel || s.nach || s.datei || '?'}: Ergebnis damals unklar – bitte mit artikel_bilder prüfen`);
    });
    return liste;
  };
  // Dateien, die in der Auswahl mehrfach angefasst wurden (z. B. erst Hauptbild, später Rolle wieder entfernt),
  // nicht automatisch zurücknehmen – die Reihenfolge der Umbenennungen ließe sich nicht sicher umkehren.
  const zaehler = new Map();
  for (const z of sortiert) {
    for (const s of erledigteSchritte(z)) {
      for (const p of [s.ziel, s.von, s.nach, s.datei].filter(Boolean)) zaehler.set(pfadKey(p), (zaehler.get(pfadKey(p)) || 0) + 1);
    }
  }
  const mehrfach = (s) => [s.ziel, s.von, s.nach, s.datei].filter(Boolean).find((p) => zaehler.get(pfadKey(p)) > 1);
  const gemeldet = new Set();
  for (const z of sortiert) {
    const schritteZ = erledigteSchritte(z, true);
    for (let i = schritteZ.length - 1; i >= 0; i--) {
      const s = schritteZ[i];
      const doppelt = mehrfach(s);
      if (doppelt) {
        if (!gemeldet.has(pfadKey(doppelt))) konflikte.push(`${doppelt} wurde in der Auswahl mehrfach geändert – bitte die Vorgänge einzeln zurücknehmen (neuester zuerst)`);
        gemeldet.add(pfadKey(doppelt));
        continue;
      }
      if (s.art === 'hochladen') {
        const dok = stand.get(pfadKey(s.ziel));
        if (!dok) {
          if (s._unklar) schonZurueck.push(`${s.ziel} wurde damals nicht (sicher) angelegt und ist nicht vorhanden`);
          else konflikte.push(`${s.ziel}: unter diesem Namen nicht mehr vorhanden – evtl. umbenannt (Rolle) oder gelöscht, bitte mit artikel_bilder prüfen`);
          continue;
        }
        const sha = await pruefsummeVon(dok);
        if (!sha || !s.pruefsumme || !sha.startsWith(s.pruefsumme)) {
          konflikte.push(`${s.ziel}: Inhalt weicht vom hochgeladenen Bild ab – wird nicht gelöscht`);
          continue;
        }
        schritte.push({ art: 'loeschen', dok, grund: `Rücknahme: hochgeladenes Bild entfernen (${z.zeit ? vg.zeitText(z.zeit) : ''})` });
        stand.delete(pfadKey(dok.pfad));
      } else if (s.art === 'umbenennen') {
        const von = ordnerUndName(s.von);
        const nach = ordnerUndName(s.nach);
        if (von.ordner !== nach.ordner) {
          konflikte.push(`${s.nach}: Ordner passt nicht zu ${s.von} – nicht zurückbenannt`);
          continue;
        }
        const dok = stand.get(pfadKey(s.nach));
        if (!dok) {
          if (stand.has(pfadKey(s.von))) schonZurueck.push(`${s.von} heißt schon wieder so`);
          else konflikte.push(`${s.nach} nicht mehr vorhanden – nicht zurückbenannt`);
          continue;
        }
        if (stand.has(pfadKey(s.von))) {
          konflikte.push(`${s.von} existiert schon – ${s.nach} nicht zurückbenannt`);
          continue;
        }
        try {
          bild.pruefeZielname(von.datei);
        } catch (e) {
          konflikte.push(`${s.nach}: ${e.message}`);
          continue;
        }
        // Rollen, die das Zurückbenennen wieder vergibt, dürfen inzwischen nicht an einem anderen Bild hängen
        const rollenZurueck = bild.rollenVon({ datei: von.datei, ordner: von.ordner }).filter((r) => !bild.rollenVon(dok).includes(r));
        const inhaber = [...stand.values()].find((x) => x !== dok && bild.rollenVon(x).some((r) => rollenZurueck.includes(r)));
        if (inhaber) {
          konflikte.push(`${s.nach}: Die Rolle ist inzwischen an ${inhaber.pfad} vergeben – nicht zurückbenannt (sonst wäre sie doppelt)`);
          continue;
        }
        // Inhalt seit der Umbenennung unverändert? (Prüfsumme gibt es für Umbenennungen ab Phase B)
        const pruef = s._ergebnis && s._ergebnis.pruefsumme;
        if (pruef) {
          const sha = await pruefsummeVon(dok);
          if (!sha || !sha.startsWith(pruef)) {
            konflikte.push(`${s.nach}: Inhalt seit der Umbenennung geändert – nicht zurückbenannt`);
            continue;
          }
        }
        schritte.push({ art: 'umbenennen', dok, nach: von.datei, grund: `Rücknahme: wieder ${von.datei}` });
        stand.delete(pfadKey(dok.pfad));
        stand.set(pfadKey(s.von), { ...dok, datei: von.datei, pfad: s.von });
      } else {
        nichtMoeglich.push(`${s.datei || s.ziel || '?'} wurde gelöscht – lässt sich nicht wiederherstellen`);
      }
    }
  }
  // Rollen, die durch das Zurückbenennen wieder vergeben werden (für die Prüfung danach)
  const vergebeneRollen = [...new Set(schritte.filter((s) => s.art === 'umbenennen').flatMap((s) => bild.zerlegeName(s.nach).rollen))];
  return { schritte, vergebeneRollen, nichtMoeglich, schonZurueck, konflikte };
}

// --- Ausgabe ---

function zeileKurz(z) {
  const basis = { zeit: vg.zeitText(z.zeit), vorgang: z.vorgang || undefined, artikelnr: z.artikelnr || undefined, status: z.status || undefined };
  if (z.ruecknahme_von) basis.ruecknahme_von = z.ruecknahme_von;
  if (z.aktion === 'vorgang_start') {
    return { ...basis, was: `Vorgang gestartet: ${z.typ}${z.fortsetzung ? ' (Fortsetzung)' : ''}`, artikel: z.artikel && z.artikel.length > 20 ? `${z.artikel.length} Artikel` : z.artikel };
  }
  if (z.aktion === 'vorgang_ende') return { ...basis, was: `Vorgang beendet: ${z.status}`, erledigt: z.erledigt, offen: z.offen, grund: z.grund };
  if (z.aktion === 'anlegen') return { ...basis, was: 'Neuanlage', bezeichnung: z.felder && z.felder.A1_BEZEICHNUNG, lief_art_nr: z.felder && z.felder.A1_LIEFART, grund: z.grund };
  if (z.aktion === 'teile_anlegen') return { ...basis, was: 'Teile angehängt', teile: z.neuNummern, grund: z.grund };
  if (istBildzeile(z) || /^bild_/.test(String(z.aktion || ''))) {
    const status = new Map((z.ergebnisse || []).map((e) => [e.schritt, e.status]));
    return {
      ...basis,
      was: z.aktion,
      schritte: (z.schritte || []).map((s, i) => `${s.art} ${s.ziel || (s.von ? `${s.von} → ${s.nach}` : s.datei || '')}${status.has(s.schritt || i + 1) ? ` (${status.get(s.schritt || i + 1)})` : ''}`),
      grund: z.grund,
    };
  }
  if (Array.isArray(z.diffs)) {
    return {
      ...basis,
      was: 'Feldänderung',
      aenderungen: z.diffs.map((d) => `${d.teil ? `Teil ${d.teil} ` : ''}${d.bezeichnung || d.feld} (${d.feld}): "${kurz(d.alt)}" → "${kurz(d.neu)}"`),
      abweichungen: z.abweichungen && z.abweichungen.length ? z.abweichungen.map((a) => `${a.feld}: erwartet "${kurz(a.erwartet)}", gespeichert "${kurz(a.gespeichert)}"`) : undefined,
      grund: z.grund,
    };
  }
  return { ...basis, was: z.aktion || 'Eintrag' };
}

// Tagesübersicht: Vorgänge zusammenfassen, ältere Zeilen ohne Vorgangs-ID einzeln (gekürzt)
function tagesUebersicht(zeilen) {
  const vorgaenge = new Map();
  const ohne = [];
  for (const z of zeilen) {
    if (z.aktion === 'bild_download') continue;
    if (!z.vorgang) {
      ohne.push(z);
      continue;
    }
    const v = vorgaenge.get(z.vorgang) || { vorgang: z.vorgang, beginn: z.zeit, typ: null, login: z.login, artikel: new Set(), status: {}, ruecknahme_von: undefined };
    if (z.aktion === 'vorgang_start') v.typ = v.typ || z.typ;
    else if (z.aktion === 'vorgang_ende') v.ende = z.status;
    else {
      if (z.artikelnr) v.artikel.add(String(z.artikelnr));
      const s = String(z.status || '?').split(' ')[0];
      v.status[s] = (v.status[s] || 0) + 1;
    }
    if (z.ruecknahme_von) v.ruecknahme_von = z.ruecknahme_von;
    vorgaenge.set(z.vorgang, v);
  }
  return {
    vorgaenge: [...vorgaenge.values()].map((v) => ({
      vorgang: v.vorgang, beginn: vg.zeitText(v.beginn), typ: v.typ, artikel: v.artikel.size, ergebnisse: v.status, ende: v.ende, ruecknahme_von: v.ruecknahme_von,
    })),
    ohne_vorgangs_id: ohne.length
      ? { anzahl: ohne.length, hinweis: 'Einträge aus der Zeit vor Einführung der Vorgangs-ID haben keine. Rücknahme dafür über artikelnummern + seit.', eintraege: ohne.slice(-30).map((z) => ({ zeit: vg.zeitText(z.zeit), artikelnr: z.artikelnr, was: z.aktion || 'Feldänderung', status: z.status })) }
      : undefined,
  };
}

function registerProtokollTools(server, { userId }) {
  server.registerTool(
    'protokoll_lesen',
    {
      title: 'Änderungsprotokoll lesen',
      description:
        'Liest das Änderungsprotokoll des Connectors (alle Änderungen, Neuanlagen, Teile und Bildänderungen mit alt → neu und Ergebnis). Ohne Angabe: Übersicht der Vorgänge von heute. Mit "vorgang": alle Einträge dieses Vorgangs. Mit "artikelnr": die letzten Einträge zu diesem Artikel. Ändert nichts. Nützlich vor einer Rücknahme (ruecknahme_vorschau) oder zur Kontrolle eines Stapels.',
      inputSchema: {
        vorgang: z.string().optional().describe('Vorgangs-ID, z. B. "V261109-1430-3F2A"'),
        artikelnr: z.string().optional().describe('WinMAX-Artikelnummer'),
        datum: z.string().optional().describe('Tag der Übersicht, "TT.MM.JJJJ" (Standard heute)'),
        anzahl: z.number().int().min(1).max(MAX_ZEILEN).optional().describe(`Höchstens so viele Einträge (Standard 30, max. ${MAX_ZEILEN})`),
      },
    },
    async ({ vorgang, artikelnr, datum, anzahl = 30 }) => {
      let zeilen;
      try {
        zeilen = vg.leseProtokoll();
      } catch (e) {
        return asError(`Protokoll nicht lesbar: ${e.message}`);
      }
      if (vorgang) {
        const v = vorgang.trim().toUpperCase();
        const treffer = zeilen.filter((z) => z.vorgang === v && z.aktion !== 'bild_download');
        if (!treffer.length) return asError(`Vorgang ${v} nicht gefunden.`);
        return asText({ vorgang: v, eintraege: treffer.length, gezeigt: Math.min(anzahl, treffer.length), protokoll: treffer.slice(0, anzahl).map(zeileKurz) });
      }
      if (artikelnr) {
        const nr = artikelnr.trim();
        const treffer = zeilen.filter((z) => String(z.artikelnr) === nr && z.aktion !== 'bild_download').reverse();
        return asText({ artikelnr: nr, eintraege: treffer.length, gezeigt: Math.min(anzahl, treffer.length), neueste_zuerst: treffer.slice(0, anzahl).map(zeileKurz) });
      }
      let von;
      let ende;
      try {
        const tag = datum || vg.zeitText(new Date().toISOString()).slice(0, 10);
        von = vg.berlinZuDatum(tag).getTime();
        ende = vg.berlinTagesende(tag).getTime(); // Umstellungstage haben 23 bzw. 25 Stunden
      } catch (e) {
        return asError(e.message);
      }
      const tag = zeilen.filter((z) => {
        const t = Date.parse(z.zeit);
        return t >= von && t < ende;
      });
      return asText({ tag: vg.zeitText(new Date(von).toISOString()).slice(0, 10), eintraege: tag.length, ...tagesUebersicht(tag) });
    }
  );

  server.registerTool(
    'ruecknahme_vorschau',
    {
      title: 'Rücknahme vorbereiten (Vorschau)',
      description:
        `Bereitet die Rücknahme von Änderungen des Connectors vor: Feldänderungen werden auf den Wert vor der Änderung zurückgesetzt, hochgeladene Bilder wieder gelöscht und umbenannte Bilder (Rollen) zurückbenannt. Zurückgenommen wird nur, was in WinMAX noch so steht, wie der Connector es geschrieben hat – spätere Änderungen bleiben (stehen unter "konflikte"). Nicht möglich: Neuanlagen, angehängte Teile, gelöschte Bilder. Auswahl über "vorgang" (Vorgangs-ID aus dem Ergebnis bzw. protokoll_lesen; mit "artikelnummern" nur diese Artikel des Vorgangs, z. B. einzelne Artikel eines Bild-Stapels) ODER "artikelnummern" + "seit" (für ältere Einträge ohne Vorgangs-ID). Es wird noch NICHTS geändert; Danach zeigst du dem Benutzer die Vorschau und rufst im selben Zug ruecknahme mit dem Code auf: claude.ai fragt den Benutzer vor der Ausführung um Erlaubnis, das ist seine Bestätigung – frage NICHT zusätzlich im Chat. Erst klären statt ausführen, wenn die Vorschau Fehler oder offene Rückfragen enthält (RÜCKFRAGE, Entscheidung nötig) oder der Benutzer nur eine Vorschau sehen wollte. Höchstens ${art.MAX_ARTIKEL} Artikel (Felder) und ${MAX_RUECK_BILDARTIKEL} Artikel (Bilder) je Vorschau.`,
      inputSchema: {
        vorgang: z.string().optional().describe('Vorgangs-ID, z. B. "V261109-1430-3F2A"'),
        artikelnummern: z.array(z.string()).max(art.MAX_ARTIKEL).optional().describe('Mit "vorgang": nur diese Artikel des Vorgangs. Ohne "vorgang": diese Artikel …'),
        seit: z.string().optional().describe('… mit Änderungen ab diesem Zeitpunkt, "TT.MM.JJJJ HH:MM" (Berliner Zeit)'),
        bis: z.string().optional().describe('… bis zu diesem Zeitpunkt (optional; ohne Uhrzeit = Ende des Tages)'),
        nur: z.enum(['felder', 'bilder']).optional().describe('Nur Felder oder nur Bilder zurücknehmen (Standard: beides)'),
      },
    },
    async ({ vorgang, artikelnummern, seit, bis, nur }) => {
      aufraeumen();
      const v = vorgang ? vorgang.trim().toUpperCase() : null;
      if (v && (seit || bis)) return asError('Bitte entweder "vorgang" (optional mit "artikelnummern") ODER "artikelnummern" + "seit" angeben.');
      if (!v && !(artikelnummern && artikelnummern.length && seit)) return asError('Bitte "vorgang" oder "artikelnummern" + "seit" angeben.');
      if (v && !vg.VORGANG_RE.test(v)) return asError(`"${vorgang}" ist keine Vorgangs-ID (Form V261109-1430-3F2A).`);

      let auswahl;
      let alleZeilen;
      try {
        alleZeilen = vg.leseProtokoll();
        auswahl = waehleZeilen(alleZeilen, { vorgang: v, artikelnummern, seit, bis });
      } catch (e) {
        return asError(e.message);
      }
      if (!auswahl.length) return asError('Im Protokoll gibt es dazu keine Einträge.');

      const feldZeilen = nur === 'bilder' ? [] : auswahl.filter(istFeldzeile);
      const bildZeilen = nur === 'felder' ? [] : auswahl.filter(istBildzeile);
      const nichtMoeglich = [];
      for (const z of auswahl) {
        if (z.aktion === 'anlegen' && z.artikelnr && String(z.status).startsWith('angelegt')) nichtMoeglich.push(`${z.artikelnr}: Neuanlage – lässt sich nicht zurücknehmen (ggf. Kennzeichen A1_BST auf S "Sperren" oder L "Löschen" setzen)`);
        if (z.aktion === 'teile_anlegen' && String(z.status).startsWith('angelegt')) nichtMoeglich.push(`${z.artikelnr}: angehängte Teile ${(z.neuNummern || []).join(', ')} – lassen sich über den Connector nicht entfernen`);
      }
      const nachArtikel = (zeilen) => {
        const m = new Map();
        for (const z of zeilen) m.set(String(z.artikelnr), [...(m.get(String(z.artikelnr)) || []), z]);
        return m;
      };
      const feldArtikel = nachArtikel(feldZeilen);
      const bildArtikel = nachArtikel(bildZeilen);
      if (feldArtikel.size > art.MAX_ARTIKEL) return asError(`Zu viele Artikel (${feldArtikel.size}) – höchstens ${art.MAX_ARTIKEL} je Vorschau. Bitte über artikelnummern einschränken.`);
      if (bildArtikel.size > MAX_RUECK_BILDARTIKEL) return asError(`Zu viele Artikel mit Bildänderungen (${bildArtikel.size}) – höchstens ${MAX_RUECK_BILDARTIKEL} je Vorschau. Bitte über artikelnummern einschränken.`);

      // Felder
      const felder = [];
      const ausgabeFelder = [];
      const konflikte = [];
      const schonZurueck = [];
      const fehler = [];
      for (const [nr, zeilen] of feldArtikel) {
        let aktuell;
        try {
          aktuell = await winmax.xcrArtikel(nr);
        } catch (e) {
          fehler.push(`${nr}: nicht lesbar (${e.message})`);
          continue;
        }
        if (!aktuell) {
          fehler.push(`${nr}: Artikel nicht gefunden`);
          continue;
        }
        // Felder, die NACH der Auswahl erneut per Connector geändert wurden (nicht still überschreiben)
        const ausgewaehlt = new Set(zeilen);
        const letzte = zeilen.reduce((m, z) => (String(z.zeit) > m ? String(z.zeit) : m), '');
        const vorgaengeAuswahl = new Set(zeilen.map((z) => z.vorgang).filter(Boolean));
        const spaeter = new Map();
        for (const z of alleZeilen) {
          if (ausgewaehlt.has(z) || !istFeldzeile(z) || String(z.artikelnr) !== nr || String(z.zeit) <= letzte) continue;
          // Rücknahmen genau dieser Auswahl sind keine "späteren Änderungen"
          if ((z.ruecknahme_vorgaenge || []).some((x) => vorgaengeAuswahl.has(x))) continue;
          const abw = new Map((z.abweichungen || []).map((a) => [`${a.teil || ''}|${a.feld}`, a]));
          for (const d of z.diffs) {
            const k = `${d.teil || ''}|${d.feld}`;
            const a = abw.get(k);
            const ist = feldWert(aktuell, d.teil, d.feld);
            // Nur zählen, wenn die spätere Änderung angekommen ist (gespeichert ohne Abweichung, oder WinMAX hat ihren Wert)
            const angekommen = (String(z.status).startsWith('gespeichert') && !a)
              || (ist !== undefined && art.gleichGespeichert(ist, art.wieWinmaxSpeichert(String(d.neu)), d.dezimal || art.istDezimalfeld(d.feld, ist)));
            if (angekommen) spaeter.set(k, z.vorgang ? `Vorgang ${z.vorgang}` : vg.zeitText(z.zeit));
          }
        }
        const p = planeFeldRuecknahme(zeilen, aktuell, { spaeter });
        if (p.diffs.length) {
          felder.push({ artikelnr: nr, lieferant: aktuell.A1_LIEFNR, diffs: p.diffs });
          ausgabeFelder.push({
            artikelnr: nr,
            bezeichnung: [aktuell.A1_BEZEICHNUNG, aktuell.A1_MODELL].filter(Boolean).join(' '),
            zuruecksetzen: p.diffs.map((d) => `${d.teil ? `Teil ${d.teil} ` : ''}${d.bezeichnung || d.feld} (${d.feld}): "${kurz(d.alt)}" → "${kurz(d.neu)}"${d.preisrelevant ? ' [Preis]' : ''}`),
          });
        }
        konflikte.push(...p.konflikte.map((k) => `${nr} ${k.feld}: ${k.grund}${k.erwartet !== undefined ? ` (zuletzt geschrieben "${k.erwartet}", jetzt "${k.jetzt}")` : ''}`));
        if (p.schonAlt.length) schonZurueck.push(`${nr}: ${p.schonAlt.join(', ')}`);
      }

      // Bilder
      const bilder = [];
      const ausgabeBilder = [];
      for (const [nr, zeilen] of bildArtikel) {
        let dokumente;
        try {
          dokumente = await bild.ladeDokumente(nr);
        } catch (e) {
          fehler.push(`${nr}: Bilder nicht lesbar (${e.message})`);
          continue;
        }
        const pruefsummeVon = async (dok) => {
          try {
            const daten = await winmax.xcrDatei(dok.call, bild.MAX_BILD_BYTES * 4);
            return daten.length === dok.groesse ? crypto.createHash('sha256').update(daten).digest('hex') : null;
          } catch {
            return null;
          }
        };
        let haengendBild = null;
        try {
          haengendBild = vg.offeneSperren([nr]).get(nr);
        } catch (e) {
          fehler.push(`${nr}: Protokoll nicht lesbar (${e.message})`);
          continue;
        }
        if (haengendBild) {
          konflikte.push(`${nr}: Bilder vorerst nicht zurückgenommen – ${vg.sperreText(haengendBild)}`);
          continue;
        }
        const p = await planeBildRuecknahme(zeilen, dokumente, pruefsummeVon);
        if (p.schritte.length) {
          bilder.push({ artikelnr: nr, aktion: 'ruecknahme', schritte: p.schritte, vergebeneRollen: p.vergebeneRollen, stand: bild.standDerAblage(dokumente) });
          ausgabeBilder.push({ artikelnr: nr, schritte: p.schritte.map((s, i) => bild.schrittAnzeige(s, i)) });
        }
        nichtMoeglich.push(...p.nichtMoeglich.map((t) => `${nr}: ${t}`));
        konflikte.push(...p.konflikte.map((t) => `${nr}: ${t}`));
        schonZurueck.push(...p.schonZurueck.map((t) => `${nr}: ${t}`));
      }

      const quelle = v
        ? `${v}${artikelnummern && artikelnummern.length ? ` (nur Artikel ${artikelnummern.map((n) => String(n).trim()).join(', ')})` : ''}`
        : `${(artikelnummern || []).length} Artikel seit ${seit}${bis ? ` bis ${bis}` : ''}`;
      let code = null;
      if ((felder.length || bilder.length) && !fehler.length) {
        code = crypto.randomBytes(4).toString('hex').toUpperCase();
        vorschauen.set(code, { userId, ablauf: Date.now() + VORSCHAU_TTL_MS, quelle, felder, bilder, vorgaenge: [...new Set(auswahl.map((z) => z.vorgang).filter(Boolean))] });
        while (vorschauen.size > 100) vorschauen.delete(vorschauen.keys().next().value);
      }
      // Prüfsumme über den ungekürzten Inhalt (die Anzeige kürzt lange Werte)
      const inhaltPruefsumme = code
        ? crypto.createHash('sha256').update(JSON.stringify({
          felder: felder.map((a) => ({ nr: a.artikelnr, d: a.diffs.map((d) => [d.teil, d.feld, d.alt, d.neu]) })),
          bilder: bilder.map((b) => ({ nr: b.artikelnr, s: b.schritte.map((x) => [x.art, x.dok.pfad, x.dok.groesse, x.dok.geaendert, x.nach || null]) })),
        })).digest('hex').slice(0, 16)
        : undefined;
      return asText({
        status: fehler.length
          ? 'FEHLER – nicht alle Artikel lesbar, kein Code vergeben. Bitte später erneut versuchen.'
          : code
            ? 'VORSCHAU – noch nichts zurückgenommen. Weiter siehe naechster_schritt.'
            : 'Nichts zurückzunehmen.',
        bestaetigungscode: code,
        naechster_schritt: code ? vg.naechsterSchritt('ruecknahme', code) : undefined,
        gueltig_bis: code ? new Date(Date.now() + VORSCHAU_TTL_MS).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }) : null,
        quelle,
        inhalt_pruefsumme: inhaltPruefsumme,
        protokolleintraege: auswahl.filter((z) => z.aktion !== 'bild_download').length,
        felder_zuruecksetzen: ausgabeFelder.length ? ausgabeFelder : undefined,
        bilder_zuruecknehmen: ausgabeBilder.length ? ausgabeBilder : undefined,
        konflikte: konflikte.length ? konflikte : undefined,
        nicht_moeglich: nichtMoeglich.length ? nichtMoeglich : undefined,
        schon_zurueck: schonZurueck.length ? schonZurueck : undefined,
        fehler: fehler.length ? fehler : undefined,
        hinweis_winmax: code ? 'Die betroffenen Artikel dürfen in WinMAX nicht gleichzeitig zum Bearbeiten geöffnet sein.' : undefined,
      });
    }
  );

  server.registerTool(
    'ruecknahme',
    {
      title: 'Rücknahme ausführen',
      description:
        'Führt eine mit ruecknahme_vorschau erstellte und vom Benutzer ausdrücklich bestätigte Rücknahme aus: erst die Felder (wie artikel_aendern, mit Prüfung vorher und Nachlesen), dann die Bilder je Artikel. Hält beim ersten Problem an. Die Rücknahme bekommt eine eigene Vorgangs-ID. Aufrufen, sobald die Vorschau gezeigt wurde: Die Rückfrage von claude.ai vor diesem Werkzeug ist die Bestätigung des Benutzers (nicht zusätzlich im Chat fragen). Lehnt der Benutzer dort ab, nichts tun und nachfragen. Nie ohne vorher gezeigte Vorschau aufrufen. Meldet das Ergebnis "fortsetzen" (Zeitbudget erreicht), denselben Code erneut aufrufen – der Inhalt ist schon bestätigt.',
      inputSchema: { bestaetigungscode: z.string().describe('Code aus ruecknahme_vorschau') },
    },
    async ({ bestaetigungscode }, extra) => {
      aufraeumen();
      if (!winmax.hasWriteAccess()) return asError('Schreibzugang nicht eingerichtet (WINMAX_WRITE_USER/WINMAX_WRITE_PASS fehlen).');
      const code = String(bestaetigungscode).trim().toUpperCase();
      const r = vorschauen.get(code);
      if (!r) return asError('Bestätigungscode unbekannt oder abgelaufen (15 Minuten). Bitte neue Rücknahme-Vorschau erstellen.');
      if (r.userId !== userId) return asError('Dieser Bestätigungscode gehört zu einem anderen Login.');
      vorschauen.delete(code);

      const vorgang = r.vorgang || vg.neueVorgangsId();
      try {
        vg.starteVorgang({
          vorgang, login: userId, typ: 'ruecknahme', ruecknahme_von: r.quelle, fortsetzung: !!r.vorgang,
          artikel: [...new Set([...r.felder.map((a) => a.artikelnr), ...r.bilder.map((b) => b.artikelnr)])],
          anzahl: r.felder.length + r.bilder.length,
        });
      } catch (e) {
        vorschauen.set(code, r);
        return asError(`Das Änderungsprotokoll ist nicht schreibbar (${e.message}) – es wurde NICHTS zurückgenommen. Bitte den Administrator informieren.`);
      }

      const steuerung = vg.laufSteuerung({ signal: extra && extra.signal });
      // 1. Felder
      const f = await art.fuehreAenderungenAus(r.felder, { userId, vorgang, steuerung, ruecknahmeVon: r.quelle, ruecknahmeVorgaenge: r.vorgaenge });
      let anhalten = f.anhalten;
      // 2. Bilder (nur wenn die Felder ohne Problem durchliefen)
      const bildErgebnisse = [];
      let bilderOffen = r.bilder;
      if (!anhalten) {
        let i = 0;
        for (; i < r.bilder.length; i++) {
          const stopp = steuerung.anhalten();
          if (stopp) {
            anhalten = stopp;
            break;
          }
          const b = r.bilder[i];
          let haengend = null;
          try {
            haengend = vg.offeneSperren([b.artikelnr]).get(String(b.artikelnr));
          } catch (err) {
            anhalten = 'protokoll';
            break;
          }
          if (haengend) {
            bildErgebnisse.push({ artikelnr: b.artikelnr, status: 'nicht ausgeführt – hängende Änderung', grund: vg.sperreText(haengend) });
            anhalten = 'sperre';
            i++;
            break;
          }
          const e = await bild.fuehreBildAus(b, { userId, vorgang, ruecknahmeVon: r.quelle });
          if (e.fehler) bildErgebnisse.push({ artikelnr: b.artikelnr, status: 'nicht ausgeführt', grund: e.fehler });
          else bildErgebnisse.push({ artikelnr: b.artikelnr, status: e.status, ergebnisse: e.ausgabe.ergebnisse, hinweise: e.ausgabe.hinweise, protokoll_warnung: e.ausgabe.protokoll_warnung });
          if (e.fehler) anhalten = 'fehler';
          else if (e.protokollFehler) anhalten = 'protokoll';
          else if (e.gesperrt) anhalten = 'sperre';
          else if (e.fehlschlag) anhalten = 'unklar';
          if (anhalten) {
            i++;
            break;
          }
        }
        bilderOffen = r.bilder.slice(i);
      }

      const offenNummern = [...f.offen.map((a) => `${a.artikelnr} (Felder)`), ...bilderOffen.map((b) => `${b.artikelnr} (Bilder)`)];
      let ablauf = null;
      if (anhalten === 'zeit' && (f.offen.length || bilderOffen.length)) {
        ablauf = Date.now() + VORSCHAU_TTL_MS;
        vorschauen.set(code, { ...r, vorgang, felder: f.offen, bilder: bilderOffen, ablauf });
      }
      const warnung = vg.beendeVorgang({
        vorgang, login: userId, typ: 'ruecknahme', status: anhalten ? 'angehalten' : 'fertig',
        erledigt: f.ergebnisse.length + bildErgebnisse.length, offen: offenNummern, grund: anhalten ? vg.ANHALTE_TEXT[anhalten] : undefined,
      });
      return asText({
        vorgang,
        ruecknahme_von: r.quelle,
        felder: f.ergebnisse.length ? { ...art.zaehleStatus(f.ergebnisse), ergebnisse: f.ergebnisse } : undefined,
        bilder: bildErgebnisse.length ? bildErgebnisse : undefined,
        ...art.anhalteAngaben(anhalten, offenNummern, ablauf ? code : null, ablauf, 'ruecknahme'),
        protokoll_warnung: warnung || undefined,
        hinweis: 'In WinMAX steht im Protokoll "Artikel bearbeitet (XcalibuR)" bzw. "Datei … angelegt/gelöscht (XcalibuR)".',
      });
    }
  );
}

module.exports = {
  registerProtokollTools,
  _test: { planeFeldRuecknahme, planeBildRuecknahme, waehleZeilen, istFeldzeile, istBildzeile, zeileKurz, tagesUebersicht, zeitraum },
};
