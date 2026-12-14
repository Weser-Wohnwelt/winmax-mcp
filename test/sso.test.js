// Tests für die Anmeldung über Microsoft 365 (src/sso.js) und ihre Einbindung in oauthProvider.js.
// Microsoft wird nachgebildet: eigener RSA-Schlüssel, eigener Token- und Schlüssel-Endpunkt (kein Netz).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sso-'));
process.env.OAUTH_DATA_DIR = tmp;
process.env.PUBLIC_URL = 'https://mcp.example.test';
process.env.SESSION_SECRET = 'test-sitzung';
process.env.AUTH_USERS_JSON = JSON.stringify([{ username: 'artikelpflege', password: 'test-passwort', write: true }]);
const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const setzeSso = (an) => {
  for (const [k, v] of Object.entries({ SSO_TENANT_ID: TENANT, SSO_CLIENT_ID: CLIENT, SSO_CLIENT_SECRET: 'geheim-nur-im-test' })) {
    if (an) process.env[k] = v;
    else delete process.env[k];
  }
};
setzeSso(false);
delete process.env.NOTZUGANG;

const sso = require('../src/sso');
const op = require('../src/oauthProvider');
const t = sso._test;

let ok = 0;
async function check(name, fn) {
  try {
    await fn();
    ok++;
  } catch (e) {
    console.error(`FEHLER ${name}: ${e.stack || e.message}`);
    process.exitCode = 1;
  }
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const fremd = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'schluessel-1', use: 'sig' };
let jetzt = Date.parse('2026-11-19T10:00:00Z');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims, { key = privateKey, kid = 'schluessel-1', alg = 'RS256' } = {}) {
  const kopf = b64({ alg, kid, typ: 'JWT' });
  const inhalt = b64(claims);
  const sig = alg === 'none' ? '' : crypto.sign('RSA-SHA256', Buffer.from(`${kopf}.${inhalt}`), key).toString('base64url');
  return `${kopf}.${inhalt}.${sig}`;
}
const basis = (nonce, mehr = {}) => ({
  iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, aud: CLIENT, exp: Math.floor(jetzt / 1000) + 3600, nbf: Math.floor(jetzt / 1000) - 60,
  nonce, oid: '99999999-0000-0000-0000-000000000001', preferred_username: 'Erika.Muster@Example.test', name: 'Erika Muster', roles: ['winmax.schreiben'], ...mehr,
});

// Nachgebildetes Microsoft: merkt sich Aufrufe, liefert das vorbereitete ID-Token
const ms = { aufrufe: [], idToken: null, tokenStatus: 200, keysStatus: 200 };
t.setzeHolen(async (url, opt = {}) => {
  ms.aufrufe.push({ url: String(url), body: opt.body ? Object.fromEntries(new URLSearchParams(opt.body)) : null });
  const antwort = (status, json) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) });
  if (String(url).endsWith('/discovery/v2.0/keys')) return antwort(ms.keysStatus, { keys: [jwk] });
  if (String(url).endsWith('/oauth2/v2.0/token')) return ms.tokenStatus === 200 ? antwort(200, { id_token: ms.idToken }) : antwort(ms.tokenStatus, { error: 'invalid_grant' });
  throw new Error(`unerwarteter Abruf ${url}`);
});
t.setzeUhr(() => jetzt);

// Eine Anmeldung durchspielen: Start, „Microsoft“ stellt das Token aus, Rückkehr
async function anmelden(claimsMehr = {}, optionen = {}) {
  const { url, state } = sso.starteAnmeldung('client_id=abc&state=xyz');
  const q = new URL(url).searchParams;
  ms.idToken = optionen.token ? optionen.token(q.get('nonce')) : token(basis(q.get('nonce'), claimsMehr), optionen.signatur);
  return sso.beendeAnmeldung({ state, code: 'code-von-microsoft', fehler: optionen.fehler || '', erwarteterState: optionen.erwarteterState === undefined ? state : optionen.erwarteterState });
}

