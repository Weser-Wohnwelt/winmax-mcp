require('dotenv').config();

const express = require('express');
const cookieSession = require('cookie-session');
const { mcpAuthRouter } = require('@modelcontextprotocol/sdk/server/auth/router.js');
const { requireBearerAuth } = require('@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js');
const { createMcpExpressApp } = require('@modelcontextprotocol/sdk/server/express.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const { provider, findUser, getUser, merkeSsoBenutzer, renderLoginPage, REGISTRIERUNG_OPTIONEN } = require('./oauthProvider');
const sso = require('./sso');
const { registerTools } = require('./tools');
const { registerArtikelTools } = require('./artikelTools');
const { registerBildTools } = require('./bildTools');
const { registerStammTools } = require('./stammTools');
const { registerProtokollTools } = require('./protokollTools');
const { registerAbgleichTools } = require('./abgleichTools');
const { uploadRouter } = require('./uploads');
const { bildUploadRouter, registerBildUploadTools } = require('./bildUploads');
const { REGELN_TEXT } = require('./artikelRegeln');

// Werkzeuge, die Codes erzeugen oder in WinMAX schreiben – nur für Logins mit "write": true
const SCHREIBWERKZEUGE = new Set([
  'artikel_aendern_vorschau', 'artikel_aendern', 'artikel_anlegen_vorschau', 'artikel_anlegen',
  'artikel_teile_anlegen_vorschau', 'artikel_teile_anlegen', 'artikel_vorschau_details',
  'artikel_bild_aendern_vorschau', 'artikel_bild_aendern', 'ruecknahme_vorschau', 'ruecknahme',
  'datei_upload_anfordern', 'datei_info', 'abgleich_vorschau',
  'bilder_upload_anfordern', 'bilder_liste', 'bilder_loeschen', 'bilder_stapel_vorschau',
]);

// Ein Werkzeugsatz für alle Logins; der Login entscheidet über das Schreiben.
// Alle Zugriffe laufen über die offizielle WinMAX-API (api/…) und die XcalibuR-Schnittstelle (api/XCALIBUR/…).
function registerWinmax(server, user) {
  const versteckt = (name) => SCHREIBWERKZEUGE.has(name);
  const ziel = user.write
    ? server
    : { registerTool: (name, ...rest) => (versteckt(name) ? undefined : server.registerTool(name, ...rest)) };
  registerTools(ziel, { zusammen: true });
  registerArtikelTools(ziel, { userId: user.username });
  registerBildTools(ziel, { userId: user.username });
  registerProtokollTools(ziel, { userId: user.username });
  registerAbgleichTools(ziel, { userId: user.username });
  registerBildUploadTools(ziel, { userId: user.username, publicUrl: PUBLIC_URL });
  registerStammTools(ziel);
}

const FIRMA = String(process.env.FIRMA_NAME || '').trim();

function anweisungen(user) {
  const wo = FIRMA ? `WinMAX (${FIRMA})` : 'WinMAX';
  const kopf = user.write
    ? `Dieser Connector liest und pflegt Artikelstammdaten in ${wo} und liefert Auftragsstatus und Bestand.`
    : `Dieser Connector liest Artikelstammdaten, Auftragsstatus und Bestand aus ${wo}. Mit diesem Login kann er NICHT schreiben.`;
  return `${kopf} Halte dich bei jeder Änderung und Neuanlage an die folgenden Pflegeregeln.\n\n${REGELN_TEXT}`;
}

const PUBLIC_URL = process.env.PUBLIC_URL; // z.B. https://winmax-mcp.example.de
const PORT = process.env.PORT || 3000;

if (!PUBLIC_URL) throw new Error('PUBLIC_URL muss gesetzt sein (.env)');
if (!process.env.SESSION_SECRET) throw new Error('SESSION_SECRET muss gesetzt sein (.env)');

const issuerUrl = new URL(PUBLIC_URL);
const resourceUrl = new URL('/mcp', PUBLIC_URL);

const app = createMcpExpressApp({
  host: '0.0.0.0',
  allowedHosts: [new URL(PUBLIC_URL).hostname],
});

app.set('trust proxy', 1);
app.disable('x-powered-by');

// Upload von Herstellerdateien (Lieferanten-Abgleich): nur mit einmaligem Link aus datei_upload_anfordern
app.use(uploadRouter());
// Upload vieler Bilder (Bildpflege im Stapel): ein Link aus bilder_upload_anfordern für viele Dateien
app.use(bildUploadRouter());

app.use(
  cookieSession({
    name: 'winmaxmcp_session',
    secret: process.env.SESSION_SECRET,
    httpOnly: true,
    secure: process.env.COOKIE_SECURE !== 'false',
    sameSite: 'lax',
    maxAge: 8 * 60 * 60 * 1000, // 8h
  })
);

// Vollständiger OAuth-2.1-Server: /.well-known/*, /register, /authorize, /token, /revoke
// /register: 200 je Stunde, nur erfolgreiche zählen (SDK-Standard 20 inkl. abgelehnter sperrte alle aus, siehe
// REGISTRIERUNG_OPTIONEN in oauthProvider.js)
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl,
    resourceServerUrl: resourceUrl,
    resourceName: 'WinMax',
    scopesSupported: ['winmax'],
    clientRegistrationOptions: REGISTRIERUNG_OPTIONEN,
  })
);

