const { XMLParser } = require('fast-xml-parser');

const BASE_URL = String(process.env.WINMAX_BASE_URL || '').replace(/\/+$/, '');
const USER = process.env.WINMAX_USER;
const PASS = process.env.WINMAX_PASS;

if (!BASE_URL || !USER || !PASS) {
  throw new Error('WINMAX_BASE_URL, WINMAX_USER und WINMAX_PASS müssen gesetzt sein (.env)');
}

function basicAuth(user, pass) {
  return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

const authHeader = basicAuth(USER, PASS);

// Schreibzugang (Artikelpflege): eigener WinMAX-Benutzer, damit Änderungen im WinMAX-Protokoll erkennbar sind.
const WRITE_USER = process.env.WINMAX_WRITE_USER;
const WRITE_PASS = process.env.WINMAX_WRITE_PASS;
const writeAuthHeader = WRITE_USER && WRITE_PASS ? basicAuth(WRITE_USER, WRITE_PASS) : null;

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: true,
});

// Bremse für WinMAX (der WinMAX-Server bedient gleichzeitig den laufenden Betrieb): höchstens MAX_PARALLEL Anfragen
// dieses Dienstes gleichzeitig, über alle Sitzungen. Weitere warten in einer Schlange.
const MAX_PARALLEL = Math.max(1, Number(process.env.WINMAX_MAX_PARALLEL) || 5);
const WARTE_MAX_MS = 30000;
let laufend = 0;
const warteschlange = [];

function belegen() {
  if (laufend < MAX_PARALLEL) {
    laufend++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const eintrag = {
      weiter: () => {
        clearTimeout(uhr);
        resolve();
      },
    };
    const uhr = setTimeout(() => {
      const i = warteschlange.indexOf(eintrag);
      if (i >= 0) warteschlange.splice(i, 1);
      reject(new Error(`WinMAX ist gerade ausgelastet (mehr als ${MAX_PARALLEL} gleichzeitige Anfragen, ${Math.round(WARTE_MAX_MS / 1000)} s gewartet) – bitte gleich noch einmal versuchen.`));
    }, WARTE_MAX_MS);
    warteschlange.push(eintrag);
  });
}

function freigeben() {
  const naechster = warteschlange.shift();
  if (naechster) naechster.weiter(); // Platz geht direkt an den Nächsten, "laufend" bleibt gleich
  else laufend--;
}

async function mitPlatz(fn) {
  await belegen();
  try {
    return await fn();
  } finally {
    freigeben();
  }
}

function winmaxGet(path) {
  return mitPlatz(async () => {
    const url = `${BASE_URL}${path}`;
    const res = await fetch(url, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`WinMAX-API-Fehler ${res.status} bei ${path}: ${text.slice(0, 500)}`);
    }
    return parser.parse(text);
  });
}

// Ist ein Artikel in WinMAX gerade zum Bearbeiten geöffnet, sperrt WinMAX den Datensatz und die API wartet,
// bis er frei ist (am Testartikel beobachtet). Die Anfrage läuft in WinMAX nach unserem Abbruch weiter
// und kann nachträglich durchgehen – deshalb klare Meldung statt stillem Fehlschlag.
class SperrVerdacht extends Error {}

function xcrRequest(method, path, optionen = {}) {
  return mitPlatz(() => xcrRequestOhneBremse(method, path, optionen));
}

