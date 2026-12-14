// Tests der Bild-Hilfsfunktionen (ohne WinMAX- und Netzzugriff). Aufruf: node test/bildTools.test.js
process.env.WINMAX_USER = process.env.WINMAX_USER || 'test';
process.env.WINMAX_PASS = process.env.WINMAX_PASS || 'test';
const assert = require('assert');
const { _test: t } = require('../src/bildTools');

let ok = 0;
function check(name, fn) {
  try { fn(); ok++; } catch (e) { console.error(`FEHLER ${name}: ${e.message}`); process.exitCode = 1; }
}

// Rollen im Dateinamen (Schreibweise wie WinMAX)
check('zerlegen ohne Rolle', () => assert.deepStrictEqual(t.zerlegeName('Testartikel.jpg'), { rollen: [], rest: 'Testartikel.jpg' }));
check('zerlegen Kette', () => assert.deepStrictEqual(t.zerlegeName('Energielabel_Preisschildbild_Hauptbild_x.jpg'), { rollen: ['energielabel', 'preisschildbild', 'hauptbild'], rest: 'x.jpg' }));
check('Rolle vorangestellt', () => assert.strictEqual(t.mitRolle('Hauptbild_x.jpg', 'preisschildbild'), 'Preisschildbild_Hauptbild_x.jpg'));
check('Rolle schon da', () => assert.strictEqual(t.mitRolle('Hauptbild_x.jpg', 'hauptbild'), 'Hauptbild_x.jpg'));
check('Rolle entfernen aus Kette', () => assert.strictEqual(t.ohneRollen('Preisschildbild_Hauptbild_x.jpg', ['hauptbild']), 'Preisschildbild_x.jpg'));
check('alle Rollen entfernen', () => assert.strictEqual(t.ohneRollen('Preisschildbild_Hauptbild_x.jpg', ['hauptbild', 'preisschildbild']), 'x.jpg'));
check('Hauptbild ohne Rest ist kein Präfix', () => assert.deepStrictEqual(t.zerlegeName('Hauptbild_').rollen, []));

// Dateinamen
check('Basis Umlaute', () => assert.strictEqual(t.dateiBasis('Wohnwand Größe Süd 50000001'), 'Wohnwand-Groesse-Sued-50000001'));
check('Basis entfernt Rolle und Endung', () => assert.strictEqual(t.dateiBasis('Hauptbild_Sofa rot.JPG'), 'Sofa-rot'));
check('Basis entfernt Pfade/Sonderzeichen', () => assert.strictEqual(t.dateiBasis('../../etc/passwd; rm -rf'), 'etc-passwd-rm-rf'));
check('Basis leer', () => assert.strictEqual(t.dateiBasis('...'), ''));
check('Basis Länge', () => assert.ok(t.dateiBasis('a'.repeat(200)).length <= 80));
const doks = [
  { ordner: 'WebShop', datei: 'Hauptbild_Sofa.jpg', pfad: 'WebShop/Hauptbild_Sofa.jpg', typ: 'image/jpeg', groesse: 10, geaendert: 1, call: '1_^_WebShop_^_Hauptbild_Sofa.jpg' },
  { ordner: 'WebShop', datei: 'Sofa.jpg', pfad: 'WebShop/Sofa.jpg', typ: 'image/jpeg', groesse: 10, geaendert: 1, call: '1_^_WebShop_^_Sofa.jpg' },
  { ordner: '', datei: 'Hauptbild_Alt.jpg', pfad: 'Hauptbild_Alt.jpg', typ: 'image/jpeg', groesse: 10, geaendert: 1, call: '1_^_Hauptbild_Alt.jpg' },
  { ordner: 'WebShop', datei: 'Preisschildbild_Hauptbild_Tisch.png', pfad: 'WebShop/Preisschildbild_Hauptbild_Tisch.png', typ: 'image/png', groesse: 10, geaendert: 1, call: '1_^_WebShop_^_Preisschildbild_Hauptbild_Tisch.png' },
];
check('eindeutig: frei', () => assert.strictEqual(t.eindeutigerName('Neu.jpg', 'WebShop', doks), 'Neu.jpg'));
check('eindeutig: belegt (Groß/Klein egal)', () => assert.strictEqual(t.eindeutigerName('sofa.JPG', 'WebShop', doks), 'sofa-2.JPG'));
check('eindeutig: anderer Ordner frei', () => assert.strictEqual(t.eindeutigerName('Sofa.jpg', '', doks), 'Sofa.jpg'));
check('eindeutig: geplante Namen', () => assert.strictEqual(t.eindeutigerName('Neu.jpg', 'WebShop', doks, new Set(['webshop/neu.jpg'])), 'Neu-2.jpg'));
check('Zielname: Schrägstrich', () => assert.throws(() => t.pruefeZielname('a/b.jpg')));
check('Zielname: Apostroph', () => assert.throws(() => t.pruefeZielname("a'b.jpg")));
check('Zielname: ..', () => assert.throws(() => t.pruefeZielname('a..jpg')));
check('Zielname: ok mit Leerzeichen', () => assert.strictEqual(t.pruefeZielname('Hauptbild_Sofa grau (2).jpg'), 'Hauptbild_Sofa grau (2).jpg'));

