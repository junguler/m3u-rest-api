#!/usr/bin/env node
/**
 * merge-similar-playlists.js
 *
 * Vanilla Node.js (zero dependencies)
 *
 * Finds playlists with similar names, merges their contents,
 * names each merged playlist after the BIGGEST input file of its group,
 * and writes one new .m3u per group.
 *
 * How two names are judged "the same kind" (strongest first):
 *   1. Identical after normalization: accents folded, separators → spaces,
 *      filler words dropped, decades canonicalized
 *      ("80s" = "80er" = "80_s" = "1980s" = "eighties" = "1980").
 *   2. Identical once spaces are removed ("hip hop" = "hiphop",
 *      "new age" = "newage", "top 40" = "top40").
 *   3. A shared start of 5+ characters ("chill" ≈ "chillout",
 *      "dance" ≈ "dancehall", "east coast rap" ≈ "east coast hip hop").
 *   4. Word overlap (Jaccard ≥ SIMILARITY_THRESHOLD), or a candidate whose
 *      words contain a group member's words ("speed_metal" joins "metal");
 *      1–2 character code tokens never bridge ("de" ≠ "lang_de",
 *      "mg" ≠ "loca_mg"), and generic anchors are seeded before hybrids so
 *      one hybrid name cannot cascade whole families into each other.
 *   5. Character fuzziness for typos/spelling variants on names of 5+
 *      characters: bigram Dice ≥ 0.85, or Damerau-Levenshtein similarity
 *      ≥ 0.85 with Dice ≥ 0.5 ("acapella" ≈ "accapella", "elektro" ≈
 *      "electro", "englsih" ≈ "english", "raggaeton" ≈ "reggaeton") –
 *      but never when the difference is confined to short code tokens
 *      ("lang_bel" ≠ "lang_ben").
 *
 * Steps 1–3 (plus 5) merge transitively, so "raggaeton ≈ reggaeton ≈
 * reggaetn" ends up in one group even though the outer pair alone would
 * not match. Step 4 only joins candidates to the group seed, which keeps
 * hybrid names like "rap metal" from bridging the rap and metal families
 * into one giant group.
 *
 * Deliberately kept apart: names that only differ in a short tail code,
 * so the many "loca_xx" country lists and "lang_xx" language lists stay
 * separate, as do look-alikes such as "chile"/"chill" or "new"/"news".
 *
 * Usage:
 *   node merge-similar-playlists.js [input-dir] [output-dir]
 *
 * Defaults:
 *   input-dir  = current directory
 *   output-dir = ./merged
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Config – tweak these if needed
// ---------------------------------------------------------------------------

// Words stripped from the end of a name before comparing
const COMMON_SUFFIXES = [
  'music', 'hits', 'radio', 'station', 'stations', 'playlist',
  'oldies', 'classics', 'classic', 'mix', 'the', 'and', 'n',
  'pop', 'rock', 'dance', 'top', 'best', 'greatest',
  'song', 'songs', 'musik', 'musica', 'musique', 'muzik', 'muziek', 'muzika'
];

// Whole-word spellings folded onto a canonical token
const TOKEN_SYNONYMS = {
  rb: 'rnb', randb: 'rnb',                          // R&B spellings
  dnb: 'drumnbass', drumandbass: 'drumnbass', drumbass: 'drumnbass',
  alternatif: 'alternative',
  topp: 'top',
  hip: 'hiphop',
  xmas: 'christmas',
  music: 'music', musik: 'music', musique: 'music', muzik: 'music',
  muziek: 'music', muzica: 'music', musiki: 'music',
  folklor: 'folk', folklore: 'folk', folclor: 'folk',
  folclore: 'folk', folkloric: 'folk', folkmusik: 'folk',
  darkpsy: 'dark', darkstep: 'dark', darksynth: 'dark',
  darktechno: 'dark', darkwave: 'dark',
  hungaria: 'hungary', hungarian: 'hungary'
};

// Decade words → canonical decade
const DECADE_WORDS = {
  twenties: '1920s', thirties: '1930s', forties: '1940s', fifties: '1950s',
  sixties: '1960s', seventies: '1970s', eighties: '1980s', nineties: '1990s',
  noughties: '2000s', aughts: '2000s'
};

// Minimum word-overlap (Jaccard 0–1) to consider two names the same group
const SIMILARITY_THRESHOLD = 0.62;

// Fuzzy matching thresholds (both names, spaces removed)
const FUZZY_MIN_LEN = 5;      // min length for dice / Damerau-Levenshtein
const PREFIX_MIN_LEN = 5;     // min length of the SHORTER name for prefix match
const DICE_THRESHOLD = 0.85;  // bigram-dice similarity that merges on its own
const DL_THRESHOLD = 0.85;    // Damerau-Levenshtein similarity needed ...
const DICE_FLOOR = 0.5;       // ... when bigram dice is at least this

// "2015" joins the "2010s" group; set false to keep single years separate
const MERGE_YEARS_INTO_DECADES = true;

// ---------------------------------------------------------------------------
// Name normalization
// ---------------------------------------------------------------------------

function stripAccents(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** "1980", "1980s", "80", "80s", "80er", "eighties" → "1980s" (or null) */
function decadeToken(t) {
  if (DECADE_WORDS[t]) return DECADE_WORDS[t];

  let m = t.match(/^(\d{4})(s|er)?$/);            // 1980, 1980s, 2015, 2010er
  if (m) {
    const y = parseInt(m[1], 10);
    if (y < 1000 || y > 2099) return null;
    return MERGE_YEARS_INTO_DECADES
      ? `${Math.floor(y / 10) * 10}s`
      : `${y}s`;
  }

  m = t.match(/^(\d{2})(s|er)?$/);                // 80, 80s, 80er, 00s, 70
  if (m) {
    // 00s/10s/20s are understood as 2000s/2010s/2020s, 30s–99s as 1930s–1990s
    const yy = parseInt(m[1], 10);
    const base = yy <= 29 ? 2000 : 1900;
    return `${base + yy}s`;
  }

  return null;
}

