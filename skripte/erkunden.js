// Liest einmalig die Nachschlage-Routen der WinMAX-API (nur GET) und zeigt Umfang und Beispiele.
// Aufruf im Projektordner: node skripte/erkunden.js
require('dotenv').config();

const BASE = process.env.WINMAX_BASE_URL;
const AUTH = 'Basic ' + Buffer.from(`${process.env.WINMAX_USER}:${process.env.WINMAX_PASS}`).toString('base64');

async function hole(pfad) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api${pfad}`, { headers: { Authorization: AUTH }, signal: AbortSignal.timeout(60000) });
  const text = await res.text();
  let daten = null;
  try { daten = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: res.status, ms: Date.now() - t0, bytes: text.length, daten, text };
}

function kurz(v, n = 700) {
  const s = JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)} …` : s;
}

(async () => {
  for (const p of ['/XCALIBUR/PREISTEXTE', '/XCALIBUR/STEUER', '/XCALIBUR/PREISSCHILDER', '/XCALIBUR/FILIALEN', '/XCALIBUR/ARTIKELKENNZEICHEN',
    '/XCALIBUR/TEILEMERKER', '/XCALIBUR/MONTAGEART', '/XCALIBUR/LIEFERANTEN/9999?DETAIL', '/KONDITIONEN/ARTIKEL/50000009',
    '/XCALIBUR/FILIALARTIKEL/50000009', '/XCALIBUR/FILIALARTIKEL?INFO']) {
    const r = await hole(p);
    console.log(`\n### ${p}  [${r.status}, ${r.ms} ms, ${r.bytes} B]\n${r.daten !== null ? kurz(r.daten, 1500) : r.text.slice(0, 300)}`);
  }

  const info = await hole('/XCALIBUR/ARTIKEL?INFO');
  const felder = info.daten ? Object.values(info.daten) : [];
  console.log(`\n### /XCALIBUR/ARTIKEL?INFO  [${info.status}, ${info.ms} ms, ${info.bytes} B] ${felder.length} Felder`);
  const nachTabelle = {};
  for (const f of felder) nachTabelle[f.Relation] = (nachTabelle[f.Relation] || 0) + 1;
  console.log('je Tabelle:', JSON.stringify(nachTabelle));
  console.log('Schlüssel eines Eintrags:', felder[0] && Object.keys(felder[0]).join(', '));
  for (const name of ['A1_BEZEICHNUNG', 'A1_VKP1', 'A1_NEKP', 'A1_TPR1', 'A1_BST', 'A1_MWST', 'A1_LAYOUT', 'A1_RAB1', 'A1_LIEFNR', 'A1_NR', 'A2_KZ', 'A31_VKP1', 'A31_FIL']) {
    const f = felder.find((x) => x.Name === name);
    console.log(`${name}: ${f ? kurz(f, 600) : 'fehlt'}`);
  }
  const ae = felder.filter((f) => /^AE_/.test(f.Name)).map((f) => f.Name);
  console.log('AE-Felder:', ae.join(', ') || 'keine');
  console.log('nicht änderbar:', felder.filter((f) => String(f.Changeable).toLowerCase() === 'false' || f.Changeable === false || f.Changeable === 0 || f.Changeable === '0').map((f) => f.Name).join(', '));
  console.log('Pflicht:', felder.filter((f) => f.Mandatory === true || f.Mandatory === 1 || String(f.Mandatory).toLowerCase() === 'true' || f.Mandatory === '1').map((f) => f.Name).join(', '));
  console.log('mit Formel:', felder.filter((f) => f.ValueFormula).map((f) => `${f.Name}=${f.ValueFormula}`).join(' | '));
  console.log('mit Lieferantenvorgabe:', felder.filter((f) => f.SupplierDefaultField).map((f) => `${f.Name}<-${f.SupplierDefaultField}`).join(', '));
  console.log('Lookups:', [...new Set(felder.filter((f) => f.LookupValueCall).map((f) => `${f.Name}->${f.LookupValueCall}`))].join(', '));

  const meta = await hole('/XCALIBUR/METADATA');
  const m = Array.isArray(meta.daten) ? meta.daten : [];
  console.log(`\n### /XCALIBUR/METADATA  [${meta.status}, ${meta.ms} ms, ${meta.bytes} B] ${m.length} Einträge`);
  for (const n of ['A1_BEZEICHNUNG', 'A1_MODELL', 'A1_AUS1', 'A1_LIEFART', 'A1_VKP1', 'A1_ZEIT', 'A2_MODELL']) {
    const e = m.find((x) => String(x.FIELD_NAME).trim() === n);
    console.log(`${n}: ${e ? kurz(e, 400) : 'fehlt'}`);
  }

  for (const feld of ['AE_FARBE', 'AE_MATERIAL']) {
    const r = await hole(`/XCALIBUR/EIGENSCHAFTEN/${feld}`);
    const n = Array.isArray(r.daten) ? r.daten.length : Object.keys(r.daten || {}).length;
    console.log(`\n### EIGENSCHAFTEN/${feld} [${r.status}, ${r.ms} ms] ${n} Werte: ${kurz(r.daten, 400)}`);
  }
})().catch((e) => { console.error('Abbruch:', e.message); process.exit(1); });