// Rollen nur im richtigen Ordner
check('Rolle Hauptbild nur WebShop', () => assert.deepStrictEqual(t.rollenVon(doks[2]), []));
check('Rolle Kette', () => assert.deepStrictEqual(t.rollenVon(doks[3]), ['preisschildbild', 'hauptbild']));

// Baum aus WinMAX
const baum = {
  WebShop: { temp: { 0: { FileName: 'x.png', FileType: 'image/png', FileSize: 5, FileLastmod: 2, Call: 'XCALIBUR/ARTIKELDOKUMENT/50000009_^_WebShop_^_temp_^_x.png' } },
    0: { FileName: 'Hauptbild_a.jpg', FileType: 'image/jpeg', FileSize: 7, FileLastmod: 3, Call: 'XCALIBUR/ARTIKELDOKUMENT/50000009_^_WebShop_^_Hauptbild_a.jpg' } },
  0: { FileName: 'b.pdf', FileType: 'application/pdf', FileSize: 9, FileLastmod: 4, Call: 'XCALIBUR/ARTIKELDOKUMENT/50000009_^_b.pdf' },
  1: { FileName: 'boese.jpg', FileType: 'image/jpeg', FileSize: 1, FileLastmod: 1, Call: 'XCALIBUR/ARTIKELDOKUMENT/12345_^_boese.jpg' },
  2: { FileName: 'x.jpg', FileType: 'image/jpeg', FileSize: 1, FileLastmod: 1, Call: 'XCALIBUR/ARTIKELDOKUMENT/50000009_^_.._^_x.jpg' },
};
const liste = t.dateienAusBaum(baum, '50000009');
check('Baum: Pfade', () => assert.deepStrictEqual(liste.map((d) => d.pfad), ['b.pdf', 'WebShop/Hauptbild_a.jpg', 'WebShop/temp/x.png']));
check('Baum: fremde/ungültige Pfade ignoriert', () => assert.ok(!liste.some((d) => d.datei === 'boese.jpg' || d.call.includes('..'))));
check('Baum: leer', () => assert.deepStrictEqual(t.dateienAusBaum(null, '1'), []));
check('finden per Name', () => assert.strictEqual(t.findeDokument(liste, 'Hauptbild_a.jpg').pfad, 'WebShop/Hauptbild_a.jpg'));
check('finden per Pfad', () => assert.strictEqual(t.findeDokument(liste, 'WebShop/temp/x.png').datei, 'x.png'));
check('finden: fehlt', () => assert.throws(() => t.findeDokument(liste, 'gibtsnicht.jpg'), /nicht gefunden/));

// Bisherige Rolleninhaber
check('bisherige: Rückfrage', () => assert.throws(() => t.planeBisherige(doks, ['hauptbild'], new Set(), undefined, new Set()), /bisherige/));
check('bisherige: Rolle entfernen', () => {
  const s = t.planeBisherige(doks, ['hauptbild'], new Set(), 'rolle_entfernen', new Set());
  assert.deepStrictEqual(s.map((x) => [x.art, x.dok.pfad, x.nach]), [
    ['umbenennen', 'WebShop/Hauptbild_Sofa.jpg', 'Sofa-2.jpg'],
    ['umbenennen', 'WebShop/Preisschildbild_Hauptbild_Tisch.png', 'Preisschildbild_Tisch.png'],
  ]);
});
check('bisherige: löschen verweigert bei weiterer Rolle', () => assert.throws(() => t.planeBisherige(doks, ['hauptbild'], new Set(), 'loeschen', new Set()), /zusätzlich/));
check('bisherige: löschen', () => {
  const s = t.planeBisherige(doks.slice(0, 2), ['hauptbild'], new Set(), 'loeschen', new Set());
  assert.deepStrictEqual(s.map((x) => [x.art, x.dok.pfad]), [['loeschen', 'WebShop/Hauptbild_Sofa.jpg']]);
});
check('bisherige: ausgenommen', () => assert.deepStrictEqual(t.planeBisherige(doks.slice(0, 2), ['hauptbild'], new Set(['WebShop/Hauptbild_Sofa.jpg']), undefined, new Set()), []));
check('bisherige: Nicht-Bild wird nicht gelöscht', () => assert.throws(() => t.planeBisherige(
  [{ ordner: 'WebShop', datei: 'Energielabel_x.pdf', pfad: 'WebShop/Energielabel_x.pdf', typ: 'application/pdf', groesse: 1, geaendert: 1, call: '1_^_WebShop_^_Energielabel_x.pdf' }],
  ['energielabel'], new Set(), 'loeschen', new Set()), /kein Bild/));
