// Führt alle Tests (test/*.test.js) nacheinander aus, jeden in einem eigenen Prozess. Braucht keine WinMAX-Verbindung.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ordner = path.join(__dirname, '..', 'test');
const env = { ...process.env, WINMAX_BASE_URL: process.env.WINMAX_BASE_URL || 'http://winmax.test', WINMAX_USER: 'test', WINMAX_PASS: 'test' };
let fehler = 0;
for (const datei of fs.readdirSync(ordner).filter((f) => f.endsWith('.test.js')).sort()) {
  const r = spawnSync(process.execPath, [path.join(ordner, datei)], { env, encoding: 'utf8' });
  const ende = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-1)[0] || '';
  console.log(`${r.status === 0 ? 'OK    ' : 'FEHLER'} ${datei}  ${ende.slice(0, 120)}`);
  if (r.status !== 0) { fehler++; console.log(`${r.stdout || ''}${r.stderr || ''}`.split('\n').slice(-25).join('\n')); }
}
process.exit(fehler ? 1 : 0);