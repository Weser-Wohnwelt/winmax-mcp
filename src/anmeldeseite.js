// Anmeldeseite des Connectors. Erscheinungsbild per .env anpassbar:
//   ANMELDUNG_LOGO  Pfad zu einer PNG/JPG/SVG-Datei (wird beim Start eingebettet, keine fremden Quellen)
//   ANMELDUNG_FARBE Hausfarbe für Kopfzeile und Fokusrahmen (z. B. #1f4e79)
//   ANMELDUNG_TITEL Text in der Kopfzeile, wenn kein Logo gesetzt ist (Standard: leer = nur „Anmeldung“)
// Bewusst ohne Hinweis, wofür die Anmeldung ist. Keine Skripte, keine Schriften von außen.
const fs = require("fs");
const path = require("path");

function ladeLogo(datei) {
  if (!datei) return "";
  const typ = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml" }[path.extname(datei).toLowerCase()];
  if (!typ) throw new Error("ANMELDUNG_LOGO: nur .png, .jpg oder .svg");
  return `data:${typ};base64,${fs.readFileSync(datei).toString("base64")}`;
}
const LOGO = ladeLogo(process.env.ANMELDUNG_LOGO);
const FARBE = /^#[0-9a-f]{3,8}$/i.test(process.env.ANMELDUNG_FARBE || "") ? process.env.ANMELDUNG_FARBE : "#3d5a73";
const TITEL = String(process.env.ANMELDUNG_TITEL || "").trim();

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}

const STIL = `
  :root { --orange: ${FARBE}; --grund: #f3f1ee; --karte: #ffffff; --text: #2b2b2b; --leise: #6b6b6b; --linie: #dedad5; --feld: #ffffff; --fehler-bg: #fdecea; --fehler: #9b1c13; }
  @media (prefers-color-scheme: dark) {
    :root { --grund: #1b1a19; --karte: #262524; --text: #f0eeeb; --leise: #a9a5a0; --linie: #3b3937; --feld: #1f1e1d; --fehler-bg: #3a1d1a; --fehler: #ffb4ab; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; background: var(--grund); color: var(--text);
    font-family: "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif; font-size: 16px; line-height: 1.45; }
  main { width: 100%; max-width: 400px; background: var(--karte); border-radius: 14px; overflow: hidden; box-shadow: 0 1px 2px rgba(0,0,0,.06), 0 12px 32px rgba(0,0,0,.10); }
  header { background: var(--orange); padding: 30px 32px 26px; text-align: center; color: #fff; font-size: 1.4rem; font-weight: 600; }
  header img { width: 220px; max-width: 100%; height: auto; display: block; margin: 0 auto; }
  section { padding: 28px 32px 30px; }
  h1 { margin: 0 0 20px; font-size: 1.3rem; font-weight: 600; letter-spacing: -0.01em; }
  .unter { margin: 0 0 22px; color: var(--leise); font-size: 0.94rem; }
  .fehler { margin: 0 0 18px; padding: 11px 14px; border-radius: 8px; background: var(--fehler-bg); color: var(--fehler); font-size: 0.94rem; }
  button { font: inherit; cursor: pointer; }
  .ms { width: 100%; display: flex; align-items: center; justify-content: center; gap: 12px; padding: 11px 14px; border: 1px solid #8c8c8c; border-radius: 6px;
    background: #ffffff; color: #3c3c3c; font-weight: 600; font-size: 0.97rem; }
  .ms:hover { background: #f5f5f5; }
  .ms:focus-visible, .weiter:focus-visible, input:focus-visible, summary:focus-visible { outline: 3px solid var(--orange); outline-offset: 2px; }
  .ms svg { width: 20px; height: 20px; flex: none; }
  .hinweis { margin: 16px 0 0; color: var(--leise); font-size: 0.86rem; }
  details { margin-top: 24px; border-top: 1px solid var(--linie); padding-top: 16px; }
  summary { color: var(--leise); font-size: 0.9rem; cursor: pointer; }
  details form, form.allein { margin-top: 14px; }
  label { display: block; margin: 0 0 4px; font-size: 0.86rem; color: var(--leise); }
  input[type=text], input[type=password] { width: 100%; margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--linie); border-radius: 6px; background: var(--feld); color: var(--text); font: inherit; }
  .weiter { width: 100%; padding: 11px 14px; border: 0; border-radius: 6px; background: var(--text); color: var(--karte); font-weight: 600; }
  footer { padding: 14px 32px 18px; border-top: 1px solid var(--linie); color: var(--leise); font-size: 0.8rem; text-align: center; }
`;

const MS_LOGO = '<svg viewBox="0 0 21 21" aria-hidden="true"><rect x="1" y="1" width="9" height="9" fill="#f25022"/><rect x="11" y="1" width="9" height="9" fill="#7fba00"/><rect x="1" y="11" width="9" height="9" fill="#00a4ef"/><rect x="11" y="11" width="9" height="9" fill="#ffb900"/></svg>';

// optionen: { sso: Microsoft-Anmeldung aktiv, passwort: Passwort-Formular zeigen }
function anmeldeseite(resumeQuery, fehler, { sso = false, passwort = true } = {}) {
  const resume = `<input type="hidden" name="resume" value="${escapeHtml(resumeQuery)}">`;
  const formular = (fokus) => `<form method="POST" action="/do-login"${sso ? "" : ' class="allein"'}>
      ${resume}
      <label for="u">Benutzername</label>
      <input id="u" type="text" name="username" autocomplete="username" required${fokus ? " autofocus" : ""}>
      <label for="p">Passwort</label>
      <input id="p" type="password" name="password" autocomplete="current-password" required>
      <button class="weiter" type="submit">Anmelden</button>
    </form>`;
  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Anmeldung</title>
<style>${STIL}</style></head>
<body>
<main>
  ${LOGO ? `<header><img src="${LOGO}" alt="" width="220"></header>` : TITEL ? `<header>${escapeHtml(TITEL)}</header>` : ""}
  <section>
    <h1>Anmeldung</h1>
    ${fehler ? `<p class="fehler" role="alert">${escapeHtml(fehler)}</p>` : ""}
    ${sso ? `<form method="POST" action="/sso/start">
      ${resume}
      <button class="ms" type="submit" autofocus>${MS_LOGO}<span>Mit Microsoft-Konto anmelden</span></button>
    </form>` : ""}
    ${sso && passwort ? `<details><summary>Andere Anmeldung</summary>${formular(false)}</details>` : ""}
    ${!sso && passwort ? formular(true) : ""}
  </section>
</main>
</body></html>`;
}

module.exports = { anmeldeseite, escapeHtml };