check('bisherige: Phasen', () => {
  const s = t.planeBisherige(doks.slice(0, 2), ['hauptbild'], new Set(), 'rolle_entfernen', new Set());
  assert.strictEqual(s[0].phase, 'vorher');
  const l = t.planeBisherige(doks.slice(0, 2), ['hauptbild'], new Set(), 'loeschen', new Set());
  assert.strictEqual(l[0].phase, 'nachher');
});
check('Reihenfolge: entfernen, vergeben, löschen, ohne Rolle', () => {
  const r = t.ordneSchritte([{ n: 'vergabe' }], [{ n: 'loeschen', phase: 'nachher' }, { n: 'entfernen', phase: 'vorher' }], [{ n: 'ohne' }]);
  assert.deepStrictEqual(r.map((x) => x.n), ['entfernen', 'vergabe', 'loeschen', 'ohne']);
});
check('Rollenbefund: doppelt', () => assert.match(t.rollenBefund(doks, [])[0], /2-mal/));
check('Rollenbefund: fehlt', () => assert.match(t.rollenBefund(doks.slice(1, 3), ['hauptbild']).join(' '), /nicht vergeben/));
check('Rollenbefund: ok', () => assert.deepStrictEqual(t.rollenBefund(doks.slice(0, 2), ['hauptbild']), []));
check('Schreibziel: Unterordner gesperrt', () => assert.throws(() => t.pruefeSchreibziel('WebShop/temp', 'a.jpg'), /nicht erlaubt/));
check('Schreibziel: Shell-Zeichen im Ordner', () => assert.throws(() => t.pruefeSchreibziel('a;curl x', 'a.jpg'), /nicht erlaubt/));
check('Schreibziel: Shell-Zeichen im Namen', () => assert.throws(() => t.pruefeSchreibziel('WebShop', 'a;rm.jpg')));
check('Schreibziel: ok', () => assert.doesNotThrow(() => t.pruefeSchreibziel('', 'Hauptbild_Sofa grau.jpg')));
check('Stand der Ablage', () => assert.deepStrictEqual(t.standDerAblage(doks.slice(0, 1)), ['1_^_WebShop_^_Hauptbild_Sofa.jpg|10|1']));

// Adressen
for (const ip of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '100.64.1.1', '192.168.1.1', '172.20.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:5', '224.0.0.1']) {
  check(`gesperrt ${ip}`, () => assert.strictEqual(t.istOeffentlich(ip), false));
}
for (const ip of ['8.8.8.8', '1.1.1.1', '2a00:1450:4001:82b::2004']) {
  check(`öffentlich ${ip}`, () => assert.strictEqual(t.istOeffentlich(ip), true));
}
check('kein Hostname als IP', () => assert.strictEqual(t.istOeffentlich('example.com'), false));
check('URL http', () => assert.throws(() => t.pruefeUrl('http://example.com/a.jpg'), /https/));
check('URL Port', () => assert.throws(() => t.pruefeUrl('https://example.com:8443/a.jpg'), /Port/));
check('URL Zugangsdaten', () => assert.throws(() => t.pruefeUrl('https://a:b@example.com/a.jpg'), /Zugangsdaten/));
check('URL interne IP', () => assert.throws(() => t.pruefeUrl('https://10.0.0.5/a.jpg'), /Intern/));
check('URL IPv6 lokal', () => assert.throws(() => t.pruefeUrl('https://[::1]/a.jpg'), /Intern/));
check('URL localhost', () => assert.throws(() => t.pruefeUrl('https://localhost/a.jpg'), /Intern/));
check('URL .local', () => assert.throws(() => t.pruefeUrl('https://linserver.moebelhaus.local/a.jpg'), /Intern/));
check('URL Dezimal-IP', () => assert.throws(() => t.pruefeUrl('https://167772161/a.jpg'), /Intern/));
check('URL ok', () => assert.strictEqual(t.pruefeUrl(' https://www.example.com/bild.jpg?w=800 ').hostname, 'www.example.com'));

