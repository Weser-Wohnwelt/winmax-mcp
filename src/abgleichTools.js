// Lieferanten-Abgleich (Phase C): Herstellerdatei aus dem Chat hochladen, vom Server lesen lassen,
// gegen die WinMAX-Artikel des Lieferanten vergleichen und nur die Unterschiede als normale Änderungsvorschau zeigen.
// Werte werden nie von Claude abgetippt – sie kommen aus der hochgeladenen Originaldatei.
const { z } = require('zod');
const winmax = require('./winmaxClient');
const uploads = require('./uploads');
const { PROFILE, schluessel, sammleDatensaetze, _test: leser } = require('./profile');
const { intern: art, normalisiereZahl } = require('./artikelTools');
const { FARBE_RE } = require('./artikelRegeln');

const AUS_FELDER = ['A1_AUS1', 'A1_AUS2', 'A1_AUS3'];
const MAX_SEITE = 50;
const MAX_LIEFERANT_ARTIKEL = 5000;
const LISTE_MAX = 30;

function asText(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}
function asError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}
function leer(v) {
  return v === null || v === undefined || String(v).trim() === '';
}
function kurz(w, n = 60) {
  const s = String(w ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// Pflegeregel Aufrücken auch über Datei und WinMAX hinweg: Ändert der Abgleich eine Ausführung, darf danach keine
// Lücke bleiben (z. B. Datei ohne Maße und ohne Farbe: AUS1 = Material, AUS2 geleert, in WinMAX stehen die Maße
// in AUS3 -> Maße rücken nach AUS2). Ändert der Abgleich keine Ausführung, bleibt alles wie in WinMAX.
function luecklos(a, aend) {
  if (!AUS_FELDER.some((f) => f in aend) || !AUS_FELDER.every((f) => f in a)) return;
  const nachher = AUS_FELDER.map((f) => (f in aend ? aend[f] : a[f]));
  const gefuellt = nachher.filter((w) => !leer(w));
  AUS_FELDER.forEach((f, i) => {
    const soll = gefuellt[i] === undefined ? '' : gefuellt[i];
    if (leer(soll) ? leer(a[f]) : art.gleichGespeichert(a[f], art.wieWinmaxSpeichert(soll), false)) delete aend[f];
    else aend[f] = leer(soll) ? '' : String(soll).trim();
  });
}

// Bisherige Ausführungstexte, die der Abgleich verdrängt, sind entweder durch den Herstellertext ersetzt (gleiche
// Wörter wie die neue Farbe/das neue Material, oder eine alte Maßangabe) oder eine Ausstattung wie "2 Schubladen".
// Ausstattung bleibt erhalten: Ist eine Ausführung frei, kommt sie als Merkmal dorthin (vor die
// Maße, eine Farbe nach vorn), sonst wird sie an die Zusatzinformation (A1_BEMA) angehängt.
// Reine Maßangabe wie "140x76x70 cm" oder "Ø 40 cm": Einheiten und Ø weg, Rest nur Ziffern und Trenner (linear)
const istMasse = (t) => /\d/.test(String(t)) && /^[\d\s.,x×*/-]+$/i.test(String(t).replace(/cm|mm|ø/gi, '').trim());
function normText(w) {
  return String(w ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}
function woerter(w) {
  return normText(w).split(/[^a-zäöüß0-9]+/).filter((x) => x.length >= 4);
}
function istErsetzt(text, neueTexte) {
  if (istMasse(text)) return true; // alte Maßangabe – die Maße kommen jetzt aus der Datei
  const alt = woerter(text);
  if (!alt.length) return false;
  const neu = neueTexte.flatMap(woerter);
  const treffer = alt.filter((w) => neu.some((n) => n.startsWith(w) || w.startsWith(n))).length;
  return treffer * 2 >= alt.length;
}
function ordneAusstattung(a, aend, { bemaErlaubt = true } = {}) {
  const leerErgebnis = { inZusatz: [], blockiert: null };
  if (!AUS_FELDER.some((f) => f in aend) || !AUS_FELDER.every((f) => f in a)) return leerErgebnis;
  const nachher = AUS_FELDER.map((f) => (f in aend ? aend[f] : a[f])).filter((w) => !leer(w)).map((w) => String(w).trim());
  const bemaNachher = 'A1_BEMA' in aend ? aend.A1_BEMA : a.A1_BEMA;
  const vorhanden = normText(`${nachher.join(' | ')} | ${leer(bemaNachher) ? '' : bemaNachher}`);
  const fehlend = AUS_FELDER.map((f) => a[f]).filter((w) => !leer(w)).map((w) => String(w).trim())
    .filter((w) => !vorhanden.includes(normText(w)));
  const neueMasse = nachher.some(istMasse);
  // Liefert die Datei keine Maße, bleiben die Maße aus WinMAX (sie gehören in die letzte gefüllte Ausführung)
  const alteMasse = neueMasse ? [] : fehlend.filter(istMasse);
  const ausstattung = fehlend.filter((w) => !istMasse(w) && !istErsetzt(w, nachher));
  if (!ausstattung.length && !alteMasse.length) return leerErgebnis;
  const rest = [];
  for (const m of alteMasse) {
    if (nachher.length < AUS_FELDER.length) nachher.push(m);
    else rest.push(m);
  }
  // Freie Ausführungen zuerst (Merkmal vor die Maße, eine Farbe nach vorn)
  for (const t of ausstattung) {
    if (nachher.length >= AUS_FELDER.length || t.length > 50) { rest.push(t); continue; }
    if (FARBE_RE.test(t) && !(nachher[0] && FARBE_RE.test(nachher[0]))) nachher.unshift(t);
    else if (nachher.length && istMasse(nachher[nachher.length - 1])) nachher.splice(nachher.length - 1, 0, t);
    else nachher.push(t);
  }
  if (rest.length && !bemaErlaubt) {
    // Ohne Zusatzinformation ginge die Ausstattung verloren: Ausführungen dieses Artikels nicht anfassen
    for (const f of AUS_FELDER) delete aend[f];
    return { inZusatz: [], blockiert: `Bisherige Ausstattung (${rest.map((t) => `"${kurz(t)}"`).join(', ')}) bräuchte die Zusatzinformation – Ausführungen nicht geändert. Zum Abgleich der Ausführungen "felder" um A1_BEMA ergänzen.` };
  }
  AUS_FELDER.forEach((f, i) => {
    const soll = nachher[i] === undefined ? '' : nachher[i];
    if (leer(soll) ? leer(a[f]) : art.gleichGespeichert(a[f], art.wieWinmaxSpeichert(soll), false)) delete aend[f];
    else aend[f] = soll;
  });
  if (rest.length) {
    const basis = leer(bemaNachher) ? '' : String(bemaNachher).trim();
    const neu = [basis, ...rest].filter(Boolean).join(' · ');
    if (art.gleichGespeichert(a.A1_BEMA, art.wieWinmaxSpeichert(neu), false)) delete aend.A1_BEMA;
    else aend.A1_BEMA = neu;
  }
  return { inZusatz: rest, blockiert: null };
}

// Bisherige Ausführungstexte, die nach dem Abgleich in keiner Ausführung und nicht in der Zusatzinformation mehr
// stehen (z. B. "2 Schubladen" in Ausführung 3, die durch die Maße ersetzt wird). Nur zur Anzeige.
function verloreneTexte(a, aend) {
  if (!AUS_FELDER.some((f) => f in aend)) return [];
  const norm = (w) => String(w ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const nachher = [...AUS_FELDER, 'A1_BEMA'].map((f) => norm(f in aend ? aend[f] : a[f])).join(' | ');
  const neueTexte = AUS_FELDER.map((f) => (f in aend ? aend[f] : a[f])).filter((w) => !leer(w)).map((w) => String(w));
  const neueMasse = neueTexte.some(istMasse);
  return AUS_FELDER.map((f) => a[f])
    .filter((w) => !leer(w) && !nachher.includes(norm(w)))
    .filter((w) => !(istMasse(w) ? neueMasse : istErsetzt(w, neueTexte)))
    .map((w) => kurz(w));
}

// Reine Planung (testbar): Datei-Datensätze gegen WinMAX-Artikel des Lieferanten.
// Liefert die gewünschten Änderungen je Artikel (nur Unterschiede nach den Regeln des Profils).
function planeAbgleich({ profil, datensaetze, artikelListe, felder = null, nurArtikel = null, ohneWert = [] }) {
  const nachSchluessel = new Map();
  const mehrdeutig = [];
  for (const a of artikelListe) {
    const k = schluessel(a.A1_LIEFART);
    if (!k) continue;
    if (nachSchluessel.has(k)) mehrdeutig.push(k);
    else nachSchluessel.set(k, a);
  }
  for (const k of mehrdeutig) nachSchluessel.delete(k);
  const filter = nurArtikel && nurArtikel.length ? new Set(nurArtikel.map((x) => String(x).trim())) : null;
  const passtFilter = (k, d, a) => !filter || filter.has(String(d.nr).trim()) || filter.has(k) || (a && filter.has(String(a.A1_NR)));
  const feldFilter = felder && felder.length ? new Set(felder.map((f) => String(f).trim().toUpperCase())) : null;
  // Ausführungen gehören zusammen (Aufrücken): eine davon gewählt = alle drei abgleichen
  if (feldFilter && AUS_FELDER.some((f) => feldFilter.has(f))) for (const f of AUS_FELDER) feldFilter.add(f);

  const aenderungen = [];
  const vorschlaege = [];
  const nurInDatei = [];
  const unveraendert = [];
  const probleme = [];
  const verdraengt = new Map(); // artikelnr -> bisherige Ausführungstexte, die danach nirgends mehr stehen
  const inZusatz = new Map(); // artikelnr -> bisherige Ausstattungstexte, die in die Zusatzinformation wandern
  const zugeordnet = new Set();
  for (const [k, d] of datensaetze) {
    const a = nachSchluessel.get(k);
    if (!passtFilter(k, d, a)) continue;
    if (mehrdeutig.includes(k)) continue;
    if (!a) {
      nurInDatei.push(d);
      continue;
    }
    zugeordnet.add(String(a.A1_NR));
    const soll = profil.felder(d);
    const aend = {};
    for (const [feld, eintrag] of Object.entries(soll)) {
      const { regel, quelle } = eintrag;
      let { wert } = eintrag;
      if (feldFilter && !feldFilter.has(feld)) continue;
      if (!(feld in a)) continue; // Feld gibt es bei WinMAX-Artikeln nicht
      const ist = a[feld];
      const dez = art.istDezimalfeld(feld, ist, wert);
      // Zahlen aus der Datei (z. B. "12,5" in einer WinMAX-Tabelle) vor dem Vergleich in WinMAX-Form bringen
      if (dez && profil.rohwerte && regel !== 'leeren' && !leer(wert)) {
        try {
          wert = normalisiereZahl(wert);
        } catch (e) {
          probleme.push({ artikelnr: String(a.A1_NR), feld, fehler: e.message });
          continue;
        }
      }
      if (regel === 'nur_hinweis') {
        if (!art.gleichGespeichert(ist, wert, dez)) vorschlaege.push({ artikelnr: String(a.A1_NR), feld, ist: kurz(ist), vorschlag: kurz(wert), quelle });
        continue;
      }
      if (regel === 'nur_wenn_leer' && !leer(ist)) continue;
      if (regel === 'leeren') {
        if (!leer(ist)) aend[feld] = '';
        continue;
      }
      if (!art.gleichGespeichert(ist, art.wieWinmaxSpeichert(wert), dez)) aend[feld] = wert;
    }
    luecklos(a, aend);
    // Nur bei Profilen, die Ausführungen selbst zusammensetzen – in einer WinMAX-Tabelle sind die Werte gewollt
    const ordnung = profil.ausstattungInZusatz ? ordneAusstattung(a, aend, { bemaErlaubt: !feldFilter || feldFilter.has('A1_BEMA') }) : { inZusatz: [], blockiert: null };
    if (ordnung.inZusatz.length) inZusatz.set(String(a.A1_NR), ordnung.inZusatz);
    if (ordnung.blockiert) probleme.push({ artikelnr: String(a.A1_NR), feld: 'A1_AUS1–3', fehler: ordnung.blockiert });
    const verloren = verloreneTexte(a, aend);
    if (verloren.length) verdraengt.set(String(a.A1_NR), verloren);
    if (Object.keys(aend).length) aenderungen.push({ artikelnr: String(a.A1_NR), felder: aend });
    else unveraendert.push(String(a.A1_NR));
  }
  const unlesbar = new Set((ohneWert || []).map((k) => schluessel(k)));
  const nurInWinmax = artikelListe.filter((a) => {
    const k = schluessel(a.A1_LIEFART);
    if (unlesbar.has(k)) return false;
    return !zugeordnet.has(String(a.A1_NR)) && !mehrdeutig.includes(k) && (!filter || passtFilter(k, { nr: a.A1_LIEFART }, a)) && !datensaetze.has(k);
  });
  aenderungen.sort((x, y) => Number(x.artikelnr) - Number(y.artikelnr));
  return { aenderungen, vorschlaege, nurInDatei, nurInWinmax, unveraendert, mehrdeutig, probleme, verdraengt, inZusatz, zugeordnet: zugeordnet.size };
}

// Seite über einen Datenanker statt über eine Position: Nach dem Ausführen einer Seite verschwinden deren Artikel
// aus den Unterschieden – mit "ab" würde die nächste Seite sonst Artikel überspringen.
function waehleSeite(aenderungen, abArtikelnr, anzahl) {
  const ab = abArtikelnr ? Number(abArtikelnr) : null;
  const rest = ab === null ? aenderungen : aenderungen.filter((x) => Number(x.artikelnr) > ab);
  const seite = rest.slice(0, anzahl);
  const davor = aenderungen.length - rest.length;
  const weiter = rest.length > seite.length ? seite[seite.length - 1].artikelnr : null;
  return { seite, rest: rest.length, davor, weiter };
}

function registerAbgleichTools(server, { userId }) {
  const publicUrl = String(process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '');

  server.registerTool(
    'datei_upload_anfordern',
    {
      title: 'Herstellerdatei hochladen (Upload-Link)',
      description:
        'Erster Schritt eines Lieferanten-Abgleichs: Liefert einen einmaligen Upload-Link (10 Minuten) für eine Herstellerdatei (CSV oder XLSX), die der Benutzer in den Chat geladen hat. Den Inhalt der Datei NIE abtippen oder in Werkzeugaufrufe kopieren. Stattdessen den mitgelieferten curl-Befehl in der Code-Umgebung ausführen (Pfad der hochgeladenen Datei einsetzen, meist /mnt/user-data/uploads/<Name>). Die Antwort enthält die datei_id. Klappt curl nicht (z. B. 403 host_not_allowed), dem Benutzer den Link geben: Er kann die Datei im Browser hochladen und die datei_id in den Chat kopieren. Je Datei (Masterdatei, Preisliste) einen eigenen Link anfordern.',
      inputSchema: {
        dateiname: z.string().max(200).describe('Name der Datei, z. B. "1_de_Masterdatei.csv" (nur zur Anzeige)'),
        sha256: z.string().optional().describe('SHA-256 der Datei als Hex (in der Code-Umgebung mit sha256sum berechnet) – wird beim Upload geprüft'),
      },
    },
    async ({ dateiname, sha256 }) => {
      let t;
      try {
        t = uploads.neuesTicket(userId, { dateiname, sha256 });
      } catch (e) {
        return asError(e.message);
      }
      const url = `${publicUrl}/upload/${t.token}`;
      const name = String(dateiname || 'datei').replace(/[^\w.\- ()äöüÄÖÜß]/g, '_');
      return asText({
        upload_url: url,
        gueltig_bis: new Date(t.ablauf).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin' }),
        curl: `f="/mnt/user-data/uploads/${name}"; curl -sS -X PUT -H "Content-Type: application/octet-stream" -H "X-Sha256: $(sha256sum "$f" | cut -d' ' -f1)" --data-binary @"$f" "${url}"`,
        browser: `Falls curl nicht geht: Benutzer öffnet ${url} im Browser und lädt die Datei dort hoch.`,
        hinweis: 'Den Link nur einmal verwenden. Nach dem Upload mit der datei_id weiter: datei_info (Inhalt prüfen) und abgleich_vorschau.',
      });
    }
  );

  server.registerTool(
    'datei_info',
    {
      title: 'Hochgeladene Datei ansehen',
      description: 'Zeigt zu einer hochgeladenen Herstellerdatei (datei_id) die Tabellenblätter, Zeilen- und Spaltenzahl und die ersten Zeilen. Ohne datei_id: Liste der eigenen hochgeladenen Dateien (4 Stunden gültig). Ändert nichts.',
      inputSchema: {
        datei_id: z.string().max(40).optional(),
        blatt: z.string().max(100).optional().describe('Name des Tabellenblatts (Standard: erstes)'),
        ab: z.number().int().min(0).optional().describe('Ab dieser Zeile (0 = erste)'),
        anzahl: z.number().int().min(1).max(30).optional().describe('Anzahl Zeilen (Standard 12, max. 30)'),
      },
    },
    async ({ datei_id, blatt, ab = 0, anzahl = 12 }) => {
      if (!datei_id) {
        return asText({ dateien: uploads.listeDateien(userId).map((d) => ({ datei_id: d.id, dateiname: d.dateiname, typ: d.typ, groesse: d.groesse, hochgeladen: d.zeit })) });
      }
      let d;
      try {
        d = uploads.holeDatei(datei_id.trim(), userId);
      } catch (e) {
        return asError(e.message);
      }
      const b = blatt ? d.blaetter.find((x) => x.name === blatt) : d.blaetter[0];
      if (!b) return asError(`Blatt "${blatt}" nicht gefunden. Vorhanden: ${d.blaetter.map((x) => x.name).join(', ')}`);
      const erkannt = [];
      const t = { blaetter: [b] };
      const master = leser.leseMasterdatei(t);
      if (master) erkannt.push(`Masterdatei (Profil sit-familie, stammdaten): ${master.zeilen.length} Artikel`);
      const pl = leser.lesePreisliste(t);
      if (pl && !master) erkannt.push(`EK-Preisliste (Profil sit-familie, preisliste): ${pl.zeilen.length} Artikel`);
      const ww = leser.leseWinmaxTabelle(t);
      if (ww) erkannt.push(`WinMAX-Tabelle (Profil winmax-tabelle, stammdaten): ${ww.zeilen.length} Artikel, Felder ${ww.kopf.filter((k) => /^A1_/.test(k)).join(', ')}`);
      return asText({
        datei_id: d.id, dateiname: d.dateiname, typ: d.typ, sha256: d.sha256,
        hinweise: d.hinweise,
        blaetter: d.blaetter.map((x) => ({ name: x.name, zeilen: x.zeilen.length })),
        blatt: b.name,
        erkannt: erkannt.length ? erkannt : ['Kein Profil erkennt die Datei – bei einem anderen Format per Code in eine WinMAX-Tabelle umwandeln (Kopfzeile A1_LIEFART und weitere A1_-Felder) und diese hochladen.'],
        zeilen: b.zeilen.slice(ab, ab + anzahl).map((z, i) => `${ab + i + 1}: ${z.map((c) => kurz(c, 40)).join(' | ')}`),
      });
    }
  );

  server.registerTool(
    'abgleich_vorschau',
    {
      title: 'Lieferanten-Abgleich (Vorschau)',
      description:
        `Vergleicht hochgeladene Herstellerdateien (datei_id aus datei_upload_anfordern) mit den WinMAX-Artikeln eines Lieferanten und liefert für die Artikel mit Unterschieden eine normale Änderungsvorschau mit Bestätigungscode (ausführen mit artikel_aendern). Zuordnung über die Lief.-Art.-Nr. (führende Nullen egal). Welche Spalte in welches Feld geht und ob überschrieben oder nur leere Felder gefüllt werden, legt das Profil fest. Höchstens ${MAX_SEITE} Artikel je Vorschau, sortiert nach Artikelnummer – die nächste Seite über "ab_artikelnr" (siehe "weiter"). Ein fehlerhaftes Feld wird einzeln weggelassen ("felder_zurueckgehalten"), nur wenn das nicht reicht der ganze Artikel ("nicht_uebernommen"). Zusätzlich: Artikel nur in der Datei (neu beim Hersteller), nur in WinMAX (evtl. ausgelaufen) und Vorschläge, die nicht automatisch geschrieben werden (z. B. Bezeichnung). ANZEIGE: Dem Benutzer immer vollständig zeigen: "auffaellig", "hinweise", "nicht_uebernommen", "felder_zurueckgehalten", "datei_hinweise", "datei_werte_ungueltig", "ausfuehrungstexte_ersetzt", "ausstattung_in_zusatzinfo" und alle Zeilen mit [Preis] (bei vielen gern als Tabelle); die übrigen Änderungen vollständig oder zusammengefasst mit Angebot, sie ganz zu zeigen. Danach im selben Zug artikel_aendern mit dem Code aufrufen (die Rückfrage von claude.ai ist die Bestätigung) – außer "auffaellig" enthält Punkte, die der Benutzer erst entscheiden muss. Werte nie selbst abtippen – sie kommen aus der Datei.`,
      inputSchema: {
        lieferant: z.string().regex(/^\d{1,7}$/).describe('WinMAX-Lieferantennummer, z. B. "5010"'),
        profil: z.enum(Object.keys(PROFILE)).describe(Object.entries(PROFILE).map(([k, p]) => `${k}: ${p.name}`).join(' | ')),
        stammdaten: z.string().max(40).optional().describe('datei_id der Stammdaten (Masterdatei bzw. WinMAX-Tabelle)'),
        preisliste: z.string().max(40).optional().describe('datei_id der EK-Preisliste (nur sit-familie)'),
        felder: z.array(z.string().regex(/^A1_[A-Za-z0-9_]+$/)).max(40).optional().describe('Nur diese WinMAX-Felder abgleichen, z. B. ["A1_BEKP"] nur für Preise (Ausführungen A1_AUS1–3 immer zusammen)'),
        artikel: z.array(z.string().max(30)).max(200).optional().describe('Nur diese Artikel (Lief.-Art.-Nr. oder WinMAX-Nummer)'),
        ab_artikelnr: z.string().regex(/^\d{1,15}$/).optional().describe('Nächste Seite: nur Artikel mit höherer WinMAX-Nummer (Wert aus "weiter")'),
        anzahl: z.number().int().min(1).max(MAX_SEITE).optional(),
      },
    },
    async ({ lieferant, profil, stammdaten, preisliste, felder, artikel, ab_artikelnr, anzahl = MAX_SEITE }) => {
      const p = PROFILE[profil];
      if (!stammdaten && !preisliste) return asError('Bitte mindestens eine datei_id angeben (stammdaten und/oder preisliste).');
      if (profil === 'winmax-tabelle' && preisliste) return asError('Beim Profil winmax-tabelle gehört alles in eine Datei (stammdaten).');
      let stamm = null;
      let preis = null;
      try {
        if (stammdaten) stamm = uploads.holeDatei(stammdaten.trim(), userId);
        if (preisliste) preis = uploads.holeDatei(preisliste.trim(), userId);
      } catch (e) {
        return asError(e.message);
      }
      const { datensaetze, doppelt, probleme, hinweise: dateiHinweise = [], ohneWert = [] } = sammleDatensaetze(profil, { stammdaten: stamm, preisliste: preis });
      if (probleme.length) return asError(`Datei passt nicht zum Profil ${profil}: ${probleme.join(' ')}`);
      // Hinweise beim Lesen (Kodierung, gekappte Zellen, übersprungene Preiszeilen) gehören in die Vorschau
      const dateiHinweiseAlle = [
        ...((stamm && stamm.hinweise) || []).map((h) => `Stammdaten: ${h}`),
        ...((preis && preis.hinweise) || []).map((h) => `Preisliste: ${h}`),
        ...dateiHinweise,
      ];

      // Alle Artikel des Lieferanten in einer Abfrage (das LIMIT-Paging von WinMAX ist fehlerhaft)
      let liste;
      const pfad = `/ARTIKEL/*/${encodeURIComponent(lieferant)}?DETAIL`;
      try {
        const roh = await winmax.xcrLesen(pfad);
        liste = roh && typeof roh === 'object' ? Object.values(roh) : [];
      } catch (e) {
        return asError(`WinMAX-Artikel des Lieferanten ${lieferant} nicht lesbar: ${e.message}`);
      }
      if (liste.length > MAX_LIEFERANT_ARTIKEL) {
        return asError(`Lieferant ${lieferant} hat ${liste.length} Artikel – mehr als ${MAX_LIEFERANT_ARTIKEL}. Der Abgleich ist für so große Lieferanten noch nicht eingerichtet: Bitte dem Benutzer sagen, er möge den Administrator des Connectors informieren. Nicht wiederholen.`);
      }
      liste = liste.filter((a) => a && String(a.A1_LIEFNR).trim() === lieferant);
      // Bei Einschränkung auf eine Warengruppe fehlen die übrigen WinMAX-Artikel – "nur in Datei" wäre dann falsch
      const plan = planeAbgleich({ profil: p, datensaetze, artikelListe: liste, felder, nurArtikel: artikel, ohneWert });

      const { seite, rest, davor, weiter } = waehleSeite(plan.aenderungen, ab_artikelnr, anzahl);
      const nachNr = new Map(liste.map((a) => [String(a.A1_NR), a]));
      const artikelQuelle = new Map(seite.map((x) => [x.artikelnr, nachNr.get(x.artikelnr)]));
      const angaben = [
        `lieferant="${lieferant}"`, `profil="${profil}"`,
        stammdaten ? `stammdaten="${stammdaten.trim()}"` : '', preisliste ? `preisliste="${preisliste.trim()}"` : '',
        felder && felder.length ? `felder=${JSON.stringify(felder)}` : '',
        // Artikelauswahl und Seitengröße gehören dazu – sonst erweitert die nächste Seite den Umfang
        artikel && artikel.length ? `artikel=${JSON.stringify(artikel)}` : '', anzahl !== MAX_SEITE ? `anzahl=${anzahl}` : '',
      ].filter(Boolean).join(', ');
      const aufruf = `abgleich_vorschau mit ${angaben}`;
      const weiterText = weiter ? `Nächste Seite: ${aufruf}, ab_artikelnr="${weiter}"` : null;
      let vorschau = null;
      if (seite.length) {
        vorschau = await art.baueAenderungsVorschau(seite, { userId, artikelQuelle, toleriereFehler: true, quelle: { aufruf, weiter: weiterText, abSeite: ab_artikelnr || null } });
        if (vorschau.fehler && !vorschau.status) return asError(vorschau.fehler);
        if (!vorschau.bestaetigungscode && vorschau.nicht_uebernommen && vorschau.nicht_uebernommen.length) {
          vorschau.status = 'Kein Artikel dieser Seite ist übernehmbar – siehe nicht_uebernommen (kein Code vergeben).';
          vorschau.naechster_schritt = `Dem Benutzer "nicht_uebernommen" zeigen. Die Werte NICHT über artikel_aendern_vorschau nachtragen oder abtippen – Ursache mit dem Benutzer klären (Datei korrigieren und neu hochladen oder in WinMAX bereinigen) und danach ${aufruf} erneut aufrufen.${weiterText ? ' Die übrigen Seiten: siehe abgleich.weiter.' : ''}`;
        }
        if (vorschau.bestaetigungscode) {
          vorschau.naechster_schritt = `Erst dem Benutzer zeigen: "auffaellig", "hinweise", "nicht_uebernommen", "felder_zurueckgehalten", "datei_hinweise", "datei_werte_ungueltig", "ausfuehrungstexte_ersetzt", "ausstattung_in_zusatzinfo" und alle [Preis]-Zeilen vollständig. Enthält "auffaellig" Punkte, die der Benutzer entscheiden muss, zuerst klären. Sonst im selben Zug artikel_aendern mit dem Code ${vorschau.bestaetigungscode} aufrufen – die Rückfrage von claude.ai ist die Bestätigung, NICHT zusätzlich im Chat fragen.${weiterText ? ' Danach die nächste Seite (siehe abgleich.weiter).' : ''}`;
        }
      }
      let seiteText;
      if (seite.length) {
        seiteText = `Artikel ${seite[0].artikelnr} bis ${seite[seite.length - 1].artikelnr}: ${seite.length} von ${plan.aenderungen.length} mit Unterschieden${davor ? ` (${davor} davon liegen vor ab_artikelnr)` : ''}`;
      } else if (plan.aenderungen.length) {
        seiteText = `Ab Artikel ${ab_artikelnr} keine weiteren Unterschiede. Vor dieser Stelle gibt es aber noch ${plan.aenderungen.length} Artikel mit Unterschieden (z. B. nicht übernommene oder zwischendurch geänderte) – zur Kontrolle ohne ab_artikelnr aufrufen.`;
      } else {
        seiteText = 'Keine Unterschiede – alles wie in der Datei.';
      }
      const titel = (d) => (d.stamm ? d.stamm.wert('Artikel') : d.preis ? d.preis.texte.join(' ') : d.wmtab ? (d.wmtab.felder.A1_BEZEICHNUNG || '') : '');
      return asText({
        abgleich: {
          lieferant, profil, profil_freigegeben: p.freigegeben,
          dateien: { stammdaten: stamm ? `${stamm.dateiname} (${stamm.sha256.slice(0, 12)})` : undefined, preisliste: preis ? `${preis.dateiname} (${preis.sha256.slice(0, 12)})` : undefined },
          datei_artikel: datensaetze.size,
          winmax_artikel: liste.length,
          zugeordnet: plan.zugeordnet,
          mit_unterschieden: plan.aenderungen.length,
          unveraendert: plan.unveraendert.length,
          seite: seiteText,
          noch_danach: weiter ? rest - seite.length : undefined,
          weiter: weiterText || undefined,
        },
        profil_hinweis: p.freigegeben ? undefined : 'Die Feldzuordnung dieses Profils ist noch nicht freigegeben – Vorschau besonders genau ansehen.',
        ...(vorschau || { status: seite.length ? 'Keine Änderungen nötig.' : 'Nichts zu ändern auf dieser Seite.' }),
        datei_werte_ungueltig: plan.probleme.length
          ? { hinweis: 'Diese Werte aus der Datei sind keine gültigen Zahlen und wurden ausgelassen – Datei prüfen.', liste: plan.probleme.slice(0, LISTE_MAX).map((x) => `${x.artikelnr} ${x.feld}: ${x.fehler}`), anzahl: plan.probleme.length }
          : undefined,
        ausfuehrungstexte_ersetzt: seite.some((x) => plan.verdraengt.has(x.artikelnr))
          ? {
            hinweis: `Bisherige Ausführungstexte, die nach dem Abgleich nirgends mehr stehen (insgesamt ${plan.verdraengt.size} Artikel). Dem Benutzer zeigen.`,
            diese_seite: seite.filter((x) => plan.verdraengt.has(x.artikelnr)).map((x) => `${x.artikelnr}: ${plan.verdraengt.get(x.artikelnr).map((w) => `"${w}"`).join(', ')}`),
          }
          : undefined,
        ausstattung_in_zusatzinfo: seite.some((x) => plan.inZusatz.has(x.artikelnr))
          ? {
            hinweis: `Bei ${plan.inZusatz.size} Artikeln wird eine bisherige Ausstattung (z. B. "2 Schubladen") an die Zusatzinformation angehängt, weil die Ausführungen mit Farbe, Material und Maßen belegt sind.`,
            diese_seite: seite.filter((x) => plan.inZusatz.has(x.artikelnr)).map((x) => `${x.artikelnr}: ${plan.inZusatz.get(x.artikelnr).map((w) => `"${w}"`).join(', ')}`),
          }
          : undefined,
        nur_in_datei: plan.nurInDatei.length
          ? { anzahl: plan.nurInDatei.length, hinweis: 'Beim Hersteller vorhanden, in WinMAX nicht. Neuanlage nur nach Rücksprache mit dem Benutzer – Werte NICHT abtippen; eine dateibasierte Neuanlage folgt.', artikel: plan.nurInDatei.slice(0, LISTE_MAX).map((d) => `${d.nr} ${kurz(titel(d), 50)}${d.preis ? ` – EK ${String(d.preis.ek).replace('.', ',')}` : ''}`) }
          : undefined,
        nur_in_winmax: plan.nurInWinmax.length
          ? { anzahl: plan.nurInWinmax.length, hinweis: 'In WinMAX, aber nicht in der Datei (evtl. ausgelaufen) – nichts automatisch ändern, Kennzeichen nur nach Rücksprache.', artikel: plan.nurInWinmax.slice(0, LISTE_MAX).map((a) => `${a.A1_NR} ${a.A1_LIEFART || '(ohne Lief.-Art.-Nr.)'} ${kurz(a.A1_BEZEICHNUNG, 40)}`) }
          : undefined,
        mehrdeutig: plan.mehrdeutig.length ? { hinweis: 'Diese Lief.-Art.-Nr. gibt es in WinMAX mehrfach – nicht abgeglichen.', liefart: plan.mehrdeutig.slice(0, LISTE_MAX) } : undefined,
        doppelt_in_datei: doppelt.length ? doppelt.slice(0, LISTE_MAX) : undefined,
        datei_hinweise: dateiHinweiseAlle.length ? dateiHinweiseAlle.slice(0, LISTE_MAX) : undefined,
        vorschlaege: plan.vorschlaege.length
          ? { anzahl: plan.vorschlaege.length, hinweis: 'Werden nicht geschrieben. Bei Bedarf mit dem Benutzer klären und einzeln über artikel_aendern_vorschau ändern.', liste: plan.vorschlaege.slice(0, LISTE_MAX).map((v) => `${v.artikelnr} ${v.feld}: "${v.ist}" → "${v.vorschlag}" (${v.quelle})`) }
          : undefined,
      });
    }
  );
}

module.exports = { registerAbgleichTools, _test: { planeAbgleich, waehleSeite, istErsetzt, istMasse, ordneAusstattung } };