/**
 * Glue runs of stray single characters back together:
 *   ["r","n","b"] → ["rnb"]   (letter runs, e.g. "r n b" or "r e m")
 *   ["n","a"]     → ["na"]
 * A lone letter next to a word stays put ("k pop" keeps its own tokens –
 * space-stripped comparison still matches it against "kpop").
 */
function joinLetterRuns(tokens) {
  const out = [];
  let run = [];

  const flushRun = () => {
    if (run.length >= 2) out.push(run.join(''));
    else if (run.length === 1) out.push(run[0]);
    run = [];
  };

  for (const t of tokens) {
    if (t.length === 1) { run.push(t); continue; }
    flushRun();
    out.push(t);
  }
  flushRun();
  return out;
}

function normalizePlaylistName(filename) {
  return normalizeParts(filename).norm;
}

/** Full normalization: also returns the pre-synonym stripped name */
function normalizeParts(filename) {
  let name = path.basename(filename, path.extname(filename));

  name = stripAccents(name)
    .toLowerCase()
    .replace(/[_\-\.\+]+/g, ' ')          // separators → space
    .replace(/[^a-z0-9\s]/g, '')         // drop weird chars
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(\d)\s+(s|er)\b/g, '$1$2'); // "80 s" → "80s", "80 er" → "80er"

  let tokens = name.split(' ').filter(Boolean);

  // Strip filler words from the end, and leading articles / "lang" codes.
  // Never strip down to lone letters ("c pop" must keep its "pop").
  while (tokens.length > 1 && COMMON_SUFFIXES.includes(tokens[tokens.length - 1])) {
    if (tokens.slice(0, -1).every(t => t.length === 1)) break;
    tokens.pop();
  }
  while (tokens.length > 1 && (tokens[0] === 'the' || tokens[0] === 'lang')) {
    tokens.shift();
  }

  tokens = joinLetterRuns(tokens);
  const rawStripped = tokens.join('');

  tokens = tokens.map(t => TOKEN_SYNONYMS[t] || t);

  // A lone decade/year token gets canonicalized
  if (tokens.length === 1) {
    const dec = decadeToken(tokens[0]);
    if (dec) return { norm: dec, rawStripped };
  }

  return { norm: tokens.join(' '), rawStripped };
}

// ---------------------------------------------------------------------------
// String similarity helpers
// ---------------------------------------------------------------------------

/** Bigrams built per word (no bigrams across word boundaries), so
 *  "loca lb" shares less with "local" than a plain character stream would */
function bigramSetOfTokens(tokens) {
  const set = new Set();
  for (const t of tokens) {
    for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  }
  return set;
}

/** Dice coefficient over character bigrams (0–1) */
function diceSimilarity(ba, bb) {
  if (ba.size === 0 || bb.size === 0) return 0;
  const [small, large] = ba.size <= bb.size ? [ba, bb] : [bb, ba];
  let inter = 0;
  for (const g of small) if (large.has(g)) inter++;
  return (2 * inter) / (ba.size + bb.size);
}