// Bilddaten
function jpg(breite, hoehe, kanaele = 3) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(2 + 2 + 6 + kanaele * 3);
  sof.writeUInt16BE(0xffc0, 0); sof.writeUInt16BE(8 + kanaele * 3, 2); sof[4] = 8;
  sof.writeUInt16BE(hoehe, 5); sof.writeUInt16BE(breite, 7); sof[9] = kanaele;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(100, 0x11), Buffer.from([0xff, 0xd9])]);
}
function png(breite, hoehe) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(breite, 8); ihdr.writeUInt32BE(hoehe, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.alloc(50), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND', 'latin1'), Buffer.alloc(4)]);
}
check('JPG Maße', () => { const i = t.analysiereBild(jpg(1200, 800)); assert.deepStrictEqual([i.typ, i.breite, i.hoehe, i.hinweise.length], ['jpg', 1200, 800, 0]); });
check('JPG klein + CMYK', () => assert.strictEqual(t.analysiereBild(jpg(300, 200, 4)).hinweise.length, 2));
check('JPG abgeschnitten', () => assert.throws(() => t.analysiereBild(jpg(800, 600).subarray(0, 40)), /beschädigt/));
check('PNG Maße', () => { const i = t.analysiereBild(png(1000, 1000)); assert.deepStrictEqual([i.typ, i.breite, i.hoehe], ['png', 1000, 1000]); });
check('WebP abgelehnt', () => assert.throws(() => t.analysiereBild(Buffer.from('RIFF\0\0\0\0WEBPVP8 ' + 'x'.repeat(40), 'latin1')), /WebP/));
check('HTML abgelehnt', () => assert.throws(() => t.analysiereBild(Buffer.from('<!DOCTYPE html><html>…</html>')), /Webseite/));
check('SVG abgelehnt', () => assert.throws(() => t.analysiereBild(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), /SVG/));
check('leer abgelehnt', () => assert.throws(() => t.analysiereBild(Buffer.alloc(0)), /Keine Bilddatei/));
check('zu viele Pixel', () => assert.throws(() => t.analysiereBild(png(9000, 9000)), /zu groß in Pixeln/));
check('zu lange Kante', () => assert.throws(() => t.analysiereBild(jpg(12000, 100)), /zu groß in Pixeln/));
check('URL zu lang', () => assert.throws(() => t.pruefeUrl(`https://example.com/${'a'.repeat(1000)}.jpg`), /zu lang/));
check('URL Punkt am Ende', () => assert.throws(() => t.pruefeUrl('https://localhost./a.jpg'), /Intern/));
check('URL Freigabeliste', () => {
  process.env.BILD_HOSTS = 'hersteller.de';
  try {
    assert.ok(t.pruefeUrl('https://cdn.hersteller.de/a.jpg'));
    assert.throws(() => t.pruefeUrl('https://example.com/a.jpg'), /nicht freigegeben/);
  } finally {
    delete process.env.BILD_HOSTS;
  }
});

// Sperre je Artikel: zweite Ausführung beginnt erst nach der ersten
(async () => {
  const ablauf = [];
  const warte = (ms) => new Promise((r) => setTimeout(r, ms));
  await Promise.all([
    t.mitSperre('1', async () => { ablauf.push('a-start'); await warte(30); ablauf.push('a-ende'); }),
    t.mitSperre('1', async () => { ablauf.push('b-start'); ablauf.push('b-ende'); }),
    t.mitSperre('2', async () => { ablauf.push('c'); }),
  ]);
  check('Sperre je Artikel', () => assert.deepStrictEqual(ablauf.filter((x) => x !== 'c'), ['a-start', 'a-ende', 'b-start', 'b-ende']));
  await t.mitSperre('3', async () => { throw new Error('x'); }).catch(() => {});
  let lief = false;
  await t.mitSperre('3', async () => { lief = true; });
  check('Sperre nach Fehler frei', () => assert.ok(lief));
  console.log(`${ok} Tests ok${process.exitCode ? ' – mit Fehlern' : ''}`);
})();
