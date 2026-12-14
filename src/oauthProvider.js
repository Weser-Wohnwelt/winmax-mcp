const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  InvalidTokenError,
  InvalidGrantError,
  InvalidClientMetadataError,
} = require('@modelcontextprotocol/sdk/server/auth/errors.js');

// Nur Claude darf sich als Client registrieren: Codes gehen ausschließlich an diese Rücksprungadressen.
const ERLAUBTE_REDIRECTS = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]);

// Login gilt 8 h; für die Artikelpflege (Schreibzugriff) muss das Passwort frisch eingegeben sein.
const LOGIN_GUELTIG_MS = 8 * 60 * 60 * 1000;
const LOGIN_FRISCH_MS = 2 * 60 * 1000;
// Anmeldung über Microsoft (sso.js): Danach darf Claude das Token höchstens so lange erneuern – dann ist eine neue
// Anmeldung nötig. So wirken ein gesperrtes Konto oder eine entzogene Rolle spätestens nach dieser Frist.
const SSO_SITZUNG_MS = Math.max(1, Number(process.env.SSO_SITZUNG_TAGE) || 7) * 24 * 60 * 60 * 1000;
const sso = require('./sso');
const { anmeldeseite } = require('./anmeldeseite');

// Bremse für POST /register. Standard im SDK: 20 je Stunde und IP, abgelehnte Versuche zählen mit. Hinter dem
// Reverse-Proxy und nginx kommen aber alle Registrierungen von derselben Adresse – nach wenigen Neuverbindungen
// (oder Scannern) bekamen alle Kollegen 429, claude.ai meldet dann „Registrierung beim Anmeldedienst fehlgeschlagen“
//. Deshalb höher und nur erfolgreiche zählen: Abgelehnte (z. B. falsche redirect_uri) belegen nichts,
// ERLAUBTE_REDIRECTS schützt weiter. Wird in server.js an mcpAuthRouter (clientRegistrationOptions) übergeben.
const REGISTRIERUNG_OPTIONEN = Object.freeze({
  rateLimit: Object.freeze({ windowMs: 60 * 60 * 1000, max: 200, skipFailedRequests: true }),
});

// OAUTH_DATA_DIR nur für Tests (sonst landet clients.json im Repository)
const DATA_DIR = process.env.OAUTH_DATA_DIR || path.join(__dirname, 'data');
const CLIENTS_FILE = path.join(DATA_DIR, 'clients.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function loadClients() {
  try {
    const raw = fs.readFileSync(CLIENTS_FILE, 'utf8');
    return new Map(Object.entries(JSON.parse(raw)));
  } catch {
    return new Map();
  }
}

const clients = loadClients();

function saveClients() {
  fs.writeFileSync(CLIENTS_FILE, JSON.stringify(Object.fromEntries(clients), null, 2));
}

