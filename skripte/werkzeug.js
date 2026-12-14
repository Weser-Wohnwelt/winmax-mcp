// Ruft ein Werkzeug des Connectors direkt auf (gleicher Code wie im Dienst, MCP-Client im Speicher).
// Aufruf im Projektordner: node skripte/werkzeug.js <werkzeug> '<json-argumente>' [--freigabe <prüfsumme>]
// Für artikel_anlegen/artikel_aendern: Es wird zuerst die passende Vorschau neu erstellt. Nur wenn deren
// Prüfsumme der freigegebenen Vorschau entspricht, wird ausgeführt (die Freigabe gilt genau für diesen Inhalt).
require('dotenv').config();
const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { registerArtikelTools } = require('../src/artikelTools');
const { registerBildTools } = require('../src/bildTools');
const { registerStammTools } = require('../src/stammTools');
const { registerProtokollTools } = require('../src/protokollTools');
const { registerAbgleichTools } = require('../src/abgleichTools');
const uploads = require('../src/uploads');

const [werkzeug, argJson = '{}', schalter, freigabe] = process.argv.slice(2);
const args = JSON.parse(argJson);

// Text der Antwort; Bilder nur als Platzhalter ausgeben
function text(r) { return r.content.map((c) => (c.type === 'image' ? `[Bild ${c.mimeType}, ${Math.round(c.data.length * 0.75 / 1024)} KB]` : c.text)).join('\n'); }
function json(r) { return JSON.parse(r.content[0].text); }
const LANG = { timeout: 600000 }; // WinMAX braucht beim Anlegen/Ändern teils deutlich über 60 s
// Alles außer wechselnden Angaben geht in die Prüfsumme (auch Zielartikel, Gruppen, gemeinsame Felder)
const OHNE = new Set(['status', 'bestaetigungscode', 'gueltig_bis', 'hinweis_winmax', 'feldkatalog', 'naechster_schritt', 'details', 'legende']);
const INHALT = ['schritte', 'artikel', 'gemeinsame_felder', 'aenderungen', 'gleiche_aenderungen', 'neue_teile', 'weitere_aenderungen', 'felder_zuruecksetzen', 'bilder_zuruecknehmen', 'inhalt_pruefsumme'];
function pruefsumme(vorschau) {
  if (!INHALT.some((k) => vorschau[k] !== undefined)) throw new Error('Vorschau ohne erkennbaren Inhalt – keine Prüfsumme');
  const inhalt = Object.fromEntries(Object.keys(vorschau).filter((k) => !OHNE.has(k)).sort().map((k) => [k, vorschau[k]]));
  // Ohne erkennbaren Inhalt keine Prüfsumme – sonst hätte jede Vorschau dieselbe und die Freigabe prüfte nichts
  if (!Object.keys(inhalt).length) throw new Error('Vorschau ohne erkennbaren Inhalt – keine Prüfsumme');
  return crypto.createHash('sha256').update(JSON.stringify(inhalt)).digest('hex').slice(0, 12);
}

(async () => {
  const server = new McpServer({ name: 'werkzeug', version: '0' });
  registerArtikelTools(server, { userId: 'artikelpflege' });
  registerBildTools(server, { userId: 'artikelpflege' });
  registerProtokollTools(server, { userId: 'artikelpflege' });
  registerAbgleichTools(server, { userId: 'artikelpflege' });
  // Testhilfe: --datei <pfad> legt vorab eine Datei wie per Upload ab; Argumentwerte "DATEI1", "DATEI2" … werden
  // durch die datei_id ersetzt
  const dateiArgs = process.argv.flatMap((a, i) => (a === '--datei' ? [process.argv[i + 1]] : []));
  for (const [i, pfad] of dateiArgs.entries()) {
    const { token } = uploads.neuesTicket('artikelpflege', { dateiname: require('path').basename(pfad) });
    const r = uploads.nimmDateiAn(token, require('fs').readFileSync(pfad));
    if (r.fehler) throw new Error(`${pfad}: ${r.fehler}`);
    console.log(`Datei ${pfad} -> ${r.ergebnis.datei_id}`);
    for (const k of Object.keys(args)) if (args[k] === `DATEI${i + 1}`) args[k] = r.ergebnis.datei_id;
  }
  registerStammTools(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'werkzeug', version: '0' });
  await client.connect(ct);

  const ausfuehren = { artikel_anlegen: 'artikel_anlegen_vorschau', artikel_aendern: 'artikel_aendern_vorschau', artikel_teile_anlegen: 'artikel_teile_anlegen_vorschau', artikel_bild_aendern: 'artikel_bild_aendern_vorschau', ruecknahme: 'ruecknahme_vorschau' };
  if (ausfuehren[werkzeug]) {
    if (schalter !== '--freigabe' || !freigabe) throw new Error('Ausführen nur mit --freigabe <prüfsumme der Vorschau>');
    const vr = await client.callTool({ name: ausfuehren[werkzeug], arguments: args }, undefined, LANG);
    if (vr.isError) throw new Error(`Vorschau fehlgeschlagen: ${text(vr)}`);
    const v = json(vr);
    const summe = pruefsumme(v);
    if (summe !== freigabe) throw new Error(`Vorschau weicht von der Freigabe ab (${summe} statt ${freigabe}) – nichts ausgeführt`);
    if (!v.bestaetigungscode) throw new Error(`Vorschau ohne Bestätigungscode: ${v.status}`);
    const r = await client.callTool({ name: werkzeug, arguments: { bestaetigungscode: v.bestaetigungscode } }, undefined, LANG);
    console.log(text(r));
  } else {
    const r = await client.callTool({ name: werkzeug, arguments: args }, undefined, LANG);
    const t = text(r);
    console.log(t);
    if (werkzeug.endsWith('_vorschau') && !r.isError) {
      try { console.log(`\nPRÜFSUMME DER VORSCHAU: ${pruefsumme(json(r))}`); } catch { /* Fehlerausgabe */ }
    }
  }
  await client.close();
  process.exit(0);
})().catch((e) => { console.error('Abbruch:', e.message); process.exit(1); });