// Fehlversuche bremsen – je Benutzername, nicht je IP: Hinter einem Reverse-Proxy kommen alle Anfragen oft von
// derselben Adresse, eine IP-Sperre würde also alle aussperren. Ab dem 5. Fehlversuch im 15-Minuten-Fenster gibt es
// eine wachsende Wartezeit (30 s, 60 s, … höchstens 5 Minuten). Während der Wartezeit wird das Passwort gar nicht
// geprüft (429, zählt nicht) – Raten bleibt langsam.
// Damit ein Fremder einen Kollegen so nicht dauerhaft aussperren kann, bekommt der Browser nach jedem
// erfolgreichen Login ein signiertes Geräte-Cookie (wm_geraet: Name + HMAC mit SESSION_SECRET, 180 Tage). Bringt der
// Browser ein gültiges Cookie zum eingegebenen Namen mit, zählt ein eigener Zähler `g:name`, den ein Fremder ohne
// dieses Cookie nicht füllen kann. Alle anderen Versuche zählen auf `u:name` – unabhängig davon, ob der Name
// existiert, damit sich bekannte und unbekannte Namen gleich verhalten (keine Aufzählung über die Bremse).
// Grenze: Ein Kollege auf einem NEUEN Gerät (oder nach dem Löschen der Cookies) teilt sich `u:name` mit einem
// Angreifer und kann von ihm weiter ausgebremst werden, bis der Proxy die echten Client-IPs weiterreicht. Das Cookie
// merkt sich nur den zuletzt angemeldeten Namen je Browser.
const cryptoLogin = require('crypto'); // eigener Name, damit es sich mit anderen Imports nicht beißt

const FEHLVERSUCHE_FREI = 5;
const FEHLVERSUCHE_FENSTER_MS = 15 * 60 * 1000;
const WARTEZEIT_START_MS = 30 * 1000;
const WARTEZEIT_MAX_MS = 5 * 60 * 1000;
const FEHLVERSUCHE_MAX_SCHLUESSEL = 10000; // Obergrenze der Map (Zufallsnamen in Massen)
const fehlversuche = new Map(); // schlüssel -> [zeitstempel]; Reihenfolge = letzter Fehlversuch, ältester zuerst
const GERAET_COOKIE = 'wm_geraet';
const GERAET_MAX_ALTER_MS = 180 * 24 * 60 * 60 * 1000;

function geraeteSignatur(username) {
  return cryptoLogin.createHmac('sha256', process.env.SESSION_SECRET).update(`geraet:${username}`).digest();
}

function geraeteCookieWert(username) {
  return `${Buffer.from(String(username), 'utf8').toString('base64url')}.${geraeteSignatur(username).toString('base64url')}`;
}