const clientsStore = {
  getClient(clientId) {
    return clients.get(clientId);
  },
  registerClient(clientMetadata) {
    const uris = clientMetadata.redirect_uris || [];
    if (!uris.length || uris.some((u) => !ERLAUBTE_REDIRECTS.has(String(u)))) {
      // Ins Journal, damit eine geänderte Rücksprungadresse von claude.ai auffällt. Nur Adressen und Client-Name
      // (gekürzt, ohne Steuerzeichen) – nie das client_secret aus den Metadaten.
      const kurz = (s) => String(s ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').slice(0, 200);
      console.error(
        `OAuth: Registrierung abgelehnt – redirect_uri nicht erlaubt: ${JSON.stringify(uris.slice(0, 5).map(kurz))}${uris.length > 5 ? ` (+${uris.length - 5} weitere)` : ''}` +
          `${clientMetadata.client_name ? `, client_name ${JSON.stringify(kurz(clientMetadata.client_name).slice(0, 80))}` : ''}`
      );
      throw new InvalidClientMetadataError('redirect_uri nicht erlaubt (nur Claude)');
    }
    const client_id = crypto.randomUUID();
    const full = { ...clientMetadata, client_id, client_id_issued_at: Math.floor(Date.now() / 1000) };
    clients.set(client_id, full);
    saveClients();
    return full;
  },
};

// authCodes/accessTokens/refreshTokens sind bewusst nur im Speicher (nicht auf Platte):
// bei einem Neustart müssen sich Nutzer einmal neu anmelden, das ist für diesen
// Anwendungsfall (2 Nutzer, internes Tool) akzeptabel.
const authCodes = new Map();
const accessTokens = new Map();
const refreshTokens = new Map();

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function loadUsers() {
  const raw = process.env.AUTH_USERS_JSON;
  if (!raw) throw new Error('AUTH_USERS_JSON ist nicht gesetzt (.env)');
  return JSON.parse(raw);
}

const users = loadUsers();

function gleichSicher(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function findUser(username, password) {
  const user = users.find((u) => u.username === username);
  // Auch bei unbekanntem Benutzer vergleichen, damit die Antwortzeit nichts verrät
  const ok = gleichSicher(user ? user.password : crypto.randomBytes(16).toString('hex'), password || '');
  return user && ok ? user : undefined;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Session-Benutzer nur, solange der Login gültig ist (Cookie allein reicht nicht)
function sessionBenutzer(session) {
  if (!session || !session.userId || !session.loginAt) return null;
  if (Date.now() - session.loginAt > LOGIN_GUELTIG_MS) return null;
  return getUser(session.userId) || null;
}

// Über Microsoft angemeldete Benutzer (nur im Speicher, wie die Tokens): Benutzername (UPN) -> Benutzer
const ssoBenutzer = new Map();
function merkeSsoBenutzer(user) {
  ssoBenutzer.set(user.username, Object.freeze({ ...user, sso: true }));
  while (ssoBenutzer.size > 1000) ssoBenutzer.delete(ssoBenutzer.keys().next().value);
}

// Lokale Logins (AUTH_USERS_JSON) gelten nur, solange das Passwort-Formular erlaubt ist (ohne SSO oder als Notzugang)
function getUser(username) {
  const lokal = users.find((u) => u.username === username);
  if (lokal) return sso.passwortErlaubt() ? lokal : undefined;
  return ssoBenutzer.get(username);
}

// bis: absolutes Ende der Anmeldung (nur SSO) – danach wird nicht mehr erneuert
function issueTokens(clientId, scopes, resource, userId, bis) {
  const access_token = randomToken();
  const refresh_token = randomToken();
  const expiresAt = Math.min(Date.now() + ACCESS_TOKEN_TTL_MS, bis || Infinity);
  accessTokens.set(access_token, { clientId, scopes: scopes || [], resource, expiresAt, userId });
  refreshTokens.set(refresh_token, { clientId, scopes: scopes || [], resource, userId, bis });
  return {
    access_token,
    token_type: 'Bearer',
    expires_in: Math.max(1, Math.floor((expiresAt - Date.now()) / 1000)),
    refresh_token,
    scope: (scopes || []).join(' '),
  };
}

// Anmeldeseite: Gestaltung in anmeldeseite.js; hier nur, was gezeigt wird (Microsoft-Knopf, Passwort-Formular)
function renderLoginPage(resumeQuery, error) {
  return anmeldeseite(resumeQuery, error, { sso: sso.aktiv(), passwort: sso.passwortErlaubt() });
}

const provider = {
  clientsStore,

  async authorize(client, params, res) {
    const req = res.req;
    const sessionUser = sessionBenutzer(req.session);
    // Gemeinsamer Connector: Ein Login mit Schreibrecht muss das Passwort bei jedem Verbinden frisch
    // eingeben – egal über welche Adresse (/mcp oder /artikel). Reine Lese-Logins genügen mit gültiger Sitzung.
    // Seit dem Review: Formular bei JEDEM Verbinden (frische Anmeldung), auch für Lese-Logins – sonst bliebe man mit
    // einer alten Lese-Sitzung hängen und könnte nicht zum Schreib-Login wechseln.
    const schreibenNoetig = true;
    const frisch = sessionUser && Date.now() - req.session.loginAt <= LOGIN_FRISCH_MS;
    if (!sessionUser || !frisch) {
      const resumeParams = {
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: params.redirectUri,
        code_challenge: params.codeChallenge,
        code_challenge_method: "S256",
      };
      if (params.state) resumeParams.state = params.state;
      if (params.scopes && params.scopes.length) resumeParams.scope = params.scopes.join(" ");
      if (params.resource) resumeParams.resource = params.resource.toString();
      const resumeQuery = new URLSearchParams(resumeParams).toString();
      const hinweis = sessionUser
        ? (sso.aktiv() ? 'Bitte erneut anmelden – die Anmeldung wird bei jedem Verbinden abgefragt.' : 'Bitte erneut anmelden – das Passwort wird bei jedem Verbinden abgefragt.')
        : undefined;
      res.status(200).send(renderLoginPage(resumeQuery, hinweis));
      return;
    }

    const code = randomToken();
    authCodes.set(code, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      scopes: params.scopes || [],
      resource: params.resource,
      userId: sessionUser.username,
      bis: sessionUser.sso ? Date.now() + SSO_SITZUNG_MS : undefined,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    // Frische Anmeldung nur einmal verwenden
    if (schreibenNoetig) req.session.loginAt = Date.now() - LOGIN_FRISCH_MS - 1;

    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set('code', code);
    if (params.state) redirectUrl.searchParams.set('state', params.state);
    res.redirect(redirectUrl.toString());
  },

  async challengeForAuthorizationCode(client, authorizationCode) {
    const entry = authCodes.get(authorizationCode);
    if (!entry || entry.clientId !== client.client_id) {
      throw new InvalidGrantError('unbekannter Authorization Code');
    }
    return entry.codeChallenge;
  },

  async exchangeAuthorizationCode(client, authorizationCode) {
    const entry = authCodes.get(authorizationCode);
    if (!entry || entry.clientId !== client.client_id) {
      throw new InvalidGrantError('unbekannter Authorization Code');
    }
    authCodes.delete(authorizationCode); // Einmalgebrauch
    if (Date.now() > entry.expiresAt) {
      throw new InvalidGrantError('Authorization Code abgelaufen');
    }
    return issueTokens(client.client_id, entry.scopes, entry.resource, entry.userId, entry.bis);
  },

  async exchangeRefreshToken(client, refreshToken, scopes, resource) {
    const entry = refreshTokens.get(refreshToken);
    if (!entry || entry.clientId !== client.client_id) {
      throw new InvalidGrantError('unbekannter Refresh Token');
    }
    refreshTokens.delete(refreshToken); // Rotation
    if (entry.bis && Date.now() > entry.bis) throw new InvalidGrantError('Anmeldung abgelaufen – bitte neu verbinden');
    if (!getUser(entry.userId)) throw new InvalidGrantError('Login unbekannt – bitte neu verbinden');
    return issueTokens(client.client_id, scopes || entry.scopes, resource || entry.resource, entry.userId, entry.bis);
  },

  async verifyAccessToken(token) {
    const entry = accessTokens.get(token);
    if (!entry) throw new InvalidTokenError('unbekannter oder ungültiger Token');
    if (Date.now() > entry.expiresAt) {
      accessTokens.delete(token);
      throw new InvalidTokenError('Token abgelaufen');
    }
    return {
      token,
      clientId: entry.clientId,
      scopes: entry.scopes,
      expiresAt: Math.floor(entry.expiresAt / 1000),
      resource: entry.resource,
      extra: { userId: entry.userId },
    };
  },
};

module.exports = { provider, findUser, getUser, merkeSsoBenutzer, renderLoginPage, ERLAUBTE_REDIRECTS, REGISTRIERUNG_OPTIONEN, SSO_SITZUNG_MS };
