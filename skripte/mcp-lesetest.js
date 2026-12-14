// Lesetest der Artikelpflege-Werkzeuge über einen MCP-Client im Speicher.
// Schreibzugang wird hier bewusst entfernt: artikel_aendern muss mit "nicht eingerichtet" abbrechen.
// Aufruf im Projektordner: node skripte/mcp-lesetest.js <artikelnr> <suchbegriff>
require('dotenv').config();
delete process.env.WINMAX_WRITE_USER;
delete process.env.WINMAX_WRITE_PASS;

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { registerArtikelTools } = require('../src/artikelTools');

const artikelnr = process.argv[2] || '50000002';
const begriff = process.argv[3] || 'Emily';

function text(r) {
  return r.content.map((c) => c.text).join('\n');
}

(async () => {
  const server = new McpServer({ name: 'test', version: '0' });
  registerArtikelTools(server, { userId: 'test' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(ct);

  const tools = await client.listTools();
  console.log('Werkzeuge:', tools.tools.map((t) => t.name).join(', '));

  const lesen = await client.callTool({ name: 'artikel_lesen', arguments: { artikelnr } });
  const a = JSON.parse(text(lesen));
  console.log('artikel_lesen:', a.artikel.A1_NR, a.artikel.A1_BEZEICHNUNG, '|', a.artikel.A1_AUS1, '| Felder:', Object.keys(a.artikel).length, '| Teile:', Object.keys(a.teile).length);

  const suche = await client.callTool({ name: 'artikel_suchen', arguments: { suchbegriff: begriff, anzahl: 3 } });
  const s = JSON.parse(text(suche));
  console.log('artikel_suchen:', s.treffer_gesamt, 'Treffer, z. B.', s.artikel.map((x) => `${x.artikelnr} ${x.bezeichnung} ${x.modell}`).join(' / '));

  const liste = await client.callTool({ name: 'artikel_suchen', arguments: { lieferant: a.artikel.A1_LIEFNR, anzahl: 3 } });
  console.log('artikel_suchen (Lieferant):', JSON.parse(text(liste)).artikel.map((x) => x.artikelnr).join(', '));

  const vorschau = await client.callTool({
    name: 'artikel_aendern_vorschau',
    arguments: { aenderungen: [{ artikelnr, felder: { A1_AUS1: 'Testtext Bett \'Lena\'', A1_VKP1: '1.234,50', A1_VKP2: a.artikel.A1_VKP2 } }] },
  });
  const v = JSON.parse(text(vorschau));
  console.log('vorschau:', v.status, '| Code:', v.bestaetigungscode ? 'vergeben' : 'keiner', '| Felder:', v.felder_gesamt, '| preisrelevant:', v.preisrelevante_felder);
  // Seit Phase B: kurze Vorschau (Zeilen), Einzelheiten über artikel_vorschau_details
  for (const z of [...(v.auffaellig || []), ...(v.gleiche_aenderungen || []), ...(v.aenderungen || [])]) console.log('   ', z);
  for (const h of v.hinweise || []) console.log('   Hinweis:', h);

  const fehlerVorschau = await client.callTool({
    name: 'artikel_aendern_vorschau',
    arguments: { aenderungen: [{ artikelnr, felder: { A1_NR: 'x', A1_VKP1: '1.169', A1_BEZEICHNUNG: 'Preis 99 €' } }] },
  });
  const fv = JSON.parse(text(fehlerVorschau));
  console.log('fehler-vorschau:', fv.status, '|', fv.fehler.flatMap((e) => e.fehler).join(' | '));

  const aendern = await client.callTool({ name: 'artikel_aendern', arguments: { bestaetigungscode: v.bestaetigungscode || 'X' } });
  console.log('artikel_aendern (ohne Schreibzugang):', aendern.isError ? 'abgelehnt' : 'NICHT abgelehnt!', '-', text(aendern).slice(0, 120));

  const anl = await client.callTool({
    name: 'artikel_anlegen_vorschau',
    arguments: { artikel: [
      { vorlage: artikelnr, felder: { A1_BEZEICHNUNG: 'Kleiderschrank 4-trg. TEST', A1_VKP1: '999,00' } },
      { vorlage: artikelnr, felder: { A1_LIEFART: a.artikel.A1_LIEFART } },
      { felder: { A1_LIEFNR: a.artikel.A1_LIEFNR, A1_BEZEICHNUNG: 'Ohne Warengruppe' } },
    ] },
  });
  const an = JSON.parse(text(anl));
  console.log('anlegen-vorschau:', an.status);
  for (const e of an.artikel) {
    const neu = e.felder.filter((f) => f.includes('[neu]')).join(', ');
    console.log(`   #${e.nr}: ${e.felder.length} eigene Felder (neu: ${neu}) | Fehler: ${e.fehler.join(' | ') || '-'} | Hinweise: ${e.hinweise.join(' | ') || '-'}`);
  }
  const anlOk = await client.callTool({
    name: 'artikel_anlegen_vorschau',
    arguments: { artikel: [{ vorlage: artikelnr, felder: { A1_BEZEICHNUNG: 'Kleiderschrank 4-trg. TEST' } }] },
  });
  const ao = JSON.parse(text(anlOk));
  console.log('anlegen-vorschau ok:', ao.status.slice(0, 40), '| Code:', ao.bestaetigungscode ? 'vergeben' : 'keiner', '| übernommen aus Vorlage:', [...(ao.gemeinsame_felder || []), ...ao.artikel[0].felder].filter((f) => f.includes('[Vorlage]')).length);
  const falscherTyp = await client.callTool({ name: 'artikel_aendern', arguments: { bestaetigungscode: ao.bestaetigungscode || 'X' } });
  console.log('Anlege-Code bei artikel_aendern:', falscherTyp.isError ? 'abgelehnt' : 'NICHT abgelehnt!', '-', text(falscherTyp).slice(0, 90));
  const anlegen = await client.callTool({ name: 'artikel_anlegen', arguments: { bestaetigungscode: ao.bestaetigungscode || 'X' } });
  console.log('artikel_anlegen (ohne Schreibzugang):', anlegen.isError ? 'abgelehnt' : 'NICHT abgelehnt!', '-', text(anlegen).slice(0, 90));

  const regeln = await client.callTool({ name: 'artikel_regeln', arguments: {} });
  console.log('artikel_regeln:', text(regeln).split('\n')[0], `(${text(regeln).length} Zeichen)`);
  const pruef = await client.callTool({ name: 'artikel_pruefen', arguments: { suchbegriff: begriff, anzahl: 10 } });
  const p = JSON.parse(text(pruef));
  console.log(`artikel_pruefen "${begriff}": geprüft ${p.geprueft}, mit Verstößen ${p.mit_verstoessen}, ohne Befund ${p.ohne_befund}`);
  console.log('   nach Feld:', JSON.stringify(p.befunde_nach_feld));
  for (const a of p.artikel.slice(0, 3)) {
    console.log(`   ${a.artikelnr} ${a.bezeichnung}`);
    for (const x of a.befunde) console.log(`      [${x.art}] ${x.feld}: ${x.regel}${x.vorschlag ? ` -> Vorschlag "${x.vorschlag}"` : ''} (Wert "${x.wert}")`);
  }
  const lief = await client.callTool({ name: 'artikel_pruefen', arguments: { lieferant: a.artikel.A1_LIEFNR, anzahl: 50 } });
  const pl = JSON.parse(text(lief));
  console.log(`artikel_pruefen Lieferant ${a.artikel.A1_LIEFNR}: geprüft ${pl.geprueft}, mit Verstößen ${pl.mit_verstoessen}, ohne Befund ${pl.ohne_befund}`);
  console.log('   nach Feld:', JSON.stringify(pl.befunde_nach_feld));

  await client.close();
  process.exit(0);
})().catch((e) => {
  console.error('Testfehler:', e);
  process.exit(1);
});
