#!/usr/bin/env node
const fsp = require('fs/promises');
const path = require('path');

function slugify(str) {
  return str
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Names with no latin letters give an empty slug, and similar names can clash.
// Both would silently overwrite a file, so fall back and add -2, -3, ...
function uniqueSlug(base, used) {
  const root = slugify(base) || 'playlist';
  let slug = root;
  for (let n = 2; used.has(slug); n++) slug = `${root}-${n}`;
  used.add(slug);
  return slug;
}

// The title starts after the first comma that is NOT inside quotes,
// so tvg-logo="...,..." or group-title="Rock, Pop" don't break it.
function extinfTitle(line) {
  const masked = line.replace(/="[^"]*"/g, m => '_'.repeat(m.length));
  const comma = masked.indexOf(',');
  return comma === -1 ? null : line.slice(comma + 1).trim() || null;
}

function parseM3U(content) {
  const items = [];
  const seen = new Set();
  let name = null;
  let duplicates = 0;
  let invalid = 0;

  for (const rawLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (/^#EXTINF:/i.test(line)) name = extinfTitle(line);
      continue;
    }

    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) invalid++;
    else if (seen.has(line)) duplicates++;
    else {
      seen.add(line);
      items.push({ name, url: line });
    }
    name = null;
  }

  return { items, duplicates, invalid };
}

async function main() {
  const SRC = path.join(process.cwd(), 'playlists');
  const OUT_ROOT = path.join(process.cwd(), 'site');
  const OUT_API = path.join(OUT_ROOT, 'api');
  const OUT_PL = path.join(OUT_API, 'playlists');

  // A missing or empty source folder must fail the build,
  // otherwise an empty API gets deployed over the working one.
  const files = (await fsp.readdir(SRC)).filter(f => /\.m3u8?$/i.test(f)).sort();
  if (!files.length) throw new Error(`No .m3u/.m3u8 files in ${SRC}`);

  await fsp.rm(OUT_ROOT, { recursive: true, force: true });
  await fsp.mkdir(OUT_PL, { recursive: true });

  const list = [];
  const used = new Set();
  const now = new Date().toISOString();
  let duplicates = 0;
  let invalid = 0;

  for (const file of files) {
    const base = path.basename(file, path.extname(file));
    const slug = uniqueSlug(base, used);
    const result = parseM3U(await fsp.readFile(path.join(SRC, file), 'utf8'));
    duplicates += result.duplicates;
    invalid += result.invalid;

    const data = {
      name: base,
      sourceFile: `playlists/${file}`,
      count: result.items.length,
      generatedAt: now,
      items: result.items
    };

    // Minified: smaller downloads, smaller site
    await fsp.writeFile(path.join(OUT_PL, `${slug}.json`), JSON.stringify(data));

    list.push({ name: base, url: `api/playlists/${slug}.json`, count: result.items.length });
  }

  await fsp.writeFile(
    path.join(OUT_API, 'index.json'),
    JSON.stringify({ generatedAt: now, totalPlaylists: list.length, playlists: list })
  );

  const html = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Radio API</title>
<body><pre><a href="api/index.json">api/index.json</a></pre></body>
</html>`;
  await fsp.writeFile(path.join(OUT_ROOT, 'index.html'), html);

  console.log(`Built ${list.length} playlist(s). Skipped ${duplicates} duplicate and ${invalid} invalid line(s).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
