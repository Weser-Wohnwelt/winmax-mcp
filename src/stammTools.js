// Nachschlage-Werkzeuge für den Connector "WinMax Artikelpflege": Feldkatalog, Wertelisten, Kalkulationsvorschlag.
// Alles nur lesend.
const { z } = require('zod');
const winmax = require('./winmaxClient');
const fk = require('./feldkatalog');
const { normalisiereZahl } = require('./artikelTools');

function asText(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}
function asError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const LISTEN_NAMEN = {
  preistexte: 'PREISTEXTE',
  steuer: 'STEUER',
  preisschild_layouts: 'PREISSCHILDER',
  filialen: 'FILIALEN',
  artikelkennzeichen: 'ARTIKELKENNZEICHEN',
  teilemerker: 'TEILEMERKER',
  montagearten: 'MONTAGEART',
  warengruppen: 'WARENGRUPPEN',
  lieferanten: 'LIEFERANTEN',
};

// Zahlen aus WinMAX ("200.00000", leer = 0)
function zahl(v) {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s === '' || Number.isNaN(Number(s)) ? 0 : Number(s);
}

// Eingaben des Benutzers streng lesen (wie beim Ändern): "1.169" mehrdeutig, Ungültiges nie still als 0
function eingabeZahl(v, was, grenze) {
  const roh = typeof v === 'number' ? v : String(v).trim().replace(/\s*%$/, '');
  let n;
  try {
    n = Number(normalisiereZahl(roh));
  } catch (e) {
    throw new Error(`${was}: ${e.message}`);
  }
  if (grenze !== undefined && (n < 0 || n >= grenze)) throw new Error(`${was}: ${n} liegt nicht zwischen 0 und unter ${grenze}`);
  return n;
}
function de(n, stellen = 2) {
  return Number(n).toLocaleString('de-DE', { minimumFractionDigits: stellen, maximumFractionDigits: stellen });
}

// Kalkulation wie WinMAX (Formeln aus ?INFO): NEKP = BEKP·Π(1−RABi/100), NNEKP = NEKP·(1−SKTO/100), VKPi = NNEKP·KAAi/100
// Kaufmännisch auf 2 Stellen (über die Dezimaldarstellung, damit 82,935 nicht wegen Gleitkomma zu 82,93 wird)
function r2(n) {
  return Number(`${Math.round(Number(`${Number(n).toFixed(6)}e2`))}e-2`);
}

function rechne(bekp, rabatte, skonto, kaa) {
  let nekp = bekp;
  for (const r of rabatte) nekp *= 1 - r / 100;
  const nnekp = nekp * (1 - skonto / 100);
  const vkp = {};
  for (const [i, k] of Object.entries(kaa)) vkp[`VKP${i}`] = r2((nnekp * k) / 100);
  return { nekp: r2(nekp), nnekp: r2(nnekp), vkp };
}

