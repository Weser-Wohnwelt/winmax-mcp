// Anmeldung über Microsoft 365 / Entra ID (OpenID Connect, Authorization Code mit PKCE).
// Ersetzt das gemeinsame Connector-Passwort durch persönliche Firmenkonten samt zweiter Stufe (MFA macht Microsoft).
//
// Ablauf: /authorize zeigt die Anmeldeseite → POST /sso/start leitet zu Microsoft → GET /sso/callback bekommt den Code,
// tauscht ihn am Token-Endpunkt gegen ein ID-Token und prüft es (Signatur, Aussteller, Mandant, Empfänger, Ablauf,
// Nonce). Zugelassen ist nur, wer in der Entra-App eine der App-Rollen hat:
//   winmax.schreiben  – alle Werkzeuge
//   winmax.lesen      – nur die lesenden Werkzeuge
// (App-Rollen statt Gruppen, weil sich Rollen auch mit „Entra ID Free“ einzelnen Benutzern zuweisen lassen.)
//
// Konfiguration (.env): SSO_TENANT_ID, SSO_CLIENT_ID, SSO_CLIENT_SECRET. Fehlt eines davon, ist SSO aus und es gilt wie
// bisher nur das Passwort-Formular. NOTZUGANG=1 lässt das Passwort-Formular zusätzlich zu SSO zu (für den Fall, dass
// Microsoft nicht erreichbar ist) – im Normalbetrieb aus.
// Bewusst ohne zusätzliche Bibliothek: Die JWT-Prüfung nutzt nur node:crypto.
const crypto = require('crypto');

const ROLLE_SCHREIBEN = 'winmax.schreiben';
const ROLLE_LESEN = 'winmax.lesen';
const ANMELDUNG_TTL_MS = 10 * 60 * 1000; // so lange darf die Anmeldung bei Microsoft dauern
const MAX_OFFEN = 500;
const SCHLUESSEL_TTL_MS = 12 * 60 * 60 * 1000;
const UHR_TOLERANZ_S = 300;
const ABRUF_MS = 10000;

class SsoFehler extends Error {
  constructor(meldung, intern) {
    super(meldung); // für den Benutzer
    this.name = 'SsoFehler';
    this.intern = intern || meldung; // fürs Journal (ohne Geheimnisse)
  }
}

let holen = (...a) => fetch(...a);
let jetzt = () => Date.now();
const offen = new Map(); // state -> { resume, nonce, verifier, ablauf }
let schluessel = { geholt: 0, liste: [] };

function konfig(env = process.env) {
  const tenant = String(env.SSO_TENANT_ID || '').trim().toLowerCase();
  const client = String(env.SSO_CLIENT_ID || '').trim().toLowerCase();
  const secret = String(env.SSO_CLIENT_SECRET || '');
  if (!tenant || !client || !secret) return null;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (!uuid.test(tenant) || !uuid.test(client)) throw new Error('SSO_TENANT_ID und SSO_CLIENT_ID müssen GUIDs sein (.env)');
  const basis = `https://login.microsoftonline.com/${tenant}`;
  return {
    tenant, client, secret,
    aussteller: `${basis}/v2.0`,
    authorize: `${basis}/oauth2/v2.0/authorize`,
    token: `${basis}/oauth2/v2.0/token`,
    keys: `${basis}/discovery/v2.0/keys`,
    callback: new URL('/sso/callback', env.PUBLIC_URL).toString(),
  };
}
const aktiv = () => konfig() !== null;
const notzugang = () => String(process.env.NOTZUGANG || '') === '1';
// Passwort-Formular erlaubt? Ohne SSO immer (bisheriges Verhalten), mit SSO nur als Notzugang
const passwortErlaubt = () => !aktiv() || notzugang();

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const zufall = (n = 32) => crypto.randomBytes(n).toString('base64url');

function aufraeumen() {
  const t = jetzt();
  for (const [k, v] of offen) if (t > v.ablauf) offen.delete(k);
  while (offen.size > MAX_OFFEN) offen.delete(offen.keys().next().value);
}