// Hat sich dieser Browser schon einmal erfolgreich als `username` angemeldet? Cookie-Kopf von Hand lesen
// (cookie-parser ist nicht installiert); mehrere Cookies gleichen Namens werden alle geprüft.
function istBekanntesGeraet(cookieKopf, username) {
  const name = String(username || '');
  if (!name || !cookieKopf) return false;
  for (const teil of String(cookieKopf).split(';')) {
    const gleich = teil.indexOf('=');
    if (gleich < 0 || teil.slice(0, gleich).trim() !== GERAET_COOKIE) continue;
    const wert = teil.slice(gleich + 1).trim();
    const punkt = wert.indexOf('.');
    if (punkt < 1) continue;
    if (Buffer.from(wert.slice(0, punkt), 'base64url').toString('utf8') !== name) continue;
    const soll = geraeteSignatur(name);
    const ist = Buffer.from(wert.slice(punkt + 1), 'base64url');
    if (ist.length === soll.length && cryptoLogin.timingSafeEqual(ist, soll)) return true;
  }
  return false;
}

function bremsSchluessel(username, bekanntesGeraet = false) {
  const name = String(username || '').slice(0, 100);
  return `${bekanntesGeraet ? 'g' : 'u'}:${name}`;
}

// Fehlversuch merken; der Schlüssel rückt ans Ende der Map. Wird die Map zu groß, fallen vorne erst die
// abgelaufenen, dann die am längsten ruhenden Schlüssel weg.
function merkeFehlversuch(schluessel, jetzt = Date.now()) {
  const liste = [...(fehlversuche.get(schluessel) || []), jetzt].slice(-50);
  fehlversuche.delete(schluessel);
  fehlversuche.set(schluessel, liste);
  if (fehlversuche.size <= FEHLVERSUCHE_MAX_SCHLUESSEL) return;
  for (const [k, l] of fehlversuche) {
    const abgelaufen = !l.length || jetzt - l[l.length - 1] >= FEHLVERSUCHE_FENSTER_MS;
    if (!abgelaufen && fehlversuche.size <= FEHLVERSUCHE_MAX_SCHLUESSEL) break;
    fehlversuche.delete(k);
  }
}

// Liefert die noch nötige Wartezeit in ms (0 = Versuch erlaubt)
function wartezeit(schluessel, jetzt = Date.now()) {
  const liste = (fehlversuche.get(schluessel) || []).filter((t) => jetzt - t < FEHLVERSUCHE_FENSTER_MS);
  if (liste.length) fehlversuche.set(schluessel, liste);
  else fehlversuche.delete(schluessel);
  if (liste.length < FEHLVERSUCHE_FREI) return 0;
  const warten = Math.min(WARTEZEIT_MAX_MS, WARTEZEIT_START_MS * 2 ** (liste.length - FEHLVERSUCHE_FREI));
  return Math.max(0, liste[liste.length - 1] + warten - jetzt);
}

// Nur bekannte OAuth-Parameter weiterreichen (kein beliebiger Text in Seite oder Weiterleitung)
const RESUME_PARAMS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];
function bereinigeResume(resume) {
  const ein = new URLSearchParams(String(resume || ''));
  const aus = new URLSearchParams();
  for (const k of RESUME_PARAMS) if (ein.has(k)) aus.set(k, ein.get(k));
  return aus.toString();
}

// Eigene Login-Route: prüft Zugangsdaten, setzt Session, springt zurück zu /authorize
app.post('/do-login', express.urlencoded({ extended: false }), (req, res) => {
  const body = req.body || {};
  const { username, password } = body;
  const resume = bereinigeResume(body.resume);
  // Mit Microsoft-Anmeldung gibt es das Passwort-Formular nur noch als Notzugang (NOTZUGANG=1)
  if (!sso.passwortErlaubt()) {
    res.status(403).send(renderLoginPage(resume, 'Die Anmeldung läuft über das Microsoft-Konto.'));
    return;
  }
  const schluessel = bremsSchluessel(username, istBekanntesGeraet(req.headers.cookie, username));
  const warten = wartezeit(schluessel);
  if (warten > 0) {
    res.status(429).send(renderLoginPage(resume, `Zu viele Fehlversuche. Bitte ${Math.ceil(warten / 1000)} Sekunden warten und erneut versuchen.`));
    return;
  }
  const user = findUser(username, password);
  if (!user) {
    merkeFehlversuch(schluessel);
    res.status(401).send(renderLoginPage(resume, 'Benutzername oder Passwort falsch.'));
    return;
  }
  fehlversuche.delete(schluessel);
  // Gerät merken (bzw. Cookie verlängern): künftige Versuche aus diesem Browser zählen auf `g:name`
  res.cookie(GERAET_COOKIE, geraeteCookieWert(user.username), {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE !== 'false',
    sameSite: 'lax',
    path: '/',
    maxAge: GERAET_MAX_ALTER_MS,
  });
  req.session.userId = user.username;
  req.session.loginAt = Date.now();
  res.redirect(`/authorize?${resume}`);
});

