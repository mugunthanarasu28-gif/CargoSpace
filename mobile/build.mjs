// Copies the web screens into www/ so they ship inside the phone apps, pointed at the hosted server.
//   CARGOSPACE_SERVER=https://your-server.example npm run sync
import { build } from 'esbuild';
import { cpSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const www = join(here, 'www');

const server = (process.env.CARGOSPACE_SERVER || '').trim().replace(/\/+$/, '');
if (!/^https:\/\/[^/]+$/.test(server) && !/^http:\/\/localhost(:\d+)?$/.test(server)) {
  console.error('Set CARGOSPACE_SERVER to the address of your hosted server, for example https://cargospace.onrender.com');
  process.exit(1);
}

rmSync(www, { recursive: true, force: true });
cpSync(join(root, 'public'), www, { recursive: true });
// The web page gets this from the server; in the apps it has to be inside. Same version as the server's.
const socketClient = createRequire(join(root, 'package.json')).resolve('socket.io-client/dist/socket.io.js');
mkdirSync(join(www, 'socket.io'));
cpSync(socketClient, join(www, 'socket.io', 'socket.io.js'));
writeFileSync(join(www, 'config.js'), `window.CARGOSPACE_SERVER = ${JSON.stringify(server)};\n`);

const index = join(www, 'index.html');
const html = readFileSync(index, 'utf8');
const marker = '<script src="/app.js"></script>';
if (!html.includes(marker)) throw new Error('index.html no longer loads /app.js the expected way');
writeFileSync(index, html.replace(marker, `<script src="/native.js"></script>\n  ${marker}`));
await build({ entryPoints: [join(here, 'native.js')], outfile: join(www, 'native.js'), bundle: true, format: 'iife', minify: true, target: 'es2020', absWorkingDir: here });
console.log(`Built www/ for ${server}`);