/** Damerau-Levenshtein distance (with adjacent transpositions) */
function damerauLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const d = [];
  for (let i = 0; i <= m; i++) d[i] = [i];
  for (let j = 0; j <= n; j++) d[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,      // deletion
        d[i][j - 1] + 1,      // insertion
        d[i - 1][j - 1] + cost // substitution
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1); // transposition
      }
    }
  }
  return d[m][n];
}

/** Length of the common prefix of two strings */
function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/**
 * Phase-1 match: typo/variant-level similarity.
 * Used for transitive union-find, so chains like
 * raggaeton ≈ reggaeton ≈ reggaetn all end up together.
 */
function fuzzyMatch(a, b) {
  const sa = a.stripped;
  const sb = b.stripped;
  if (!sa || !sb) return false;

  // Differences confined to 1–2 char code tokens stay apart: "lang bel" vs
  // "lang ben" is Belarusian vs Bengali, not a typo. Single-token names
  // (english/engilsh) have no differing tokens and are unaffected.
  if (a.tokenSet.size && b.tokenSet.size) {
    const only = [];
    let shared = 0;
    for (const t of a.tokenSet) {
      if (b.tokenSet.has(t)) shared++; else only.push(t);
    }
    for (const t of b.tokenSet) {
      if (!a.tokenSet.has(t)) only.push(t);
    }
    if (shared > 0 && only.length && only.every(t => t.length <= 2)) return false;
  }

  if (sa.length < FUZZY_MIN_LEN || sb.length < FUZZY_MIN_LEN) return false;

  // Long shared start: "chill" ≈ "chillout", "east coast rap" ≈
  // "east coast hip hop". Prefix merges need a 2+ character extension
  // ("local" ≠ "localb"); if neither name is a prefix of the other, both
  // must differ in 3+ trailing characters ("austria" ≠ "australia").
  const cp = commonPrefixLen(sa, sb);
  if (cp >= PREFIX_MIN_LEN) {
    const tailA = sa.length - cp;
    const tailB = sb.length - cp;
    if ((tailA === 0 && tailB >= 2) ||
        (tailB === 0 && tailA >= 2) ||
        (tailA >= 3 && tailB >= 3)) return true;
  }

  const dice = diceSimilarity(a.bigrams, b.bigrams);
  if (dice >= DICE_THRESHOLD) return true;
  if (dice >= DICE_FLOOR) {
    const sim = 1 - damerauLevenshtein(sa, sb) / Math.max(sa.length, sb.length);
    if (sim >= DL_THRESHOLD) return true;
  }
  return false;
}

/**
 * Phase-2 match: a candidate may join a group when it CONTAINS every word
 * of a member ("speed_metal" joins "metal"), or when word overlap is high.
 * The reverse ("bare pop" joining a cluster that holds "pop_news") is
 * deliberately not allowed – that is what lets one hybrid name cascade
 * whole families into each other. Every token counts here, so "16_bit"
 * does not join "8 bit" just because both contain "bit".
 */
