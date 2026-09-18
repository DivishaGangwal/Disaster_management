/**
 * Inlines engine.js and sim.js into index.html and writes mesh-simulator.html:
 * one self-contained file you can email, host, or open from a USB stick.
 *
 * Run:  node build-engine.mjs && node bundle.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let html = readFileSync(join(here, 'index.html'), 'utf8');

for (const name of ['engine.js', 'sim.js']) {
  const tag = `<script src="${name}"></script>`;
  if (!html.includes(tag)) throw new Error(`${tag} not found in index.html`);
  html = html.replace(tag, '<script>\n' + readFileSync(join(here, name), 'utf8') + '\n</script>');
}

writeFileSync(join(here, 'mesh-simulator.html'), html);
console.log('wrote mesh-simulator.html', (html.length / 1024).toFixed(0) + ' KB');

/*
 * artifact.html is the same page with the document wrapper removed, because the
 * Artifact host supplies <!doctype>/<html>/<head>/<body> itself and a nested
 * document would be dropped. Generated here rather than by hand so the two
 * copies cannot drift -- that drift is exactly how the published page ended up
 * a release behind the engine it claimed to be running.
 */
const OPEN = /^[\s\S]*?<meta name="viewport"[^>]*>\r?\n/;
const MID = /<\/head>\r?\n<body>\r?\n/;
const CLOSE = /\r?\n<\/body>\r?\n<\/html>\r?\n?$/;
for (const [name, re] of [['head', OPEN], ['body open', MID], ['body close', CLOSE]]) {
  if (!re.test(html)) throw new Error(`cannot strip the ${name} wrapper: index.html no longer matches the expected shape`);
}
const artifact = html.replace(OPEN, '').replace(MID, '\n').replace(CLOSE, '\n');
if (/<\/?(?:html|head|body)\b/i.test(artifact)) {
  throw new Error('artifact.html still contains a document wrapper tag');
}
writeFileSync(join(here, 'artifact.html'), artifact);
console.log('wrote artifact.html', (artifact.length / 1024).toFixed(0) + ' KB');