// Liefert { url, state }: Der Aufrufer merkt sich state in der Sitzung des Browsers und leitet auf url weiter
function starteAnmeldung(resume) {
  const k = konfig();
  if (!k) throw new SsoFehler('Die Anmeldung über Microsoft ist nicht eingerichtet.');
  aufraeumen();
  const state = zufall();
  const nonce = zufall();
  const verifier = zufall(48);
  offen.set(state, { resume: String(resume || ''), nonce, verifier, ablauf: jetzt() + ANMELDUNG_TTL_MS });
  const q = new URLSearchParams({
    client_id: k.client,
    response_type: 'code',
    redirect_uri: k.callback,
    response_mode: 'query',
    scope: 'openid profile email',
    state,
    nonce,
    code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return { url: `${k.authorize}?${q}`, state };
}

async function holeJson(url, optionen) {
  const abbruch = new AbortController();
  const uhr = setTimeout(() => abbruch.abort(), ABRUF_MS);
  try {
    const r = await holen(url, { ...optionen, signal: abbruch.signal });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* keine JSON-Antwort */
    }
    return { ok: r.ok, status: r.status, json };
  } finally {
    clearTimeout(uhr);
  }
}

async function holeSchluessel(k, kid) {
  const frisch = jetzt() - schluessel.geholt < SCHLUESSEL_TTL_MS;
  let treffer = frisch ? schluessel.liste.find((s) => s.kid === kid) : null;
  // unbekannte kid: höchstens einmal je Minute neu holen (Microsoft tauscht Schlüssel regelmäßig)
  if (!treffer && jetzt() - schluessel.geholt > 60 * 1000) {
    const r = await holeJson(k.keys, {});
    if (!r.ok || !r.json || !Array.isArray(r.json.keys)) throw new SsoFehler('Microsoft ist gerade nicht erreichbar. Bitte später erneut versuchen.', `Schlüsselabruf fehlgeschlagen (HTTP ${r.status})`);
    schluessel = { geholt: jetzt(), liste: r.json.keys.filter((s) => s && s.kty === 'RSA' && s.kid && (!s.use || s.use === 'sig')) };
    treffer = schluessel.liste.find((s) => s.kid === kid);
  }
  if (!treffer) throw new SsoFehler('Die Anmeldung konnte nicht geprüft werden.', `Signaturschlüssel ${String(kid).slice(0, 40)} unbekannt`);
  return crypto.createPublicKey({ key: { kty: 'RSA', n: treffer.n, e: treffer.e }, format: 'jwk' });
}

// Prüft das ID-Token vollständig und liefert seine Angaben
async function pruefeIdToken(k, token, nonce) {
  const abgelehnt = (intern) => new SsoFehler('Die Anmeldung konnte nicht geprüft werden.', intern);
  const teile = String(token || '').split('.');
  if (teile.length !== 3) throw abgelehnt('ID-Token hat nicht drei Teile');
  let kopf;
  let c;
  try {
    kopf = JSON.parse(Buffer.from(teile[0], 'base64url').toString('utf8'));
    c = JSON.parse(Buffer.from(teile[1], 'base64url').toString('utf8'));
  } catch {
    throw abgelehnt('ID-Token nicht lesbar');
  }
  if (!kopf || kopf.alg !== 'RS256' || !kopf.kid) throw abgelehnt(`unerwartetes Signaturverfahren ${String(kopf && kopf.alg).slice(0, 20)}`);
  const key = await holeSchluessel(k, kopf.kid);
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${teile[0]}.${teile[1]}`), key, Buffer.from(teile[2], 'base64url'));
  if (!ok) throw abgelehnt('Signatur des ID-Tokens ungültig');
  const sek = Math.floor(jetzt() / 1000);
  if (!c || typeof c !== 'object') throw abgelehnt('ID-Token ohne Inhalt');
  if (c.iss !== k.aussteller) throw abgelehnt(`falscher Aussteller ${String(c.iss).slice(0, 80)}`);
  if (String(c.tid || '').toLowerCase() !== k.tenant) throw abgelehnt(`fremder Mandant ${String(c.tid).slice(0, 40)}`);
  if (String(c.aud || '').toLowerCase() !== k.client) throw abgelehnt('ID-Token ist für eine andere Anwendung ausgestellt');
  if (typeof c.exp !== 'number' || sek > c.exp + UHR_TOLERANZ_S) throw abgelehnt('ID-Token abgelaufen');
  if (typeof c.nbf === 'number' && sek < c.nbf - UHR_TOLERANZ_S) throw abgelehnt('ID-Token noch nicht gültig');
  if (!c.nonce || c.nonce !== nonce) throw abgelehnt('Nonce passt nicht');
  return c;
}

function benutzerAus(c) {
  const name = String(c.preferred_username || c.upn || c.email || '').trim().toLowerCase();
  if (!name || !c.oid) throw new SsoFehler('Die Anmeldung konnte nicht geprüft werden.', 'ID-Token ohne Benutzername oder Objekt-ID');
  const rollen = Array.isArray(c.roles) ? c.roles.map(String) : [];
  const schreiben = rollen.includes(ROLLE_SCHREIBEN);
  if (!schreiben && !rollen.includes(ROLLE_LESEN)) {
    throw new SsoFehler(`Das Konto ${name} ist nicht freigeschaltet. Bitte an die IT wenden.`, `keine Rolle für ${name} (${rollen.join(', ') || 'ohne Rollen'})`);
  }
  return { username: name, name: String(c.name || name), write: schreiben, sso: true, oid: String(c.oid) };
}

// Rückkehr von Microsoft: liefert { user, resume } oder wirft SsoFehler. erwarteterState = aus der Browser-Sitzung.
async function beendeAnmeldung({ state, code, fehler, erwarteterState }) {
  const k = konfig();
  if (!k) throw new SsoFehler('Die Anmeldung über Microsoft ist nicht eingerichtet.');
  aufraeumen();
  const eintrag = typeof state === 'string' ? offen.get(state) : null;
  if (eintrag) offen.delete(state); // Einmalgebrauch
  if (!eintrag || !erwarteterState || state !== erwarteterState) {
    throw new SsoFehler('Die Anmeldung ist abgelaufen oder gehört zu einem anderen Browser. Bitte den Connector in Claude erneut verbinden.', 'state unbekannt oder passt nicht zur Sitzung');
  }
  if (fehler || !code) {
    const e = new SsoFehler('Die Anmeldung bei Microsoft wurde abgebrochen oder abgelehnt.', `Microsoft meldet ${String(fehler || 'keinen Code').slice(0, 80)}`);
    e.resume = eintrag.resume;
    throw e;
  }
  try {
    const r = await holeJson(k.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: k.client, client_secret: k.secret, grant_type: 'authorization_code', code: String(code), redirect_uri: k.callback, code_verifier: eintrag.verifier,
      }).toString(),
    });
    if (!r.ok || !r.json || !r.json.id_token) {
      throw new SsoFehler('Die Anmeldung bei Microsoft ist fehlgeschlagen. Bitte erneut versuchen.', `Token-Endpunkt HTTP ${r.status} ${String(r.json && r.json.error).slice(0, 60)}`);
    }
    const c = await pruefeIdToken(k, r.json.id_token, eintrag.nonce);
    return { user: benutzerAus(c), resume: eintrag.resume };
  } catch (e) {
    const f = e instanceof SsoFehler ? e : new SsoFehler('Microsoft ist gerade nicht erreichbar. Bitte später erneut versuchen.', `Abruf fehlgeschlagen: ${String(e && e.message).slice(0, 120)}`);
    f.resume = eintrag.resume;
    throw f;
  }
}

module.exports = {
  aktiv, notzugang, passwortErlaubt, starteAnmeldung, beendeAnmeldung, SsoFehler, ROLLE_SCHREIBEN, ROLLE_LESEN,
  _test: {
    konfig, pruefeIdToken, benutzerAus, offen,
    setzeHolen(fn) {
      holen = fn || ((...a) => fetch(...a));
    },
    setzeUhr(fn) {
      jetzt = fn || (() => Date.now());
    },
    reset() {
      offen.clear();
      schluessel = { geholt: 0, liste: [] };
    },
  },
};