async function xcrRequestOhneBremse(method, path, { body, write = false, timeoutMs = write ? 60000 : 60000 } = {}) {
  const auth = write ? writeAuthHeader : authHeader;
  if (!auth) {
    throw new Error('Schreibzugang nicht eingerichtet: WINMAX_WRITE_USER / WINMAX_WRITE_PASS fehlen in der .env');
  }
  const headers = { Authorization: auth };
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
  let res;
  try {
    res = await fetch(`${BASE_URL}/api/XCALIBUR${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (write && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new SperrVerdacht(`WinMAX antwortet nach ${Math.round(timeoutMs / 1000)} s nicht (normal: unter 1 s). Der Artikel ist sehr wahrscheinlich in WinMAX gerade zum Bearbeiten geöffnet und dadurch gesperrt. RÜCKFRAGE AN DEN BENUTZER: Ist der Artikel in WinMAX (z. B. Artikelstamm P10/03) geöffnet? Bitte dort mit "Abbrechen" schließen – NICHT speichern, sonst überschreibt die Maske die Daten mit ihrem alten Stand. Danach den Artikel neu lesen bzw. eine neue Vorschau erstellen; die Änderung NICHT blind wiederholen (sie kann nachträglich durchgegangen sein).`);
    }
    throw e;
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`WinMAX-API-Fehler ${res.status} bei ${method} ${path}: ${text.slice(0, 500)}`);
  }
  const trimmed = text.trim();
  if (trimmed === '' || trimmed === 'null') return null;
  if (trimmed.startsWith('<')) {
    // Fehler kommen teils als XML (<ERROR>…</ERROR>)
    throw new Error(`WinMAX-API antwortet mit XML bei ${method} ${path}: ${trimmed.slice(0, 500)}`);
  }
  let data;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new Error(`WinMAX-API: keine gültige JSON-Antwort bei ${method} ${path}: ${trimmed.slice(0, 500)}`);
  }
  // Fehler kommen als [{"ERROR": "..."}]
  if (Array.isArray(data) && data.some((e) => e && e.ERROR)) {
    throw new Error(`WinMAX-API meldet Fehler bei ${method} ${path}: ${data.map((e) => e.ERROR).filter(Boolean).join(' | ')}`);
  }
  return data;
}

function encodeSeg(v) {
  return encodeURIComponent(v);
}

// Nummern (Lieferant, Warengruppe, Artikel) gehen in WinMAX teils ungeprüft ins SQL – nur Ziffern zulassen
function pruefeNummer(wert, was, max = 7) {
  const s = String(wert === undefined || wert === null ? '' : wert).trim();
  if (!new RegExp(`^\\d{1,${max}}$`).test(s)) throw new Error(`${was} "${wert}" ist keine gültige Nummer (nur Ziffern)`);
  return s;
}

module.exports = {
  SperrVerdacht,
  hasWriteAccess() {
    return writeAuthHeader !== null;
  },
  getOrderInfo(datum, filiale = '*', verkaeufer = '*') {
    return winmaxGet(`/api/orderinfo/${encodeSeg(filiale)}/${encodeSeg(verkaeufer)}?KVDT=${encodeSeg(datum)}`);
  },
  getOrderStatus(idOrExternNr, useExternNrAsId = false) {
    const suffix = useExternNrAsId ? '/UseExternNrAsId' : '';
    return winmaxGet(`/api/orderstate/${encodeSeg(idOrExternNr)}${suffix}`);
  },
  getArticle(idType, id) {
    if (idType === 'ean') return winmaxGet(`/api/article/${encodeSeg(id)}?EAN`);
    if (idType === 'vbnr') return winmaxGet(`/api/article/${encodeSeg(id)}?VBNR`);
    return winmaxGet(`/api/article/${encodeSeg(id)}`);
  },
  listArticles(changedSince) {
    return winmaxGet(changedSince ? `/api/articles/${encodeSeg(changedSince)}` : '/api/articles');
  },
  getArticleStock(idType, id) {
    if (id === 'ALL') return winmaxGet('/api/articlestock/ALL');
    if (idType === 'ean') return winmaxGet(`/api/articlestock/${encodeSeg(id)}?EAN`);
    if (idType === 'vbnr') return winmaxGet(`/api/articlestock/${encodeSeg(id)}?VBNR`);
    return winmaxGet(`/api/articlestock/${encodeSeg(id)}`);
  },
  listArticleGroups() {
    return winmaxGet('/api/articlegroups');
  },
  listSuppliers() {
    return winmaxGet('/api/suppliers');
  },

  // --- XcalibuR-Schnittstelle (Artikelpflege) ---

  // Ein Artikel mit allen Feldern und Teilen: { "<A1_NR>": { A1_...: "...", TEILE: { "<A2_NR>": {...} }, XCALIBUR_REFERENCES: {} } }
  async xcrArtikel(artikelnr) {
    // Die Nummer setzt WinMAX ungeprüft ins SQL – nur Ziffern (WinMAX-Artikelnummern sind numerisch)
    const nr = pruefeNummer(artikelnr, 'Artikelnummer', 15);
    const data = await xcrRequest('GET', `/ARTIKEL/${encodeSeg(nr)}?DETAIL`, { timeoutMs: 20000 });
    return data && data[nr] ? data[nr] : null;
  },
  // Artikelnummern zu einem Suchbegriff, optional serverseitig gefiltert nach Lieferant/Warengruppe
  async xcrArtikelsuche(begriff, { lieferant, warengruppe } = {}) {
    // Nur Leerzeichen/Punkte hieße bei WinMAX: alle Artikel ("." / ".." fallen in der URL weg)
    if (/^[\s.]*$/.test(String(begriff || ''))) return [];
    const filter = [];
    if (lieferant) filter.push(`LIEFNR=${encodeSeg(pruefeNummer(lieferant, 'Lieferant'))}`);
    if (warengruppe) filter.push(`WGRNR=${encodeSeg(pruefeNummer(warengruppe, 'Warengruppe'))}`);
    const data = await xcrRequest('GET', `/ARTIKELSUCHE/${encodeSeg(begriff)}${filter.length ? `?${filter.join('&')}` : ''}`);
    if (!data) return [];
    return Object.values(data).map((e) => e && e.A1_NR).filter(Boolean);
  },
  // Lesender Aufruf einer XcalibuR-Route (Nachschlagelisten, ?INFO, METADATA …)
  xcrLesen(pfad) {
    return xcrRequest('GET', pfad);
  },
  // Wirksame Konditionen eines Artikels (Rabatte, Skonto, KAA mit Rückgriff auf Lieferant/Standardkalkulation)
  async konditionenArtikel(artikelnr) {
    const nr = pruefeNummer(artikelnr, 'Artikelnummer', 15);
    return mitPlatz(async () => {
      const res = await fetch(`${BASE_URL}/api/KONDITIONEN/ARTIKEL/${encodeSeg(nr)}`, { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(30000) });
      const t = (await res.text()).trim();
      if (!res.ok || !t || t.startsWith('<')) return null;
      const d = JSON.parse(t);
      return Array.isArray(d) && d.length && !d[0].ERROR ? d[0] : null;
    });
  },
  // Artikel mit allen Feldern nach Lieferant und/oder Warengruppe, seitenweise (FIRST/SKIP)
  async xcrArtikelListe(lieferant = '*', warengruppe = '*', anzahl = 25, ab = 0) {
    // WinMAX setzt die Pfadteile ungeprüft ins SQL – nur Nummern oder * zulassen
    const lf = !lieferant || lieferant === '*' ? '*' : pruefeNummer(lieferant, 'Lieferant');
    const wg = !warengruppe || warengruppe === '*' ? '*' : pruefeNummer(warengruppe, 'Warengruppe');
    const n = Math.max(1, Math.min(500, Math.trunc(Number(anzahl)) || 25));
    const s = Math.max(0, Math.trunc(Number(ab)) || 0);
    const data = await xcrRequest('GET', `/ARTIKEL/*/${encodeSeg(lf)}/${encodeSeg(wg)}?DETAIL&LIMIT=${n}_${s}`);
    // WinMAX liefert bei LIMIT=n_m einen Artikel mehr als angefordert
    return data ? Object.values(data).slice(0, n) : [];
  },
  // Teil-Update eines Artikels (nur mitgeschickte Felder), mit dem Schreib-Benutzer
  xcrArtikelAendern(payload) {
    return xcrRequest('PUT', '/ARTIKEL', { body: payload, write: true });
  },
  // Neuanlage: { "INSERT1": { A1_NR: "", A1_LIEFNR: "...", ... } } – WinMAX vergibt die Artikelnummer
  xcrArtikelAnlegen(payload) {
    return xcrRequest('POST', '/ARTIKEL', { body: payload, write: true });
  },

  // --- Artikeldokumente/Bilder: Dokumente/Artikel/<Nr>/[Ordner/]Datei ---
  // Liste als Baum: { Ordner: {...}, 0: { FileName, FileType, FileSize, FileLastmod, Call } }
  xcrDokumente(artikelnr) {
    return xcrRequest('GET', `/ARTIKELDOKUMENTE/${encodeSeg(pruefeNummer(artikelnr, 'Artikelnummer', 15))}`, { timeoutMs: 20000 });
  },
  // datei: { FileName, FileDir, FileContent (Base64) }. Artikelnummer und FileDir gehen im WinMAX-PHP ungeprüft in
  // system("mkdir …"), FileName in fOpen() – deshalb hier hart begrenzt, egal wer aufruft.
  // Kurzer Timeout: Die Datei liegt vor der Datums-/Protokollbuchung auf der Platte, geprüft wird danach per Liste.
  xcrDokumentHochladen(artikelnr, datei) {
    if (!/^\d{1,15}$/.test(String(artikelnr))) throw new Error('Ungültige Artikelnummer für den Upload');
    if (!['', 'WebShop'].includes(datei.FileDir)) throw new Error('Zielordner für den Upload nicht erlaubt');
    if (!/^[A-Za-z0-9ÄÖÜäöüß][A-Za-z0-9ÄÖÜäöüß _.()+-]*$/.test(datei.FileName) || datei.FileName.includes('..')) throw new Error('Dateiname für den Upload nicht erlaubt');
    return xcrRequest('POST', `/ARTIKELDOKUMENTE/${encodeSeg(artikelnr)}`, { body: { DATEI1: datei }, write: true, timeoutMs: 20000 });
  },
  // call: "<Nr>_^_WebShop_^_datei.jpg" (aus der Liste)
  xcrDokumentLoeschen(call) {
    if (!/^\d{1,15}_\^_/.test(call) || call.split('_^_').some((t) => t === '' || t === '.' || t === '..')) throw new Error('Ungültiger Dateiverweis zum Löschen');
    return xcrRequest('DELETE', `/ARTIKELDOKUMENT/${encodeSeg(call)}`, { write: true, timeoutMs: 20000 });
  },
  // Inhalt einer Datei als Buffer (WinMAX liefert den rohen Datenstrom). Fehlt die Datei, kommt teils eine
  // PHP-Warnung mit Status 200 – Aufrufer vergleichen deshalb Größe/Prüfsumme mit der Liste.
  xcrDatei(call, maxBytes = 20 * 1024 * 1024) {
    return mitPlatz(async () => {
      const res = await fetch(`${BASE_URL}/api/XCALIBUR/ARTIKELDOKUMENT/${encodeSeg(call)}`, {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`WinMAX-API-Fehler ${res.status} beim Lesen der Datei ${call}`);
      const laenge = Number(res.headers.get('content-length'));
      if (laenge > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Datei ${call} ist größer als ${Math.round(maxBytes / 1048576)} MB`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error(`Datei ${call} ist größer als ${Math.round(maxBytes / 1048576)} MB`);
      return buf;
    });
  },
  _test: {
    mitPlatz,
    bremse: () => ({ laufend, wartend: warteschlange.length, max: MAX_PARALLEL }),
  },
};