(async () => {
  await check('ohne Konfiguration: SSO aus, Passwort-Formular wie bisher', () => {
    setzeSso(false);
    assert.strictEqual(sso.aktiv(), false);
    assert.strictEqual(sso.passwortErlaubt(), true);
    const seite = op.renderLoginPage('a=b');
    assert.ok(/action="\/do-login"/.test(seite) && !/sso\/start/.test(seite));
    assert.ok(op.getUser('artikelpflege'));
    assert.throws(() => sso.starteAnmeldung(''), /nicht eingerichtet/);
    process.env.SSO_TENANT_ID = 'kein-guid';
    process.env.SSO_CLIENT_ID = CLIENT;
    process.env.SSO_CLIENT_SECRET = 'x';
    assert.throws(() => sso.aktiv(), /GUIDs/);
  });

  await check('mit SSO: nur der Microsoft-Knopf; Passwort nur mit NOTZUGANG=1', () => {
    setzeSso(true);
    assert.strictEqual(sso.aktiv(), true);
    assert.strictEqual(sso.passwortErlaubt(), false);
    let seite = op.renderLoginPage('a=b&c="d"');
    assert.ok(/action="\/sso\/start"/.test(seite) && !/do-login/.test(seite) && !/type="password"/.test(seite));
    assert.ok(seite.includes('value="a=b&amp;c=&quot;d&quot;"'));
    assert.ok(!/winmax|connector|claude|mcp/i.test(seite.replace(/data:image[^"]+/, '')), 'die Seite verrät nicht, wofür die Anmeldung ist');
    assert.strictEqual(op.getUser('artikelpflege'), undefined, 'lokales Login gilt ohne Notzugang nicht');
    process.env.NOTZUGANG = '1';
    seite = op.renderLoginPage('a=b');
    assert.ok(/sso\/start/.test(seite) && /do-login/.test(seite) && /Andere Anmeldung/.test(seite));
    assert.ok(op.getUser('artikelpflege'));
    delete process.env.NOTZUGANG;
  });

  await check('Start: Weiterleitung zu Microsoft mit PKCE, state und nonce', () => {
    t.reset();
    const { url, state } = sso.starteAnmeldung('client_id=abc');
    const u = new URL(url);
    assert.strictEqual(`${u.origin}${u.pathname}`, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
    const q = u.searchParams;
    assert.deepStrictEqual([q.get('client_id'), q.get('response_type'), q.get('redirect_uri'), q.get('scope'), q.get('code_challenge_method'), q.get('state')],
      [CLIENT, 'code', 'https://mcp.example.test/sso/callback', 'openid profile email', 'S256', state]);
    const e = t.offen.get(state);
    assert.strictEqual(q.get('code_challenge'), crypto.createHash('sha256').update(e.verifier).digest('base64url'));
    assert.strictEqual(q.get('nonce'), e.nonce);
    assert.ok(!url.includes('geheim-nur-im-test'), 'das Geheimnis der App steht nie in der Weiterleitung');
  });

  await check('Rückkehr: gültiges Token -> Benutzer mit Rolle; Code-Tausch mit Geheimnis und Verifier', async () => {
    t.reset();
    ms.aufrufe.length = 0;
    const r = await anmelden();
    assert.deepStrictEqual(r.user, { username: 'erika.muster@example.test', name: 'Erika Muster', write: true, sso: true, oid: '99999999-0000-0000-0000-000000000001' });
    assert.strictEqual(r.resume, 'client_id=abc&state=xyz');
    const tausch = ms.aufrufe.find((a) => a.url.endsWith('/token'));
    assert.deepStrictEqual([tausch.body.grant_type, tausch.body.code, tausch.body.client_id, tausch.body.client_secret, tausch.body.redirect_uri], ['authorization_code', 'code-von-microsoft', CLIENT, 'geheim-nur-im-test', 'https://mcp.example.test/sso/callback']);
    assert.ok(tausch.body.code_verifier.length >= 43);
    assert.strictEqual(t.offen.size, 0, 'state ist verbraucht');
    // nur Leserolle
    assert.strictEqual((await anmelden({ roles: ['winmax.lesen'] })).user.write, false);
    // Schlüssel werden zwischengespeichert
    assert.strictEqual(ms.aufrufe.filter((a) => a.url.endsWith('/keys')).length, 1);
  });

  await check('Rückkehr: abgelehnt bei fehlender Rolle, falschem Mandanten, Empfänger, Aussteller, Nonce, Ablauf, Signatur', async () => {
    t.reset();
    const abgelehnt = async (lauf, intern, meldung = /nicht geprüft werden/) => {
      await assert.rejects(lauf, (e) => e instanceof sso.SsoFehler && meldung.test(e.message) && intern.test(e.intern) && e.resume === 'client_id=abc&state=xyz', String(intern));
    };
    await abgelehnt(anmelden({ roles: [] }), /keine Rolle für erika\.muster@example\.test/, /nicht freigeschaltet/);
    await abgelehnt(anmelden({ roles: undefined }), /keine Rolle/, /nicht freigeschaltet/);
    await abgelehnt(anmelden({ roles: ['Global Administrator'] }), /keine Rolle/, /nicht freigeschaltet/);
    await abgelehnt(anmelden({ tid: '00000000-0000-0000-0000-000000000000' }), /fremder Mandant/);
    await abgelehnt(anmelden({ aud: '00000000-0000-0000-0000-000000000000' }), /andere Anwendung/);
    await abgelehnt(anmelden({ iss: 'https://login.microsoftonline.com/common/v2.0' }), /falscher Aussteller/);
    await abgelehnt(anmelden({ nonce: 'fremd' }), /Nonce/);
    await abgelehnt(anmelden({ exp: Math.floor(jetzt / 1000) - 3600 }), /abgelaufen/);
    await abgelehnt(anmelden({ nbf: Math.floor(jetzt / 1000) + 3600 }), /noch nicht gültig/);
    await abgelehnt(anmelden({ oid: undefined }), /ohne Benutzername oder Objekt-ID/);
    await abgelehnt(anmelden({}, { signatur: { key: fremd.privateKey } }), /Signatur des ID-Tokens ungültig/);
    await abgelehnt(anmelden({}, { signatur: { alg: 'none' } }), /unerwartetes Signaturverfahren none/);
    await abgelehnt(anmelden({}, { signatur: { kid: 'unbekannt' } }), /Signaturschlüssel unbekannt/);
    await abgelehnt(anmelden({}, { token: () => 'kein.token' }), /nicht drei Teile/);
    // nachträglich veränderter Inhalt (Rolle hineingeschrieben)
    await abgelehnt(anmelden({}, { token: (nonce) => { const [k, , s] = token(basis(nonce, { roles: [] })).split('.'); return `${k}.${b64(basis(nonce))}.${s}`; } }), /Signatur des ID-Tokens ungültig/);
  });

  await check('Rückkehr: state muss zur Browser-Sitzung passen und gilt nur einmal; Abbruch bei Microsoft', async () => {
    t.reset();
    const fremderBrowser = (e) => e instanceof sso.SsoFehler && /abgelaufen oder gehört zu einem anderen Browser/.test(e.message);
    await assert.rejects(anmelden({}, { erwarteterState: 'anderer-state' }), fremderBrowser);
    await assert.rejects(anmelden({}, { erwarteterState: '' }), fremderBrowser);
    await assert.rejects(sso.beendeAnmeldung({ state: 'gibt-es-nicht', code: 'x', erwarteterState: 'gibt-es-nicht' }), fremderBrowser);
    // zweiter Versuch mit demselben state
    const { state } = sso.starteAnmeldung('r=1');
    ms.idToken = token(basis(t.offen.get(state).nonce));
    await sso.beendeAnmeldung({ state, code: 'c', erwarteterState: state });
    await assert.rejects(sso.beendeAnmeldung({ state, code: 'c', erwarteterState: state }), fremderBrowser);
    // nach 10 Minuten abgelaufen
    const spaet = sso.starteAnmeldung('r=2');
    jetzt += 11 * 60 * 1000;
    await assert.rejects(sso.beendeAnmeldung({ state: spaet.state, code: 'c', erwarteterState: spaet.state }), fremderBrowser);
    // Benutzer bricht bei Microsoft ab
    await assert.rejects(anmelden({}, { fehler: 'access_denied' }), (e) => /abgebrochen oder abgelehnt/.test(e.message) && /access_denied/.test(e.intern));
    // Token-Endpunkt lehnt ab / Microsoft nicht erreichbar
    ms.tokenStatus = 400;
    await assert.rejects(anmelden(), (e) => /fehlgeschlagen/.test(e.message) && /HTTP 400 invalid_grant/.test(e.intern) && !/geheim-nur-im-test/.test(e.intern));
    ms.tokenStatus = 200;
    t.reset();
    ms.keysStatus = 503;
    await assert.rejects(anmelden(), (e) => /nicht erreichbar/.test(e.message));
    ms.keysStatus = 200;
  });

  await check('Tokens: SSO-Anmeldung endet nach der festen Frist, entzogener Benutzer bekommt kein neues Token', async () => {
    t.reset();
    const { user } = await anmelden();
    op.merkeSsoBenutzer(user);
    assert.strictEqual(op.getUser('erika.muster@example.test').write, true);
    const client = { client_id: 'c1' };
    const session = { userId: user.username, loginAt: Date.now() };
    let ziel = null;
    await op.provider.authorize(client, { redirectUri: 'https://claude.ai/api/mcp/auth_callback', codeChallenge: 'x', scopes: ['winmax'] }, { req: { session }, redirect: (u) => { ziel = u; }, status: () => ({ send: () => { throw new Error('Anmeldeseite statt Code'); } }) });
    const code = new URL(ziel).searchParams.get('code');
    const erst = await op.provider.exchangeAuthorizationCode(client, code);
    assert.strictEqual((await op.provider.verifyAccessToken(erst.access_token)).extra.userId, 'erika.muster@example.test');
    const zweit = await op.provider.exchangeRefreshToken(client, erst.refresh_token);
    assert.ok(zweit.access_token && zweit.expires_in <= 3600);
    // nach Ablauf der Frist: kein neues Token mehr
    const echt = Date.now;
    Date.now = () => echt() + op.SSO_SITZUNG_MS + 1000;
    try {
      await assert.rejects(op.provider.exchangeRefreshToken(client, zweit.refresh_token), /Anmeldung abgelaufen/);
    } finally {
      Date.now = echt;
    }
    assert.strictEqual(op.SSO_SITZUNG_MS, 7 * 24 * 60 * 60 * 1000);
  });

  sso._test.setzeHolen(null);
  sso._test.setzeUhr(null);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${ok} Tests ok`);
})().catch((e) => { console.error('FEHLER', e.stack || e.message); process.exitCode = 1; });
