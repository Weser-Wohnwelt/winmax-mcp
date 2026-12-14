// Gemeinsamer Connector "WinMax": Werkzeugsatz je Login (lesen / schreiben). Braucht node_modules.
// Aufruf: node test/connector.test.js
process.env.WINMAX_BASE_URL = process.env.WINMAX_BASE_URL || 'http://winmax.test';
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// Bild-Ablage nie im Repository anlegen
process.env.BILDER_ABLAGE = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-bilder-'));
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const winmax = require('../src/winmaxClient');
const { registerTools, MAX_ANTWORT_ZEICHEN } = require('../src/tools');
const { registerArtikelTools } = require('../src/artikelTools');
const { registerBildTools } = require('../src/bildTools');
const { registerProtokollTools } = require('../src/protokollTools');
const { registerStammTools } = require('../src/stammTools');
const { registerAbgleichTools } = require('../src/abgleichTools');
const { registerBildUploadTools } = require('../src/bildUploads');

// Gleiche Logik wie registerWinmax in server.js (dort nicht exportiert, weil server.js beim Laden startet)
const SCHREIB = new Set([
  'artikel_aendern_vorschau', 'artikel_aendern', 'artikel_anlegen_vorschau', 'artikel_anlegen',
  'artikel_teile_anlegen_vorschau', 'artikel_teile_anlegen', 'artikel_vorschau_details',
  'artikel_bild_aendern_vorschau', 'artikel_bild_aendern', 'ruecknahme_vorschau', 'ruecknahme',
  'datei_upload_anfordern', 'datei_info', 'abgleich_vorschau',
  'bilder_upload_anfordern', 'bilder_liste', 'bilder_loeschen', 'bilder_stapel_vorschau',
]);
// Die öffentliche Version greift nur über die WinMAX-API zu: keine Datenbank-Werkzeuge
const KEINE_DB = ['auftrag_lesen', 'bestand_lesen', 'winmax_db_lesen', 'winmax_db_tabellen', 'lagerbestellung_anlegen'];

async function verbinde(user) {
  const server = new McpServer({ name: 't', version: '0' });
  const ziel = user.write ? server : { registerTool: (n, ...r) => (SCHREIB.has(n) ? undefined : server.registerTool(n, ...r)) };
  registerTools(ziel, { zusammen: true });
  registerArtikelTools(ziel, { userId: user.username });
  registerBildTools(ziel, { userId: user.username });
  registerProtokollTools(ziel, { userId: user.username });
  registerAbgleichTools(ziel, { userId: user.username });
  registerBildUploadTools(ziel, { userId: user.username, publicUrl: 'https://mcp.test' });
  registerStammTools(ziel);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(ct);
  return client;
}

async function werkzeuge(user) {
  const client = await verbinde(user);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name).sort();
}

