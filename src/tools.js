const { z } = require('zod');
const winmax = require('./winmaxClient');

// claude.ai kann sehr große Werkzeugantworten nicht sinnvoll verarbeiten (z. B. get_article_stock mit id "ALL" oder
// list_articles ohne Datum). Über MAX_ANTWORT_ZEICHEN Zeichen gibt es statt der Daten einen Hinweis zum Eingrenzen.
const MAX_ANTWORT_ZEICHEN = 1000000;

function asText(data, tipp = 'bitte die Abfrage eingrenzen.') {
  const text = JSON.stringify(data, null, 2);
  if (text && text.length > MAX_ANTWORT_ZEICHEN) {
    const mb = (Buffer.byteLength(text, 'utf8') / 1048576).toLocaleString('de-DE', { maximumFractionDigits: 1 });
    return { isError: true, content: [{ type: 'text', text: `Antwort zu groß (${mb} MB) – ${tipp}` }] };
  }
  return { content: [{ type: 'text', text }] };
}

// zusammen = true: im gemeinsamen Connector "WinMax". Werkzeuge, die es dort in besserer Form gibt
// (lieferanten_liste, warengruppen_liste), entfallen; get_article nur noch für EAN-/Verbandsnummer-Suche.
function registerTools(server, { zusammen = false } = {}) {
  server.registerTool(
    'get_order_info',
    {
      title: 'Auftrags-/Kaufvertragsdaten abrufen',
      description:
        'Liefert alle Aufträge (Kaufverträge) für ein bestimmtes Kaufvertragsdatum: Kunde, Verkäufer, Gesamtpreis, Zahlungsstatus, Liefertermin. Positionen sind nur bei noch nicht vollständig gelieferten Aufträgen gefüllt.',
      inputSchema: {
        datum: z.string().describe('Kaufvertragsdatum im Format TT.MM.JJJJ, z.B. 07.05.2026'),
        filiale: z.string().optional().describe('Filialnummer, oder weglassen für alle Filialen'),
        verkaeufer: z.string().optional().describe('Verkäufernummer, oder weglassen für alle Verkäufer'),
      },
    },
    async ({ datum, filiale, verkaeufer }) => asText(
      await winmax.getOrderInfo(datum, filiale, verkaeufer),
      'bitte nach Filiale oder Verkäufer eingrenzen.'
    )
  );

  server.registerTool(
    'get_order_status',
    {
      title: 'Auftragsstatus abrufen',
      description:
        'Liefert den Status eines WinMAX-Auftrags bzw. einer Lagerbestellung (z. B. "in Bestellung") und je Position NUR den Positionsstatus (z. B. BESTELLT, AB, WE). ' +
        'Nummer: die WinMAX-Nummer ohne Zusatz wie "LB" oder "KV" – Kundenauftrag 8-stellig (z. B. 22600001), Lagerbestellung 7-stellig MIT führender 0 (z. B. 0120001 – ohne die 0 wird sie nicht gefunden). ' +
        'Auf Hersteller-ABs steht unsere Auftragsnummer je nach Hersteller unter "Ihre Bestellung", "Ihre Zeichen", "Kommission" oder "Ext. Belegnr."; AB-Nummer, "Ihre Referenz" und Kundennummer sind meist Nummern des Herstellers. ' +
        'NICHT enthalten: Artikel, Lief.-Art.-Nr., Menge und Preise der Positionen. Für den Abgleich einer AB Position für Position die Bestellung aus WinMAX als PDF/Screenshot vom Benutzer erbitten. Nichts schätzen oder als geprüft melden.',
      inputSchema: {
        id: z.string().describe('WinMAX-Auftrags- bzw. Bestellnummer (WAWINR) ohne "LB"/"KV", oder die Webshop-Bestellnummer mit istExternNr=true'),
        istExternNr: z.boolean().optional().describe('Nur für die Webshop-Bestellnummer (Shopnummer) true – nicht für Nummern aus Hersteller-ABs'),
      },
    },
    async ({ id, istExternNr }) => asText(await winmax.getOrderStatus(id, !!istExternNr))
  );

  server.registerTool(
    'get_article',
    {
      title: 'Artikeldetails abrufen',
      description: zusammen
        ? 'Sucht einen Artikel über EAN oder Verbandsnummer und liefert die Kurzdaten der Webshop-Schnittstelle. Für alle Felder eines Artikels artikel_lesen verwenden, für die Pflege die artikel_…-Werkzeuge.'
        : 'Liefert Artikeldetails (Preise, Ausführungen, Teile, Medien) zu einer Artikelnummer, EAN oder Verbandsnummer.',
      inputSchema: {
        id: z.string().describe('Artikelnummer, EAN oder Verbandsnummer (VBNR)'),
        idTyp: z.enum(['artikelnr', 'ean', 'vbnr']).default('artikelnr'),
      },
    },
    async ({ id, idTyp }) => asText(await winmax.getArticle(idTyp === 'artikelnr' ? undefined : idTyp, id))
  );

  server.registerTool(
    'list_articles',
    {
      title: 'Exportierte Artikel auflisten',
      description: 'Liefert die Kurzliste aller für den Export gekennzeichneten Artikel (WEBSPERRE=1 oder Abverkauf=Y), optional nur seit einem Änderungsdatum.',
      inputSchema: {
        geaendertSeit: z.string().optional().describe('Optionales Änderungsdatum im Format TT.MM.JJJJ'),
      },
    },
    async ({ geaendertSeit }) => asText(
      await winmax.listArticles(geaendertSeit),
      `bitte ${geaendertSeit ? 'ein späteres Änderungsdatum' : 'ein Änderungsdatum (geaendertSeit, TT.MM.JJJJ)'} angeben oder einzelne Artikel abfragen (artikel_suchen / artikel_lesen).`
    )
  );

  server.registerTool(
    'get_article_stock',
    {
      title: 'Artikelbestand abrufen',
      description: 'Liefert den Bestand eines Artikels nach Filialen, oder für alle Artikel bei id="ALL".',
      inputSchema: {
        id: z.string().describe('Artikelnummer, EAN, VBNR, oder "ALL" für den Gesamtbestand'),
        idTyp: z.enum(['artikelnr', 'ean', 'vbnr']).default('artikelnr'),
      },
    },
    async ({ id, idTyp }) => asText(
      await winmax.getArticleStock(idTyp === 'artikelnr' ? undefined : idTyp, id),
      'bitte einzelne Artikel abfragen (id = Artikelnummer, EAN oder VBNR statt "ALL").'
    )
  );

  if (zusammen) return;

  server.registerTool(
    'list_article_groups',
    {
      title: 'Warengruppen auflisten',
      description: 'Liefert alle Warengruppen und Verbandswarengruppen.',
      inputSchema: {},
    },
    async () => asText(await winmax.listArticleGroups())
  );

  server.registerTool(
    'list_suppliers',
    {
      title: 'Lieferanten auflisten',
      description: 'Liefert alle Lieferanten inkl. Katalogartikel- und Katalogteile-Nummern.',
      inputSchema: {},
    },
    async () => asText(await winmax.listSuppliers())
  );
}

module.exports = { registerTools, MAX_ANTWORT_ZEICHEN };