// Anmeldung über Microsoft 365 (sso.js): Start leitet zu Microsoft, die Rückkehr setzt die Sitzung und springt wie
// /do-login zurück zu /authorize. Der state wird in der (signierten) Sitzung des Browsers gemerkt, damit eine
// Rückkehr nur in dem Browser gilt, der die Anmeldung begonnen hat.
app.post('/sso/start', express.urlencoded({ extended: false }), (req, res) => {
  const resume = bereinigeResume((req.body || {}).resume);
  try {
    const { url, state } = sso.starteAnmeldung(resume);
    req.session.ssoState = state;
    res.redirect(url);
  } catch (e) {
    res.status(503).send(renderLoginPage(resume, e.message));
  }
});

app.get('/sso/callback', async (req, res) => {
  const erwarteterState = req.session && req.session.ssoState;
  if (req.session) req.session.ssoState = undefined;
  try {
    const { user, resume } = await sso.beendeAnmeldung({
      state: typeof req.query.state === 'string' ? req.query.state : '',
      code: typeof req.query.code === 'string' ? req.query.code : '',
      fehler: typeof req.query.error === 'string' ? req.query.error : '',
      erwarteterState,
    });
    merkeSsoBenutzer(user);
    req.session.userId = user.username;
    req.session.loginAt = Date.now();
    console.log(`Anmeldung über Microsoft: ${user.username} (${user.write ? 'schreiben' : 'lesen'})`);
    res.redirect(`/authorize?${bereinigeResume(resume)}`);
  } catch (e) {
    console.error(`Anmeldung über Microsoft abgelehnt: ${e instanceof sso.SsoFehler ? e.intern : e.message}`);
    res.status(e instanceof sso.SsoFehler ? 403 : 500).send(renderLoginPage(bereinigeResume(e.resume), e instanceof sso.SsoFehler ? e.message : 'Die Anmeldung ist fehlgeschlagen.'));
  }
});

// Je Anfrage ein eigener MCP-Server (zustandslos), Werkzeuge über "register"
function mcpHandler(name, register, instructions) {
  return async (req, res) => {
    try {
      const text = typeof instructions === 'function' ? instructions(req) : instructions;
      const mcpServer = new McpServer({ name, version: '1.3.0' }, text ? { instructions: text } : undefined);
      register(mcpServer, req);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        mcpServer.close();
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP-Request-Fehler:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error' });
      }
    }
  };
}

// Login zum Token bestimmen (für beide Adressen)
function benutzerZumToken(req, res, next) {
  const user = getUser(req.auth && req.auth.extra && req.auth.extra.userId);
  if (!user) {
    res.status(401).json({ error: 'invalid_token', error_description: 'Login unbekannt – bitte neu verbinden.' });
    return;
  }
  req.winmaxUser = user;
  next();
}

// MCP-Endpunkt des Connectors "WinMax": alle Werkzeuge, Schreiben nur mit Schreib-Login
app.all(
  '/mcp',
  requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', PUBLIC_URL).toString(),
  }),
  benutzerZumToken,
  mcpHandler('winmax', (server, req) => registerWinmax(server, req.winmaxUser), (req) => anweisungen(req.winmaxUser))
);

// Neutrale Antwort: verrät Scannern nicht, was hier läuft
app.get('/', (_req, res) => res.type('text/plain').send('OK'));

app.listen(PORT, '127.0.0.1', () => {
  console.log(`WinMAX MCP Server läuft auf 127.0.0.1:${PORT}, öffentlich unter ${PUBLIC_URL}`);
});