(async () => {
  let ok = 0;
  const schreiben = await werkzeuge({ username: 'schreiben', write: true });
  const lesen = await werkzeuge({ username: 'lesen', write: false });
  assert.strictEqual(new Set(schreiben).size, schreiben.length, 'doppelte Werkzeugnamen'); ok++;
  for (const w of SCHREIB) assert.ok(schreiben.includes(w), `fehlt beim Schreib-Login: ${w}`); ok++;
  for (const w of SCHREIB) assert.ok(!lesen.includes(w), `Lese-Login hat Schreibwerkzeug: ${w}`); ok++;
  for (const w of ['artikel_lesen', 'artikel_suchen', 'artikel_pruefen', 'artikel_bilder', 'protokoll_lesen', 'get_order_info', 'get_order_status', 'get_article_stock', 'wertelisten', 'feldkatalog']) {
    assert.ok(lesen.includes(w) && schreiben.includes(w), `fehlt: ${w}`);
  }
  ok++;
  assert.ok(!schreiben.includes('list_suppliers') && !schreiben.includes('list_article_groups'), 'Dubletten nicht entfernt'); ok++;

  // Phase D: Bild-Upload, Löschen und Stapel-Vorschau nur für den Schreib-Login
  for (const w of ['bilder_upload_anfordern', 'bilder_liste', 'bilder_loeschen', 'bilder_stapel_vorschau']) {
    assert.ok(schreiben.includes(w), `fehlt beim Schreib-Login: ${w}`);
    assert.ok(!lesen.includes(w), `Lese-Login hat ${w}`);
  }
  ok++;
  // Unterschied Schreib-/Lese-Login genau die registrierten Schreibwerkzeuge
  assert.deepStrictEqual(schreiben.filter((w) => !lesen.includes(w)), [...SCHREIB].filter((w) => schreiben.includes(w)).sort()); ok++;
  for (const w of KEINE_DB) assert.ok(!schreiben.includes(w), `Datenbank-Werkzeug vorhanden: ${w}`);
  ok++;

  // Die Liste hier muss SCHREIBWERKZEUGE in server.js entsprechen
  const serverText = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const block = /const SCHREIBWERKZEUGE = new Set\(\[([\s\S]*?)\]\);/.exec(serverText);
  assert.ok(block, 'SCHREIBWERKZEUGE in server.js nicht gefunden');
  const imServer = [...block[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(imServer, [...SCHREIB].sort(), 'SCHREIB im Test weicht von SCHREIBWERKZEUGE in server.js ab'); ok++;
  // registerBildUploadTools steht in registerWinmax
  assert.match(serverText, /registerBildUploadTools\(ziel, \{ userId: user\.username, publicUrl: PUBLIC_URL \}\)/); ok++;
  assert.ok(!/winmaxDb|dbTools|lbTools|firebird/i.test(serverText), 'server.js verweist auf die Datenbank'); ok++;
  assert.match(serverText, /app\.use\(bildUploadRouter\(\)\);[\s\S]*app\.use\(\s*cookieSession/, 'bildUploadRouter muss vor cookieSession stehen'); ok++;

  // tools.js: zu große Antworten als Fehler mit Hinweis statt der Daten
  const client = await verbinde({ username: 'lesen', write: false });
  const altStock = winmax.getArticleStock;
  const altListe = winmax.listArticles;
  try {
    const gross = {};
    for (let i = 0; i < 20000; i++) gross[`A${i}`] = { artikel: String(10000000 + i), filiale: '01', bestand: i % 7, text: 'x'.repeat(20) };
    winmax.getArticleStock = async () => gross;
    winmax.listArticles = async () => Object.values(gross);
    const r = await client.callTool({ name: 'get_article_stock', arguments: { id: 'ALL' } });
    assert.strictEqual(r.isError, true);
    assert.match(r.content[0].text, /^Antwort zu groß \(\d+(,\d)? MB\) – bitte einzelne Artikel abfragen/);
    assert.ok(r.content[0].text.length < 300);
    const l = await client.callTool({ name: 'list_articles', arguments: {} });
    assert.strictEqual(l.isError, true);
    assert.match(l.content[0].text, /Änderungsdatum \(geaendertSeit/);
    ok++;
    // knapp darunter: Daten wie bisher
    const klein = { text: 'y'.repeat(MAX_ANTWORT_ZEICHEN - 200) };
    winmax.getArticleStock = async () => klein;
    const k = await client.callTool({ name: 'get_article_stock', arguments: { id: '123' } });
    assert.ok(!k.isError);
    assert.deepStrictEqual(JSON.parse(k.content[0].text), klein);
    ok++;
  } finally {
    winmax.getArticleStock = altStock;
    winmax.listArticles = altListe;
    await client.close();
  }

  // bilder_upload_anfordern liefert Link und Befehle (ohne Netz)
  const sc = await verbinde({ username: 'schreiben', write: true });
  try {
    const r = await sc.callTool({ name: 'bilder_upload_anfordern', arguments: { anzahl: 3, hinweis: 'Test' } });
    if (r.isError) {
      assert.match(r.content[0].text, /Bildbibliothek/); // ohne sharp: klare Meldung
    } else {
      const j = JSON.parse(r.content[0].text);
      assert.match(j.upload_url, /^https:\/\/mcp\.test\/upload\/bild\/[A-Za-z0-9_-]{43}\/$/);
      assert.ok(j.bash.includes(`curl -g -sS -T "$f" "${j.upload_url}"`));
      assert.ok(j.powershell.includes('[uri]::EscapeDataString($f.Name)') && j.powershell.includes('-Method Put'));
      assert.strictEqual(j.max_dateien, 3);
    }
    const l = JSON.parse((await sc.callTool({ name: 'bilder_liste', arguments: {} })).content[0].text);
    assert.strictEqual(l.gesamt.bilder, 0);
    // bilder_loeschen über MCP (Eingabeschema): ohne Angabe Fehler, mit alle: true nichts zu löschen
    const leer = await sc.callTool({ name: 'bilder_loeschen', arguments: {} });
    assert.strictEqual(leer.isError, true);
    assert.match(leer.content[0].text, /Nichts gelöscht/);
    const alle = await sc.callTool({ name: 'bilder_loeschen', arguments: { alle: true } });
    assert.ok(!alle.isError, alle.content[0].text);
    assert.strictEqual(JSON.parse(alle.content[0].text).geloescht, 0);
    const ids = await sc.callTool({ name: 'bilder_loeschen', arguments: { bild_ids: ['B000000000000'] } });
    assert.deepStrictEqual(JSON.parse(ids.content[0].text).unbekannt.bild_ids, ['B000000000000']);
    ok++;
  } finally {
    await sc.close();
    fs.rmSync(process.env.BILDER_ABLAGE, { recursive: true, force: true });
  }

  // POST /register (OAuth-Client-Registrierung von claude.ai): Bremse wie in server.js (REGISTRIERUNG_OPTIONEN).
  // Vorher (SDK-Standard 20/h je IP, abgelehnte zählen mit) bekamen alle Kollegen hinter dem SNI-Proxy nach 20
  // Versuchen 429 – claude.ai meldet dann „Registrierung beim Anmeldedienst fehlgeschlagen“.
  assert.match(serverText, /require\('\.\/oauthProvider'\);/);
  assert.match(serverText, /const \{ [^}]*REGISTRIERUNG_OPTIONEN[^}]*\} = require\('\.\/oauthProvider'\)/);
  assert.match(serverText, /mcpAuthRouter\(\{[^)]*clientRegistrationOptions: REGISTRIERUNG_OPTIONEN,[^)]*\}\)/, 'mcpAuthRouter ohne clientRegistrationOptions');
  ok++;
  const oauthDaten = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-oauth-'));
  process.env.OAUTH_DATA_DIR = oauthDaten; // clients.json nicht im Repository
  process.env.AUTH_USERS_JSON = process.env.AUTH_USERS_JSON || JSON.stringify([{ username: 'schreiben', password: 'test', write: true }]);
  const oauth = require('../src/oauthProvider');
  const express = require('express');
  const http = require('http');
  const { mcpAuthRouter } = require('@modelcontextprotocol/sdk/server/auth/router.js');
  const authServer = async (clientRegistrationOptions) => {
    const app = express();
    app.set('trust proxy', 1); // wie server.js
    app.use(mcpAuthRouter({
      provider: oauth.provider, issuerUrl: new URL('https://mcp.test'), resourceServerUrl: new URL('https://mcp.test/mcp'),
      resourceName: 'WinMax', scopesSupported: ['winmax'], clientRegistrationOptions,
    }));
    return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  };
  const registriere = (port, metadaten, ip = '203.0.113.7') => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(metadaten));
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/register',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, 'X-Forwarded-For': ip }, // alle über denselben Proxy
    }, (res) => {
      const teile = [];
      res.on('data', (c) => teile.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(teile).toString() || 'null') }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const claude = { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none', client_name: 'Claude', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
  const fremd = { redirect_uris: ['http://localhost:9999/callback'], token_endpoint_auth_method: 'client_secret_post', client_name: 'Scanner\nzwei' };
  const altError = console.error;
  const protokoll = [];
  console.error = (...a) => protokoll.push(a.join(' '));
  const mitGrenze = await authServer(oauth.REGISTRIERUNG_OPTIONEN);
  const ohne = await authServer(undefined);
  try {
    // 210 abgelehnte (falsche redirect_uri, mehr als die Grenze 200) zählen nicht, danach 25 gültige von derselben
    // Adresse: alle 201
    for (let i = 0; i < 210; i++) {
      const r = await registriere(mitGrenze.address().port, fremd);
      assert.strictEqual(r.status, 400, JSON.stringify(r.json));
      assert.strictEqual(r.json.error, 'invalid_client_metadata');
    }
    const ids = new Set();
    for (let i = 0; i < 25; i++) {
      const r = await registriere(mitGrenze.address().port, claude);
      assert.strictEqual(r.status, 201, `Registrierung ${i + 1}: ${r.status} ${JSON.stringify(r.json)}`);
      ids.add(r.json.client_id);
    }
    assert.strictEqual(ids.size, 25);
    assert.strictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(oauthDaten, 'clients.json'), 'utf8'))).length, 25);
    ok++;
    // Abgelehnte stehen im Journal: Adressen und Client-Name, ohne Steuerzeichen und ohne Geheimnis
    assert.strictEqual(protokoll.length, 210);
    assert.strictEqual(protokoll[0], 'OAuth: Registrierung abgelehnt – redirect_uri nicht erlaubt: ["http://localhost:9999/callback"], client_name "Scanner zwei"');
    assert.ok(protokoll.every((z) => !/secret|[0-9a-f]{64}/i.test(z)), protokoll[0]);
    ok++;
    // Gegenprobe ohne die Option (SDK-Standard): die 21. Anfrage derselben Adresse bekommt 429
    for (let i = 0; i < 10; i++) assert.strictEqual((await registriere(ohne.address().port, fremd)).status, 400);
    for (let i = 0; i < 10; i++) assert.strictEqual((await registriere(ohne.address().port, claude)).status, 201);
    assert.strictEqual((await registriere(ohne.address().port, claude)).status, 429);
    assert.strictEqual((await registriere(mitGrenze.address().port, claude)).status, 201);
    ok++;
  } finally {
    console.error = altError;
    await new Promise((r) => mitGrenze.close(r));
    await new Promise((r) => ohne.close(r));
    fs.rmSync(oauthDaten, { recursive: true, force: true });
  }

  console.log(`${ok} Tests ok – Schreib-Login ${schreiben.length} Werkzeuge, Lese-Login ${lesen.length}`);
  console.log(`Werkzeuge: ${schreiben.join(', ')}`);
})().catch((e) => { console.error('FEHLER', e.message); process.exitCode = 1; });