function registerStammTools(server) {
  server.registerTool(
    'feldkatalog',
    {
      title: 'Feldkatalog aus WinMAX',
      description:
        'Liefert die Artikelfelder so, wie WinMAX sie beschreibt (XcalibuR-Feldkatalog): Anzeigename in der Maske, Typ, maximale Zeichenzahl, änderbar, Pflichtfeld, Werteliste, Kalkulationsformel und Lieferanten-Vorgabe. Suche über Feldname oder Anzeigename (z. B. "Preistext", "Lieferzeit", "A1_TPR"). Nützlich, um zu einem Begriff des Benutzers das richtige Feld zu finden. Ändert nichts.',
      inputSchema: {
        suche: z.string().optional().describe('Teil des Feldnamens oder Anzeigenamens, z. B. "preis", "Ausführung"'),
        tabelle: z.enum(['artikel', 'teile', 'alle']).optional().describe('artikel = A1_, teile = A2_ (Standard: alle)'),
      },
    },
    async ({ suche, tabelle = 'alle' }) => {
      const kat = await fk.katalog();
      if (!kat) return asError('Feldkatalog von WinMAX nicht erreichbar.');
      const s = String(suche || '').trim().toLowerCase();
      const praefix = tabelle === 'artikel' ? 'A1_' : tabelle === 'teile' ? 'A2_' : '';
      const treffer = [...kat.felder.values()]
        .filter((f) => /^A[12]_/.test(f.name) && f.name.startsWith(praefix))
        .filter((f) => !s || f.name.toLowerCase().includes(s) || f.anzeige.toLowerCase().includes(s));
      const MAX = 80;
      return asText({
        treffer: treffer.length,
        hinweis: treffer.length > MAX ? `Nur die ersten ${MAX} – Suche genauer fassen.` : undefined,
        felder: treffer.slice(0, MAX).map((f) => {
          const liste = f.liste && kat.listen[f.liste];
          return {
            feld: f.name,
            bezeichnung: f.anzeige,
            typ: fk.typVon(kat, f.name) || f.typ,
            max_zeichen: fk.maxZeichen(kat, f.name) || undefined,
            aenderbar: f.aenderbar,
            pflicht: f.pflicht || undefined,
            werte: liste ? (liste.size <= 20 ? [...liste.entries()].map(([k, v]) => (k === v ? k : `${k} = ${v}`)) : `${liste.size} Werte – Werkzeug wertelisten`) : undefined,
            beschreibung: f.beschreibung || undefined,
            formel: f.formel || undefined,
            lieferanten_vorgabe: f.lieferantFeld || undefined,
            standard: f.standard || undefined,
          };
        }),
      });
    }
  );

  server.registerTool(
    'wertelisten',
    {
      title: 'Gültige Werte (Preistexte, Kennzeichen, Layouts …)',
      description:
        'Liefert die in WinMAX hinterlegten gültigen Werte: preistexte (A1_TPR1–4), steuer (A1_MWST), preisschild_layouts (A1_LAYOUT/A2_LAYOUT), filialen, artikelkennzeichen (A1_BST: Bestellen, Lager, Auslauf, Löschen, Sperren …), teilemerker (A2_KZ), montagearten (A1_MONTAGEART), warengruppen (A1_WGRNR), lieferanten (A1_LIEFNR). Ändert nichts.',
      inputSchema: {
        liste: z.enum(Object.keys(LISTEN_NAMEN)),
      },
    },
    async ({ liste }) => {
      const kat = await fk.katalog();
      const werte = kat && kat.listen[LISTEN_NAMEN[liste]];
      if (!werte) return asError(`Liste ${liste} von WinMAX nicht erreichbar.`);
      return asText({ liste, anzahl: werte.size, werte: [...werte.entries()].map(([code, text]) => ({ code, text })) });
    }
  );

  server.registerTool(
    'kalkulation_vorschlag',
    {
      title: 'Verkaufspreise aus dem Einkauf vorschlagen',
      description:
        'Rechnet aus einem Brutto-EK mit den Rabatten, dem Skonto und den Kalkulationsfaktoren (KAA) des Lieferanten bzw. eines bestehenden Artikels Netto-EKP, Netto-Netto-EKP und VKP 1–4 vor – nach den WinMAX-Formeln (Rabatte nacheinander, VKP = NNetto-EKP × KAA / 100). Nur ein Vorschlag ohne Rundung auf Verkaufspreise; die Entscheidung trifft der Benutzer. Ändert nichts.',
      inputSchema: {
        bekp: z.union([z.number(), z.string()]).describe('Brutto-EK, z. B. 499 oder "499,00"'),
        lieferant: z.string().optional().describe('Lieferantennummer – nimmt dessen Rabatte, Skonto und KAA'),
        artikelnr: z.string().optional().describe('Alternativ: bestehender Artikel – nimmt dessen Rabatte, Skonto und wirksame KAA'),
        rabatte: z.array(z.union([z.number(), z.string()])).max(9).optional().describe('Abweichende Rabatte in %, in der Reihenfolge Rab-1, Rab-2 …'),
        skonto: z.union([z.number(), z.string()]).optional().describe('Abweichendes Skonto in %'),
      },
    },
    async ({ bekp, lieferant, artikelnr, rabatte, skonto }) => {
      // Eingaben streng wie beim Ändern lesen ("1.169" ist mehrdeutig, "10 %" erlaubt), Rabatte/Skonto 0 bis unter 100
      let ek;
      let rabEingabe;
      let sktoEingabe;
      try {
        ek = eingabeZahl(bekp, 'bekp');
        rabEingabe = rabatte ? rabatte.map((r, i) => eingabeZahl(r, `rabatte[${i + 1}]`, 100)) : null;
        sktoEingabe = skonto !== undefined ? eingabeZahl(skonto, 'skonto', 100) : null;
      } catch (e) {
        return asError(e.message);
      }
      if (!(ek > 0)) return asError('Bitte einen Brutto-EK größer 0 angeben.');
      if (!lieferant && !artikelnr) return asError('Bitte lieferant oder artikelnr angeben.');
      let rab = [];
      let skto = 0;
      const kaa = {};
      const quelle = {};
      const hinweise = [];
      let artikel = null;
      let lief = lieferant ? String(lieferant).trim() : null;
      if (artikelnr) {
        artikel = await winmax.xcrArtikel(String(artikelnr).trim());
        if (!artikel) return asError(`Artikel ${artikelnr} nicht gefunden.`);
        lief = lief || String(artikel.A1_LIEFNR || '').trim();
        for (let i = 1; i <= 9; i++) rab.push(zahl(artikel[`A1_RAB${i}`]));
        skto = zahl(artikel.A1_SKTO);
        quelle.rabatte_skonto = `Artikel ${artikel.A1_NR}`;
        for (let i = 1; i <= 4; i++) if (zahl(artikel[`A1_KAA${i}`]) > 0) { kaa[i] = zahl(artikel[`A1_KAA${i}`]); quelle[`KAA${i}`] = `Artikel ${artikel.A1_NR}`; }
        const kond = await winmax.konditionenArtikel(artikel.A1_NR).catch(() => null);
        if (kond && !kaa[1] && zahl(kond.ART_KAA) > 0) { kaa[1] = zahl(kond.ART_KAA); quelle.KAA1 = 'WinMAX-Konditionen (wirksame Kalkulation)'; }
      }
      let ld = null;
      if (lief) {
        try {
          ld = await fk.lieferantDetail(lief);
        } catch (e) {
          if (!artikel) return asError(`Lieferant ${lief} nicht abrufbar: ${e.message}`);
          hinweise.push(`Kalkulationsfaktoren des Lieferanten ${lief} nicht abrufbar – nur Werte des Artikels verwendet.`);
        }
        if (!ld && !artikel && !hinweise.length) return asError(`Lieferant ${lief} nicht gefunden.`);
      }
      if (!artikel && ld) {
        for (let i = 1; i <= 9; i++) rab.push(zahl(ld[`L1_RAB${i}`]));
        skto = zahl(ld.L1_SKTO);
        quelle.rabatte_skonto = `Lieferant ${lief}`;
      }
      for (const [i, k] of Object.entries(fk.lieferantenKaa(ld))) {
        if (!kaa[i]) { kaa[i] = k; quelle[`KAA${i}`] = `Lieferant ${lief}`; }
      }
      if (rabEingabe) { rab = rabEingabe; quelle.rabatte_skonto = 'Eingabe'; }
      if (sktoEingabe !== null) { skto = sktoEingabe; quelle.rabatte_skonto = 'Eingabe'; }
      const r = rechne(ek, rab, skto, kaa);
      return asText({
        brutto_ek: de(ek),
        rabatte: rab.filter((x) => x).map((x) => `${de(x)} %`),
        skonto: skto ? `${de(skto)} %` : '0',
        netto_ekp: de(r.nekp),
        netto_netto_ekp: de(r.nnekp),
        kaa: Object.fromEntries(Object.entries(kaa).map(([i, k]) => [`KAA${i}`, de(k)])),
        vkp_vorschlag: Object.fromEntries(Object.entries(r.vkp).map(([k, v]) => [k, de(v)])),
        quellen: quelle,
        hinweise: hinweise.length ? hinweise : undefined,
        hinweis: Object.keys(kaa).length
          ? 'Vorschlag ohne Rundung auf Verkaufspreise. Beim Anlegen/Ändern rechnet der Connector Netto-EKP, NNetto-EKP und KAA selbst – nur BEKP, Rabatte, Skonto und die gewünschten VKP übergeben.'
          : 'Für diesen Lieferanten/Artikel ist keine Kalkulation (KAA) hinterlegt – VKP bitte vorgeben.',
      });
    }
  );
}

module.exports = { registerStammTools, _test: { rechne, eingabeZahl } };