function weakMatch(member, cand) {
  const ta = member.tokenSet;
  const tb = cand.tokenSet;
  if (ta.size === 0 || tb.size === 0) return false;

  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;

  const unionSize = ta.size + tb.size - inter;
  if (unionSize > 0 && inter / unionSize >= SIMILARITY_THRESHOLD) return true;

  // candidate contains every word of the member
  for (const t of ta) {
    if (!tb.has(t)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function isUrlLine(line) {
  const t = line.trim();
  return /^(https?|rtsp|rtmp|mms|udp|file):\/\//i.test(t) || t.startsWith('//');
}

function normalizeUrl(url) {
  return url.trim().replace(/\/+$/, '');
}

/** Parse one m3u → [{ name, url }] */
function parseM3u(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const entries = [];
  let pendingName = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#EXTM3U') || line.startsWith('#EXTENC')) continue;

    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      pendingName = comma !== -1 ? line.slice(comma + 1).trim() : '';
      continue;
    }

    if (line.startsWith('#')) continue;

    if (isUrlLine(line)) {
      entries.push({ name: pendingName || '', url: line });
      pendingName = null;
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Choose the group name: the BIGGEST input file wins
// ---------------------------------------------------------------------------

function cleanBaseName(filename) {
  return path.basename(filename, path.extname(filename))
    .replace(/[_\-\.\+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tie-breaker score for files of (near) equal size */
function cleanlinessScore(clean) {
  let score = 0;
  if (/^\d{2,4}s?$/i.test(clean)) score += 25;          // 80s, 1970s
  if (/^[a-z]+$/i.test(clean)) score += 15;              // single word
  if (!/\d/.test(clean) && clean.split(' ').length === 1) score += 10;
  const lower = clean.toLowerCase();
  for (const w of COMMON_SUFFIXES) {
    if (lower.includes(w)) score -= 8;
  }
  return score;
}

/**
 * Pick the name from the largest file (byte size), breaking ties by
 * station count, cleanliness, and finally a stable comparison.
 */
function chooseBestName(cluster) {
  const ranked = cluster.map(item => {
    const clean = cleanBaseName(item.file);
    return { item, clean, size: item.size, entries: item.entries.length };
  });

  ranked.sort((a, b) =>
    b.size - a.size ||                                   // 1. biggest file
    b.entries - a.entries ||                             // 2. most stations
    cleanlinessScore(b.clean) - cleanlinessScore(a.clean) || // 3. cleaner
    a.clean.length - b.clean.length ||                   // 4. shorter
    a.clean.localeCompare(b.clean)                       // 5. stable
  );

  const winner = ranked[0];
  return {
    name: winner.clean.replace(/\s+/g, '_').toLowerCase(),
    from: winner.item.file,
    size: winner.size
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function formatSize(n) {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function main() {
  const t0 = Date.now();
  const args = process.argv.slice(2);
  const inputDir = args[0] ? path.resolve(args[0]) : process.cwd();
  const outputDir = args[1] ? path.resolve(args[1]) : path.join(inputDir, 'merged');

  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    console.error(`Error: "${inputDir}" is not a directory`);
    process.exit(1);
  }

  const files = fs.readdirSync(inputDir)
    .filter(f => /\.m3u8?$/i.test(f))
    .sort()
    .map(f => path.join(inputDir, f));

  if (files.length === 0) {
    console.error('No .m3u / .m3u8 files found.');
    process.exit(1);
  }

  console.log(`Found ${files.length} playlist files. Clustering similar names…\n`);

  // Load, measure and parse every playlist once
  const items = files.map(file => {
    const item = { file, norm: '', rawStripped: '', entries: [], size: 0 };
    try {
      item.size = fs.statSync(file).size;
    } catch { /* size unknown – treated as 0 */ }
    try {
      item.entries = parseM3u(file);
    } catch (err) {
      console.warn(`  Warning: could not parse ${path.basename(file)}: ${err.message}`);
    }
    const parts = normalizeParts(file);
    item.norm = parts.norm;
    item.rawStripped = parts.rawStripped;
    return item;
  });

  // Precompute comparison data
  for (const it of items) {
    it.stripped = it.norm.replace(/\s+/g, '');
    it.tokens = it.norm.split(' ').filter(Boolean);
    it.tokenSet = new Set(it.tokens);
    it.bigrams = bigramSetOfTokens(it.tokens);
  }

  // --- Phase 1: union-find over strong (typo/variant-level) matches -------
  // Transitive on purpose: raggaeton ≈ reggaeton ≈ reggaetn ends up as one
  // group even though the outer pair alone would not match.

  const parent = items.map((_, i) => i);
  const find = x => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  // exact matches after normalization / space removal
  const byCanonical = new Map();
  const byStripped = new Map();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.norm) {
      const prev = byCanonical.get(it.norm);
      if (prev === undefined) byCanonical.set(it.norm, i);
      else union(prev, i);
    }
    if (it.stripped) {
      const prev = byStripped.get(it.stripped);
      if (prev === undefined) byStripped.set(it.stripped, i);
      else union(prev, i);
    }
    // also register the pre-synonym spelling, so "x_mas" (= "xmas") finds
    // "xmas" even though the synonym renamed it to "christmas"
    if (it.rawStripped && it.rawStripped !== it.stripped) {
      const prev = byStripped.get(it.rawStripped);
      if (prev === undefined) byStripped.set(it.rawStripped, i);
      else union(prev, i);
    }
  }

  // prefix / fuzzy matches
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (!a.stripped || a.stripped.length < FUZZY_MIN_LEN) continue;
    for (let j = i + 1; j < items.length; j++) {
      if (find(i) === find(j)) continue;
      if (fuzzyMatch(a, items[j])) union(i, j);
    }
  }

  // --- Phase 2: greedy clustering of the components by word overlap -------

  const comps = new Map(); // root index → component items (insertion = file order)
  for (let i = 0; i < items.length; i++) {
    const r = find(i);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(items[i]);
  }
  const components = [...comps.values()];

  const clusters = [];
  const usedComp = new Array(components.length).fill(false);

  // Process single-word components first: they are the generic anchors
  // ("metal", "news", "pop"), so the specific hybrids ("speed_metal",
  // "pop_news") join them afterwards instead of seeding rival groups.
  const order = components
    .map((comp, idx) => ({ comp, idx }))
    .sort((a, b) =>
      ((a.comp[0].tokens.length > 1) - (b.comp[0].tokens.length > 1)) ||
      (a.idx - b.idx));

  for (const { comp, idx } of order) {
    if (usedComp[idx]) continue;
    const cluster = [...comp];
    usedComp[idx] = true;

    let grew = true;
    while (grew) {
      grew = false;
      for (const o of order) {
        if (usedComp[o.idx]) continue;
        const cand = o.comp[0];
        // compare against every member already in the group, so e.g.
        // "speed_metal" joins via the bare "metal" member, not via the seed
        if (cluster.some(m => weakMatch(m, cand))) {
          cluster.push(...o.comp);
          usedComp[o.idx] = true;
          grew = true;
        }
      }
    }

    clusters.push(cluster);
  }

  // --- Write one merged playlist per group --------------------------------

  fs.mkdirSync(outputDir, { recursive: true });

  // Remove stale results from a previous run so reruns are idempotent
  // (never touches the input directory itself)
  if (path.resolve(outputDir) !== path.resolve(inputDir)) {
    for (const f of fs.readdirSync(outputDir)) {
      if (/\.m3u8?$/i.test(f)) {
        try { fs.unlinkSync(path.join(outputDir, f)); } catch { /* ignore */ }
      }
    }
  }

  let mergedCount = 0;
  let singletonCount = 0;
  const usedNames = new Set();

  for (const cluster of clusters) {
    const best = chooseBestName(cluster);

    // keep output names unique
    let outName = best.name;
    if (usedNames.has(outName)) {
      let k = 2;
      while (usedNames.has(`${outName}-${k}`)) k++;
      outName = `${outName}-${k}`;
    }
    usedNames.add(outName);
    const outPath = path.join(outputDir, `${outName}.m3u`);

    // Collect all entries from every file in the cluster
    const byUrl = new Map(); // url → { names: Map, originalUrl }

    for (const { file, entries } of cluster) {
      for (const { name, url } of entries) {
        const key = normalizeUrl(url);
        if (!key) continue;

        if (!byUrl.has(key)) {
          byUrl.set(key, { names: new Map(), originalUrl: url });
        }
        const rec = byUrl.get(key);
        const n = name || '(no name)';
        rec.names.set(n, (rec.names.get(n) || 0) + 1);
      }
    }

    // Pick most common station name for each URL
    const finalEntries = [];
    for (const [, rec] of byUrl) {
      let bestStationName = '';
      let bestCount = -1;
      for (const [n, cnt] of rec.names) {
        if (cnt > bestCount || (cnt === bestCount && n.length > bestStationName.length)) {
          bestCount = cnt;
          bestStationName = n;
        }
      }
      if (bestStationName === '(no name)') bestStationName = '';

      finalEntries.push({
        name: bestStationName,
        url: rec.originalUrl
      });
    }

    // Sort for readability
    finalEntries.sort((a, b) =>
      (a.name || a.url).localeCompare(b.name || b.url, undefined, { sensitivity: 'base' })
    );

    // Write the merged playlist
    const lines = ['#EXTM3U'];
    for (const e of finalEntries) {
      lines.push(`#EXTINF:-1,${e.name || e.url}`);
      lines.push(e.url);
    }
    fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');

    const originalNames = cluster.map(c => path.basename(c.file));
    if (cluster.length > 1) {
      mergedCount++;
      console.log(`✓ Merged ${cluster.length} playlists → ${outName}.m3u`);
      console.log(`    named after: ${path.basename(best.from)} (${formatSize(best.size)})`);
      console.log(`    from: ${originalNames.join(', ')}`);
      console.log(`    stations: ${finalEntries.length}\n`);
    } else {
      singletonCount++;
    }
  }

  console.log('────────────────────────────────────────');
  console.log(`Groups that were merged : ${mergedCount}`);
  console.log(`Left as singletons      : ${singletonCount}`);
  console.log(`Total output playlists  : ${clusters.length}`);
  console.log(`Output directory        : ${outputDir}`);
  console.log(`Elapsed                 : ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('────────────────────────────────────────');
}

main();
