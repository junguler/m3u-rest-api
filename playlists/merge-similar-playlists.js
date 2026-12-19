#!/usr/bin/env node
/**
 * merge-similar-playlists.js
 *
 * Vanilla Node.js (zero dependencies)
 *
 * Finds playlists with similar names, merges their contents,
 * picks the cleanest/most obvious name for the group,
 * and writes one new .m3u per group.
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

const COMMON_SUFFIXES = [
  'music', 'hits', 'radio', 'station', 'stations', 'playlist',
  'oldies', 'classics', 'classic', 'mix', 'the', 'and', 'n',
  'pop', 'rock', 'dance', 'top', 'best', 'greatest'
];

// Minimum similarity (0–1) to consider two playlist names the same group
const SIMILARITY_THRESHOLD = 0.62;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizePlaylistName(filename) {
  let name = path.basename(filename, path.extname(filename));

  name = name
    .toLowerCase()
    .replace(/[_\-\.\+]+/g, ' ')          // separators → space
    .replace(/[^a-z0-9\s]/g, '')         // drop weird chars
    .replace(/\s+/g, ' ')
    .trim();

  // Remove very common trailing words so "80s hits" and "80s" group together
  const tokens = name.split(' ').filter(t => t.length > 0);
  while (tokens.length > 1 && COMMON_SUFFIXES.includes(tokens[tokens.length - 1])) {
    tokens.pop();
  }

  return tokens.join(' ');
}

function tokenize(str) {
  return new Set(str.split(' ').filter(Boolean));
}

/** Jaccard similarity on word tokens */
function similarity(a, b) {
  const sa = tokenize(a);
  const sb = tokenize(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Also boost score when one name is a clean prefix/subset of the other */
function smartSimilarity(a, b) {
  const base = similarity(a, b);
  const ta = a.split(' ');
  const tb = b.split(' ');

  // One is almost exactly the other (e.g. "80s" vs "80s hits")
  if (ta.length <= tb.length) {
    const allIn = ta.every(t => tb.includes(t));
    if (allIn) return Math.max(base, 0.75);
  } else {
    const allIn = tb.every(t => ta.includes(t));
    if (allIn) return Math.max(base, 0.75);
  }

  return base;
}

function isUrlLine(line) {
  const t = line.trim();
  return /^(https?|rtsp|rtmp|mms|udp|file):\/\//i.test(t) || t.startsWith('//');
}

function normalizeUrl(url) {
  return url.trim().replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Parse one m3u → [{ name, url }]
// ---------------------------------------------------------------------------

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
// Choose the "most obvious" name for a group of original filenames
// ---------------------------------------------------------------------------

function chooseBestName(originalFilenames) {
  // Prefer shorter, cleaner names without extra adjectives
  const candidates = originalFilenames.map(f => {
    const base = path.basename(f, path.extname(f));
    return {
      original: base,
      clean: base
        .replace(/[_\-\.\+]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      score: 0
    };
  });

  for (const c of candidates) {
    // Shorter is usually better
    c.score += Math.max(0, 30 - c.clean.length);

    // Prefer names that look like pure genre/decade
    if (/^\d{2,4}s?$/i.test(c.clean)) c.score += 25;          // 80s, 1970s
    if (/^[a-z]+$/i.test(c.clean)) c.score += 15;              // single word
    if (!/\d/.test(c.clean) && c.clean.split(' ').length === 1) c.score += 10;

    // Penalize names that still contain common filler words
    const lower = c.clean.toLowerCase();
    for (const w of COMMON_SUFFIXES) {
      if (lower.includes(w)) c.score -= 8;
    }

    // Prefer the version that appears most often as-is
    const count = originalFilenames.filter(f =>
      path.basename(f, path.extname(f)) === c.original
    ).length;
    c.score += count * 5;
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].clean.replace(/\s+/g, '_').toLowerCase();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  const inputDir = args[0] ? path.resolve(args[0]) : process.cwd();
  const outputDir = args[1] ? path.resolve(args[1]) : path.join(inputDir, 'merged');

  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    console.error(`Error: "${inputDir}" is not a directory`);
    process.exit(1);
  }

  const files = fs.readdirSync(inputDir)
    .filter(f => /\.m3u8?$/i.test(f))
    .map(f => path.join(inputDir, f));

  if (files.length === 0) {
    console.error('No .m3u / .m3u8 files found.');
    process.exit(1);
  }

  console.log(`Found ${files.length} playlist files. Clustering similar names…\n`);

  // Build list of { file, norm }
  const items = files.map(f => ({
    file: f,
    norm: normalizePlaylistName(f)
  }));

  // Greedy clustering
  const clusters = [];
  const used = new Set();

  for (let i = 0; i < items.length; i++) {
    if (used.has(i)) continue;

    const cluster = [items[i]];
    used.add(i);

    for (let j = i + 1; j < items.length; j++) {
      if (used.has(j)) continue;

      const sim = smartSimilarity(items[i].norm, items[j].norm);
      if (sim >= SIMILARITY_THRESHOLD) {
        cluster.push(items[j]);
        used.add(j);
      }
    }

    clusters.push(cluster);
  }

  // Also merge clusters that ended up very similar (second pass)
  // (simple approach – good enough for this use case)

  fs.mkdirSync(outputDir, { recursive: true });

  let mergedCount = 0;
  let singletonCount = 0;

  for (const cluster of clusters) {
    const originalNames = cluster.map(c => path.basename(c.file));
    const bestName = chooseBestName(originalNames);
    const outPath = path.join(outputDir, bestName + '.m3u');

    // Collect all entries from every file in the cluster
    const byUrl = new Map(); // url → { names: Map, originalUrl }

    for (const { file } of cluster) {
      try {
        const entries = parseM3u(file);
        for (const { name, url } of entries) {
          const key = normalizeUrl(url);
          if (!key) continue;

          if (!byUrl.has(key)) {
            byUrl.set(key, {
              names: new Map(),
              originalUrl: url
            });
          }
          const rec = byUrl.get(key);
          const n = name || '(no name)';
          rec.names.set(n, (rec.names.get(n) || 0) + 1);
        }
      } catch (err) {
        console.warn(`  Warning: could not parse ${path.basename(file)}: ${err.message}`);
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

    if (cluster.length > 1) {
      mergedCount++;
      console.log(`✓ Merged ${cluster.length} playlists → ${bestName}.m3u`);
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
  console.log('────────────────────────────────────────');
}

main();
