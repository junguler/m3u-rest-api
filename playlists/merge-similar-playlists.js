#!/usr/bin/env node
/**
 * merge-similar-playlists.js
 *
 * Vanilla Node.js (zero dependencies)
 *
 * Groups duplicate/variant playlist names, merges each group into one
 * output playlist, and removes duplicate stream links WITHIN that output
 * playlist. A stream may legitimately appear in multiple output playlists.
 * Output names prefer the clean canonical label, not necessarily the largest
 * source filename. Each duplicate keeps the richest available metadata.
 *
 * How two names are judged "the same kind" (strongest first):
 *   0. SLUG UNDERSTANDING: files named "lang_<code>" or "loca_<code>" are
 *      resolved through ISO 639 (language) / ISO 3166 (country) tables, so
 *      lang_cs ≡ lang_cze (Czech), lang_eu ≡ lang_baq (Basque),
 *      lang_iw ≡ lang_heb (Hebrew), loca_no ≡ no ≡ norway ≡ norsk ≡
 *      norwegian, lang_ger ≡ de ≡ deu ≡ germany, hin ≡ hind ≡ hindi ≡
 *      lang_hi, etc.  Bare single-token code files (de.m3u, cz.m3u, hin.m3u)
 *      also resolve, EXCEPT for codes on BARE_CODE_BLOCKLIST whose name is
 *      a plausible non-geographic word ("tv", "yt", "dj", "am", "fm", "ai",
 *      "e", "la", "va", "vg" …) — those keep the old behaviour.
 *      Where a language and its country share a name (croatian ≡ croatia,
 *      turkish ≡ turkey) they join one family; wide languages without a
 *      1:1 country (english ≠ uk, arabic ≠ sa, hindi ≠ in) stay separate.
 *   1. Identical after normalization: accents folded, separators → spaces,
 *      filler words dropped, decades canonicalized
 *      ("80s" = "80er" = "80_s" = "1980s" = "eighties" = "1980";
 *      in this corpus, "20s" means the 1920s, while "2020s" stays distinct).
 *   2. Identical once spaces are removed ("hip hop" = "hiphop",
 *      "new age" = "newage", "top 40" = "top40").
 *   3. A shared start of 5+ characters ("chill" ≈ "chillout",
 *      "dance" ≈ "dancehall", "east coast rap" ≈ "east coast hip hop").
 *   4. Word overlap (Jaccard ≥ SIMILARITY_THRESHOLD), or a candidate whose
 *      words contain a group member's words ("speed_metal" joins "metal");
 *      1–2 character code tokens never bridge ("de" ≠ "lang_de",
 *      "mg" ≠ "loca_mg") unless rule 0 resolved them, and generic anchors
 *      are seeded before hybrids so one hybrid name cannot cascade whole
 *      families into each other.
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
 * Per-playlist stream deduplication:
 *   canonicalization: trimmed, scheme/host lowercased, http vs https
 *   equated (configurable), default ports (:80/:443) dropped, trailing
 *   "/" dropped, "#fragment" dropped (and optionally the "?query").
 *   Deduplication is scoped to one merged output playlist; the same stream
 *   is retained in other output playlists when it belongs there too.
 *
 * Deliberately kept apart: names that only differ in a short tail code
 * that no table understands, look-alikes such as "chile"/"chill" or
 * "new"/"news", and blocklisted bare codes (see BARE_CODE_BLOCKLIST).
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
  hungaria: 'hungary', hungarian: 'hungary',
  jazzy: 'jazz',                                   // spelling/label variant
  acores: 'azores',                                // Açores / Azores
  balcan: 'balkan',
  bosna: 'bosnia',
  breakz: 'breaks',
  kumbia: 'cumbia',
  etnic: 'ethnic',
  humour: 'humor',
  konpa: 'kompa',
  women: 'woman',
  to40: 'top40',
  games: 'game', songs: 'song', stars: 'star', teams: 'team',
  shows: 'show', idols: 'idol', moods: 'mood', duets: 'duet',
  mixes: 'mix', plays: 'play',
  lokal: 'local'                                    // German "local"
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
// Slug understanding: code → family tables
// ---------------------------------------------------------------------------
//
// Each family is one canonical identity; all listed aliases belong together.
// Families are split into two indexes:
//   LANG_FAMILIES    – matched for "lang_<alias>" files and bare code files
//   COUNTRY_FAMILIES – matched for "loca_<alias>" files and bare code files
// A family may appear in BOTH indexes (language linked to its country:
// croatian ≡ croatia) by sharing the same canonical key.
// Aliases are lowercase, accent-stripped tokens; multi-word aliases are
// matched against the whole normalized name, single tokens also per token.
// A file is only resolved through an alias when the alias is its ONLY token
// (or the whole name), so "hip hop de" never joins Germany via the "de".

// Codes that a BARE single-token file name must NOT resolve through,
// because the token has a plausible non-geographic meaning in a playlist
// collection (bands, brands, internet slang, genre words).  The same codes
// still resolve when they arrive as "lang_<code>" or "loca_<code>", because
// the prefix disambiguates them.
const BARE_CODE_BLOCKLIST = new Set([
  // radio/tech words and brands
  'am', 'fm', 'hd', 'dj', 'tv', 'yt', 'ai', 'dab', 'flac', 'ogg', 'mp3',
  'aac', 'e', 'j', 'u', 'bb', 'bs', 'bm', 'cc', 'cd', 'cf', 'cg', 'dd',
  'gd', 'gp', 'gt', 'im', 'iq', 'ky', 'lc', 'ml', 'ms', 'na', 'nu', 'pm',
  're', 'va', 'vc', 'vg', 'wi', 'kn', 'ki', 'as', 'st', 'gm',
  // codes ambiguous between two families (country vs language vs US state)
  'ad', 'be', 'bn', 'ca', 'et', 'ga', 'la', 'sn', 'sr', 'su', 'sv', 'sy',
  'tn', 'do', 'is', 'spa', 'se', 'gl', 'km', 'si', 'ss',
  'tg', 'tt', 'ht', 'lb'
]);

// Language families.  Keys are canonical family ids.
const LANG_FAMILIES = {
  afrikaans: ['af', 'afr', 'afrikaans'],
  albanian: ['sq', 'alb', 'sqi', 'albanian', 'shqip', 'shqipe', 'al'],
  amharic: ['am', 'amh', 'amharic', 'abysinian', 'habesha'],
  // Arabic stays its own family (no 1:1 country)
  arabic: ['ar', 'ara', 'arabi', 'arabic', 'arabiya', 'arabe', 'arabiyah'],
  asturian: ['ast', 'asturian', 'asturianu'],
  bashkir: ['bak', 'bashkir', 'bashkort'],
  bavarian: ['bar', 'bavarian', 'boarisch'],
  bambara: ['bm', 'bam', 'bamanankan', 'bambara'],
  armenian: ['hy', 'arm', 'hye', 'armenian', 'hayeren'],
  assamese: ['as', 'asm', 'assamese'],
  aymara: ['ay', 'aym', 'aymara'],
  azerbaijani: ['az', 'aze', 'azeri', 'azer', 'azerbaijani', 'azerbaycan'],
  basque: ['eu', 'baq', 'eus', 'basque', 'euskara', 'vasco'],
  belarusian: ['be', 'bel', 'belarusian', 'belarus', 'byelorussian'],
  bengali: ['bn', 'ben', 'bengali', 'bangla'],
  berber: ['ber', 'berber', 'tamazight'],
  bosnian: ['bos', 'bosn', 'bs', 'bosnian', 'bosanski', 'ba', 'bih', 'bosnia',
            'herzegovina', 'bosne'],
  breton: ['bre', 'breton', 'brezhoneg'],
  bulgarian: ['bg', 'bul', 'bulgarian', 'bulgarski'],
  burmese: ['my', 'bur', 'mya', 'burmese', 'bamar'],
  cantonese: ['yue', 'cantonese'],
  catalan: ['ca', 'cat', 'catalan', 'catala', 'catalonian'],
  cree: ['cr', 'cre', 'cree'],
  chuvash: ['cv', 'chv', 'chuvash'],
  dzongkha: ['dz', 'dzo', 'dzongkha'],
  esperanto: ['eo', 'epo', 'esperanto'],
  chewa: ['nya', 'chewa', 'chichewa', 'nyanja'],
  chinese: ['zh', 'zho', 'chi', 'cmn', 'chinese', 'mandarin', 'hakka',
            'hak', 'putonghua', 'guoyu', 'cn', 'china', 'prc',
            'wu', 'wuu', 'gan', 'xiang', 'nan', 'min'],
  cornish: ['cor', 'cornish', 'kernewek'],
  corsican: ['cos', 'corsican', 'corsu'],
  croatian: ['hr', 'scr', 'hrv', 'croatian', 'hrvatski', 'croatia'],
  czech: ['cs', 'cze', 'ces', 'cz', 'czech', 'czechia', 'cesky', 'ceske'],
  danish: ['da', 'dan', 'danish', 'dansk', 'dk', 'denmark', 'danmark'],
  dutch: ['nl', 'dut', 'nld', 'dutch', 'netherlands', 'holland',
          'nederlands', 'vlaams', 'flemish', 'pays bas'],
  english: ['en', 'eng', 'english', 'anglais', 'inglese', 'ingles'],
  estonian: ['et', 'est', 'ee', 'estonian', 'estonia', 'eesti'],
  faroese: ['fo', 'fao', 'faroese', 'faeroese', 'foroyar', 'faroe'],
  fijian: ['fj', 'fij', 'fijian', 'vosa vakaviti'],
  frisian: ['fry', 'fy', 'western frisian', 'frisian', 'frysk'],
  filipino: ['fil', 'tl', 'tgl', 'phi', 'filipino', 'tagalog', 'philippines',
             'philippine languages', 'pinoy', 'pilipino', 'ph',
             'ceb', 'cebuano', 'visayan'],
  finnish: ['fi', 'fin', 'finnish', 'finland', 'suomi', 'suomen'],
  french: ['fr', 'fre', 'fra', 'french', 'francais', 'français', 'france'],
  friulian: ['fur', 'friulian', 'furlan'],
  fula: ['ff', 'ful', 'fula', 'fulah', 'fulfulde', 'peul', 'pular'],
  galician: ['gl', 'glg', 'galician', 'gallego', 'galego'],
  ganda: ['lug', 'lg', 'ganda', 'luganda', 'buganda'],
  scottish_gaelic: ['gd', 'gla', 'scottish gaelic', 'gaelic', 'gàidhlig', 'gaidhlig'],
  guarani: ['gn', 'grn', 'guarani', 'avañeẽ', 'avanee'],
  georgian: ['ka', 'geo', 'kat', 'ge', 'georgian', 'kartuli', 'georgia'],
  german: ['de', 'ger', 'deu', 'german', 'germany', 'deutschland',
           'deutsch', 'aleman', 'allemand', 'nemet', 'ddr',
           'nds', 'low german', 'low saxon', 'plattdeutsch', 'platt',
           'swg', 'swabian', 'schwabisch'],
  greek: ['el', 'gre', 'ell', 'gr', 'greek', 'greece', 'ellinika', 'greel'],
  gujarati: ['gu', 'guj', 'gujarati'],
  hausa: ['ha', 'hau', 'hausa', 'haoussa'],
  haitian_creole: ['hat', 'ht', 'haitian creole', 'kreyol', 'creole',
                   'haiti', 'haitian', 'ayiti', 'port au prince'],
  hebrew: ['he', 'heb', 'iw', 'hebrew', 'ivrit', 'israel', 'il'],
  hindi: ['hi', 'hin', 'hindi', 'hind', 'khadi boli'],
  hungarian: ['hu', 'hun', 'hungarian', 'hungary', 'magyar', 'magyarul'],
  icelandic: ['is', 'ice', 'isl', 'icelandic', 'iceland', 'islenska'],
  ido: ['io', 'ido'],
  indonesian: ['id', 'ind', 'indonesian', 'bahasa indonesia', 'bahasa'],
  inuktitut: ['iu', 'iku', 'inuktitut', 'inuktut'],
  irish: ['ga', 'gle', 'ie', 'irish', 'gaeilge', 'gaelic', 'ireland'],
  italian: ['it', 'ita', 'italian', 'italy', 'italiano', 'italia'],
  japanese: ['ja', 'jpn', 'jp', 'japanese', 'japan', 'nihongo'],
  javanese: ['jv', 'jav', 'javanese', 'jawa', 'java'],
  kannada: ['kn', 'kan', 'kannada'],
  kazakh: ['kk', 'kaz', 'kz', 'kazakh', 'kazakhstan', 'qazaq', 'kazak'],
  khmer: ['km', 'khm', 'khmer', 'cambodia', 'cambodian', 'kampuchea', 'kh'],
  kikuyu: ['ki', 'kik', 'kikuyu', 'gikuyu'],
  kinyarwanda: ['rw', 'kin', 'kinyarwanda', 'rwanda', 'rundi', 'kirundi',
                'burundi', 'bi'],
  kirghiz: ['ky', 'kg', 'kir', 'kyrgyz', 'kirghiz', 'kyrgyzstan'],
  kalaallisut: ['kl', 'kal', 'kalaallisut', 'greenlandic'],
  korean: ['ko', 'kor', 'kr', 'korean', 'korea', 'hangugeo', 'chosonmal',
           'rok', 'hanguk'],
  kurdish: ['ku', 'kur', 'kurdish', 'kurd', 'kordy', 'kurmanci', 'sorani'],
  lao: ['lo', 'lao', 'laotian', 'laos'],
  latin: ['la', 'lat', 'latin'],
  latvian: ['lv', 'lav', 'latvian', 'latvia', 'lettish', 'lettisch'],
  lingala: ['ln', 'lin', 'lingala'],
  lithuanian: ['lt', 'lit', 'lithuanian', 'lithuania', 'lietuviu'],
  luxembourgish: ['lb', 'ltz', 'lu', 'luxembourgish', 'letzeburgesch',
                  'letzebuerg'],
  macedonian: ['mk', 'mac', 'mkd', 'macedonian', 'macedonia', 'makedonski'],
  malagasy: ['mg', 'mlg', 'malagasy', 'madagascar', 'madagascan'],
  malay: ['ms', 'msa', 'may', 'my', 'malay', 'malaysia', 'malaysian',
          'bahasa melayu', 'malaisie'],
  malayalam: ['ml', 'mal', 'malayalam'],
  maltese: ['mt', 'mlt', 'maltese', 'malta', 'malti'],
  maori: ['mi', 'mri', 'maori', 'te reo'],
  marathi: ['mr', 'mar', 'marathi'],
  mongolian: ['mn', 'mon', 'mongolian', 'mongolia', 'halh', 'khalkha'],
  multilingual: ['mul', 'multilingual', 'multi language', 'multi',
                 'misc', 'miscellaneous', 'various', 'var', 'other'],
  nepali: ['ne', 'nep', 'np', 'nepali', 'nepal', 'nepalese'],
  occitan: ['oc', 'oci', 'occitan', 'lenga d oc'],
  oromo: ['om', 'orm', 'oromo', 'afaan oromoo'],
  norwegian: ['no', 'nor', 'nob', 'nno', 'norwegian', 'norway', 'norsk',
              'norge', 'nynorsk', 'bokmal'],
  odia: ['or', 'ori', 'odia', 'oriya'],
  ossetian: ['os', 'oss', 'ossetian', 'ossetic', 'ossetia'],
  pashto: ['ps', 'pus', 'pashto', 'pushto', 'pukhto'],
  persian: ['fa', 'per', 'fas', 'ir', 'persian', 'farsi', 'farsy', 'iran',
            'iranian', 'pars', 'dari', 'prs', 'irani'],
  polish: ['pl', 'pol', 'polish', 'poland', 'polski', 'polska'],
  portuguese: ['pt', 'por', 'br', 'portuguese', 'portugal', 'portugues',
               'brasil', 'brazil', 'brazilian', 'brasileiro'],
  punjabi: ['pa', 'pan', 'punjabi', 'panjabi'],
  papiamento: ['pap', 'papiamento', 'papiamentu'],
  sardinian: ['sc', 'srd', 'sardinian', 'sardu'],
  sino_tibetan: ['sit', 'sino tibetan', 'sino tibetan languages'],
  quechua: ['qu', 'que', 'quechua', 'quichua', 'runasimi'],
  romanian: ['ro', 'rum', 'ron', 'rou', 'romanian', 'romania', 'romana',
             'mol', 'moldovan', 'moldavia', 'md', 'mda', 'moldova',
             'moldau', 'bessarabia'],
  romansh: ['rm', 'roh', 'romansh', 'rumantsch', 'rheto romance'],
  russian: ['ru', 'rus', 'russian', 'russia', 'russki', 'russkiy'],
  samoan: ['sm', 'smo', 'ws', 'samoan', 'samoa'],
  sami: ['se', 'sme', 'sami', 'saami', 'sapmi', 'samic'],
  sanskrit: ['sa', 'san', 'sanskrit', 'samskrta'],
  scots: ['sco', 'scots', 'scottish', 'scotland', 'alba'],
  serbian: ['sr', 'scc', 'srp', 'rs', 'serbian', 'serbia', 'srb', 'srpski',
            'srbija'],
  shona: ['sn', 'shona', 'chishona'],
  sindhi: ['sd', 'snd', 'sindhi'],
  sinhala: ['si', 'sin', 'sinhala', 'sinhalese', 'singhala'],
  slovak: ['sk', 'slo', 'slk', 'slovak', 'slovakia', 'slovakian',
           'slovensky'],
  slovenian: ['sl', 'slv', 'si', 'slovenian', 'slovene', 'slovenia',
              'slovenija'],
  somali: ['so', 'som', 'somali', 'somalia', 'somalian'],
  sorbian: ['dsb', 'hsb', 'sorbian', 'lower sorbian', 'upper sorbian'],
  sotho: ['st', 'sot', 'sotho', 'sesotho', 'southern sotho'],
  spanish: ['es', 'spa', 'spanish', 'spain', 'espana', 'españa',
            'espanol', 'español', 'castellano', 'span'],
  sundanese: ['su', 'sun', 'sundanese', 'sunda'],
  swahili: ['sw', 'swa', 'swahili', 'kiswahili'],
  swati: ['ss', 'sz', 'swati', 'siswati', 'swazi', 'swaziland', 'eswatini'],
  swedish: ['sv', 'swe', 'se', 'swedish', 'sweden', 'svenska', 'sverige'],
  swiss_german: ['gsw', 'ch', 'che', 'swiss german', 'swiss', 'suisse',
                 'schweiz', 'svizzera', 'helvetia', 'helvetic', 'svizra',
                 'schwyzerduetsch', 'schwyzertuetsch'],
  tahitian: ['ty', 'tah', 'tahitian', 'reo tahiti'],
  tamil: ['ta', 'tam', 'tamil', 'thamizh'],
  tajik: ['tg', 'tgk', 'tj', 'tajik', 'tajiki', 'tojiki', 'tadjik'],
  tatar: ['tt', 'tat', 'tatar', 'tatarstan'],
  telugu: ['te', 'tel', 'telugu'],
  thai: ['th', 'tha', 'thai', 'thailand', 'siamese', 'phasa thai'],
  tibetan: ['bo', 'bod', 'tibetan', 'tibet'],
  tigrinya: ['ti', 'tir', 'tigrinya', 'tigre', 'tigray'],
  tok_pisin: ['tpi', 'tok pisin', 'pidgin', 'pigin', 'neomelanesian'],
  turkish: ['tr', 'tur', 'turkish', 'turkey', 'turkce', 'turk', 'türkçe'],
  turkmen: ['tk', 'tuk', 'tm', 'turkmen', 'turkoman', 'turkmenistan'],
  twi: ['twi', 'akan', 'fante', 'fanti', 'aki', 'aka'],
  ukrainian: ['uk', 'ua', 'ukr', 'ukrainian', 'ukraine', 'ukrajinska'],
  urdu: ['ur', 'urd', 'urdu'],
  uyghur: ['uig', 'uyghur', 'uighur', 'uigur', 'xinjiang'],
  uzbek: ['uz', 'uzb', 'uzbek', 'uzbekistan', 'ozbek'],
  vietnamese: ['vi', 'vie', 'vn', 'vietnamese', 'vietnam', 'viet',
               'tieng viet'],
  welsh: ['cy', 'wel', 'cym', 'welsh', 'wales', 'cymraeg', 'cymru'],
  wolof: ['wo', 'wolof', 'ouolof'],
  xhosa: ['xh', 'xho', 'xhosa', 'isixhosa'],
  yiddish: ['yi', 'yid', 'yiddish'],
  yoruba: ['yo', 'yor', 'yoruba'],
  zulu: ['zu', 'zul', 'zulu', 'isizulu']
};

// Country families (matched for "loca_<alias>"; bare codes resolve through
// these too unless blocked).  Language families that share a key above are
// already linked, so only countries WITHOUT a linked language appear here.
const COUNTRY_FAMILIES = {
  afghanistan: ['af', 'afg', 'afghanistan', 'afghan'],
  aland: ['ax', 'ala', 'aland', 'åland'],
  andorra: ['ad', 'andorra', 'andorran'],
  albania: 'albanian',
  algeria: ['dz', 'dza', 'algeria', 'algerie', 'algerien'],
  angola: ['ao', 'ago', 'angola', 'angolan'],
  anguilla: ['ai', 'aia', 'anguilla'],
  antigua: ['ag', 'atg', 'antigua', 'antigua and barbuda', 'barbuda'],
  argentina: ['ar', 'arg', 'argentina', 'argentinian', 'argentine'],
  armenia: 'armenian',
  american_samoa: ['as', 'asm', 'american samoa', 'samoa americana'],
  azerbaijan: 'azerbaijani',
  aruba: ['aw', 'abw', 'aruba', 'aruban'],
  australia: ['au', 'aus', 'australia', 'australian', 'aussie', 'oz'],
  austria: ['at', 'aut', 'austria', 'austrian', 'osterreich', 'österreich'],
  antarctica: ['aq', 'ata', 'antarctica', 'south pole'],
  bahamas: ['bs', 'bhs', 'bahamas', 'bahamian'],
  bahrain: ['bh', 'bhr', 'bahrain', 'bahraini', 'bahrein'],
  bangladesh: ['bd', 'bgd', 'bangladesh', 'bangladeshi', 'dhaka'],
  barbados: ['bb', 'brb', 'barbados', 'barbadian', 'bajan'],
  belarus: ['by', 'blr', 'belarus', 'belorussia', 'belorussian'],
  belgium: ['be', 'belgium', 'belgian', 'belge', 'belgique', 'belgie', 'belgië',
            'flanders', 'flandern', 'vlaanderen', 'wallonie', 'wallonia'],
  belize: ['bz', 'blz', 'belize', 'belizian', 'british honduras'],
  benin: ['bj', 'benin', 'beninese', 'dahomey'],
  bermuda: ['bm', 'bmu', 'bermuda', 'bermudian'],
  bhutan: ['bt', 'btn', 'bhutan', 'bhutanese', 'druk'],
  bolivia: ['bo', 'bol', 'bolivia', 'bolivian'],
  bonaire: ['bq', 'bes', 'bonaire', 'caribbean netherlands',
            'sint eustatius', 'saba island'],
  botswana: ['bw', 'bwa', 'botswana', 'botswanan', 'bechuanaland'],
  bosnia_and_herzegovina: 'bosnian',
  brazil: 'portuguese',
  brunei: ['bn', 'brn', 'brunei', 'bruneian'],
  bulgaria: 'bulgarian',
  burkina_faso: ['bf', 'bfa', 'burkina', 'burkina faso', 'upper volta'],
  burundi: 'kinyarwanda',
  cambodia: 'khmer',
  cameroon: ['cm', 'cmr', 'cameroon', 'cameroonian', 'kamerun'],
  canada: ['ca', 'can', 'canada', 'canadian', 'canadien', 'kanada'],
  central_african_republic: ['cf', 'caf', 'central african republic', 'car'],
  cape_verde: ['cv', 'cpv', 'cape verde', 'cabo verde', 'cap vert'],
  cayman_islands: ['cayman', 'cayman islands'],
  chad: ['td', 'tcd', 'chad', 'tchad', 'chadian'],
  chile: ['cl', 'chl', 'chile', 'chilean', 'chileno'],
  china: 'chinese',
  cocos_islands: ['cc', 'cck', 'cocos', 'keeling', 'cocos islands'],
  colombia: ['co', 'col', 'colombia', 'colombian', 'colombienne'],
  comoros: ['km', 'com', 'comoros', 'comorian'],
  congo: ['cg', 'cd', 'congo', 'congolese', 'zaire', 'cod', 'cog', 'drc',
          'congo kinshasa', 'congo brazzaville', 'democratic congo'],
  cook_islands: ['ck', 'cok', 'cook islands', 'rarotonga'],
  costa_rica: ['cr', 'cri', 'costa rica', 'costarrican', 'ticos'],
  croatia: 'croatian',
  cuba: ['cu', 'cub', 'cuba', 'cuban', 'cubano'],
  curacao: ['cw', 'cuw', 'curacao', 'curaçao', 'antilles',
            'netherlands antilles'],
  cyprus: ['cy', 'cyp', 'cyprus', 'cypriot', 'kibris', 'kypros'],
  czechia: 'czech',
  denmark: 'danish',
  djibouti: ['dji', 'djibouti', 'djiboutian'],
  dominica: ['dm', 'dma', 'dominica'],
  dominican_republic: ['do', 'dom', 'dominican republic', 'dominican',
                       'santo domingo'],
  ecuador: ['ec', 'ecu', 'ecuador', 'ecuadorian', 'equateur'],
  egypt: ['eg', 'egy', 'egypt', 'egyptian', 'eygpt', 'misr'],
  el_salvador: ['sv', 'slv', 'el salvador', 'salvadoran', 'salvadorean'],
  england: ['uk', 'gb', 'gbr', 'britain', 'great britain', 'united kingdom',
            'england', 'british', 'blighty'],
  equatorial_guinea: ['gq', 'gnq', 'equatorial guinea',
                      'guinea ecuatorial', 'malabo'],
  eritrea: ['er', 'eri', 'eritrea', 'eritrean'],
  estonia: 'estonian',
  ethiopia: ['eth', 'ethiopia', 'ethiopian', 'abyssinia'],
  falkland_islands: ['fk', 'flk', 'falkland', 'falklands', 'malvinas'],
  fiji: ['fj', 'fji', 'fiji', 'fijian', 'viti'],
  finland: 'finnish',
  faroe_islands: 'faroese',
  france: 'french',
  french_guiana: ['gf', 'guf', 'french guiana', 'guyane', 'guiana'],
  french_polynesia: ['pf', 'pyf', 'french polynesia', 'tahiti', 'tahitian',
                     'papeete'],
  gabon: ['gab', 'gabon', 'gabonese'],
  gambia: ['gm', 'gmb', 'gambia', 'gambian', 'banjul'],
  georgia: 'georgian',
  germany: 'german',
  ghana: ['gh', 'gha', 'ghana', 'ghanaian', 'accra'],
  gibraltar: ['gi', 'gib', 'gibraltar', 'gibraltarian', 'llanito'],
  greece: 'greek',
  greenland: 'kalaallisut',
  grenada: ['gd', 'grd', 'grenada', 'grenadian'],
  guadeloupe: ['gp', 'glp', 'guadeloupe'],
  guam: ['gu', 'gum', 'guam', 'guamanian', 'chamorro'],
  guatemala: ['gt', 'gtm', 'guatemala', 'guatemalan', 'chapin'],
  guernsey: ['gg', 'ggy', 'guernsey', 'channel islands'],
  guinea: ['gn', 'gin', 'guinea', 'guinean', 'guinee'],
  guinea_bissau: ['gw', 'gnb', 'guinea bissau', 'bissau',
                  'portuguese guinea'],
  guyana: ['gy', 'guy', 'guyana', 'guyanese', 'british guiana'],
  haiti: 'haitian_creole',
  honduras: ['hn', 'hnd', 'honduras', 'honduran'],
  hong_kong: ['hk', 'hkg', 'hong kong', 'hongkong', 'sar china'],
  hungary: 'hungarian',
  india: ['in', 'ind', 'india', 'indian', 'bharat', 'hindustan'],
  indonesia: 'indonesian',
  iran: 'persian',
  iraq: ['iq', 'irq', 'iraq', 'iraqi', 'mesopotamia'],
  ireland: 'irish',
  isle_of_man: ['im', 'imn', 'isle of man', 'mann', 'ellan vannin'],
  israel: 'hebrew',
  british_indian_ocean_territory: ['io', 'iot', 'british indian ocean territory', 'chagos islands'],
  iceland: 'icelandic',
  italy: 'italian',
  ivory_coast: ['ci', 'civ', 'ivory coast', 'cote divoire', 'côte divoire',
                'cote ivoire', 'ivoire'],
  jamaica: ['jm', 'jam', 'jamaica', 'jamaican', 'jamaika'],
  japan: 'japanese',
  jersey: ['je', 'jea', 'jersey', 'sark'],
  jordan: ['jo', 'jor', 'jordan', 'jordanian', 'hashemite'],
  kazakhstan: 'kazakh',
  kenya: ['ke', 'ken', 'kenya', 'kenyan', 'nairobi'],
  kiribati: ['kiribati', 'gilbert islands'],
  kosovo: ['xk', 'kosovo', 'kosova', 'kosovar', 'dardania'],
  kuwait: ['kw', 'kwt', 'kuwait', 'kuwaiti', 'kuweit'],
  kyrgyzstan: 'kirghiz',
  laos: 'lao',
  latvia: 'latvian',
  lebanon: ['lb', 'lbn', 'lebanon', 'lebanese', 'liban'],
  lesotho: ['ls', 'lso', 'lesotho', 'basutoland', 'basotho'],
  liberia: ['lr', 'lbr', 'liberia', 'liberian'],
  libya: ['ly', 'lby', 'libya', 'libyan', 'libie'],
  liechtenstein: ['li', 'lie', 'liechtenstein', 'vaduz'],
  lithuania: 'lithuanian',
  luxembourg: 'luxembourgish',
  macao: ['mo', 'mac', 'macau', 'macao', 'macanese'],
  madagascar: 'malagasy',
  malawi: ['mw', 'mwi', 'malawi', 'malawian', 'nyasaland'],
  malaysia: 'malay',
  maldives: ['mv', 'mdv', 'maldives', 'maldivian', 'maldive'],
  mali: ['ml', 'mli', 'mali', 'malian', 'bamako'],
  malta: 'maltese',
  martinique: ['mq', 'mtq', 'martinique', 'martiniquais'],
  mauritania: ['mr', 'mrt', 'mauritania', 'mauritanian', 'maure'],
  mauritius: ['mu', 'mus', 'mauritius', 'mauritian', 'ile maurice'],
  mexico: ['mx', 'mex', 'mexico', 'mexican', 'mexicano', 'méxico'],
  micronesia: ['fm', 'fsa', 'micronesia', 'micronesian'],
  moldova: 'romanian',
  monaco: ['mc', 'mco', 'monaco', 'monacan', 'monte carlo', 'monegasque'],
  mongolia: 'mongolian',
  montenegro: ['me', 'mne', 'montenegro', 'montenegrin', 'crna gora'],
  montserrat: ['msr', 'montserrat', 'montserratian'],
  morocco: ['ma', 'mar', 'morocco', 'moroccan', 'maroc'],
  mozambique: ['mz', 'moz', 'mozambique', 'mozambican', 'mocambique'],
  myanmar: ['mm', 'mmr', 'myanmar', 'burma'],
  namibia: ['na', 'nam', 'namibia', 'namibian', 'south west africa'],
  nauru: ['nr', 'nru', 'nauru', 'nauruan', 'pleasant island'],
  nepal: 'nepali',
  netherlands: 'dutch',
  new_caledonia: ['nc', 'ncl', 'new caledonia', 'kanaky',
                  'nouvelle caledonie'],
  new_zealand: ['nz', 'nzl', 'new zealand', 'kiwi', 'aotearoa', 'enzed'],
  nicaragua: ['ni', 'nic', 'nicaragua', 'nicaraguan', 'nica'],
  niger: ['ne', 'ner', 'niger', 'nigerien'],
  nigeria: ['ng', 'nga', 'nigeria', 'nigerian', 'naija'],
  niue: ['nu', 'niu', 'niue', 'niuean'],
  norfolk_island: ['nf', 'nfk', 'norfolk', 'norfolk island'],
  north_korea: ['kp', 'prk', 'north korea', 'dprk', 'pyongyang'],
  north_macedonia: 'macedonian',
  northern_mariana: ['mp', 'mnp', 'northern mariana', 'saipan', 'tinian'],
  norway: 'norwegian',
  oman: ['om', 'omn', 'oman', 'omani', 'muscat', 'maskat'],
  pakistan: ['pk', 'pak', 'pakistan', 'pakistani'],
  palau: ['pw', 'plw', 'palau', 'palaun', 'belau'],
  palestine: ['ps', 'pse', 'palestine', 'palestinian', 'west bank', 'gaza'],
  panama: ['pa', 'panama', 'panamanian'],
  papua_new_guinea: ['pg', 'png', 'papua', 'papua new guinea', 'niugini'],
  paraguay: ['py', 'pry', 'paraguay', 'paraguayan'],
  peru: ['pe', 'peru', 'peruvian', 'perou', 'perú'],
  philippines: 'filipino',
  pitcairn: ['pn', 'pcn', 'pitcairn'],
  poland: 'polish',
  portugal: 'portuguese',
  puerto_rico: ['pr', 'pri', 'puerto rico', 'boricua', 'borinquen'],
  qatar: ['qa', 'qat', 'qatar', 'qatari', 'doha'],
  reunion: ['re', 'reu', 'reunion', 'réunion', 'ile de la reunion'],
  romania: 'romanian',
  russia: 'russian',
  rwanda: 'kinyarwanda',
  saudi_arabia: ['sa', 'sau', 'saudi', 'saudi arabia', 'ksa', 'arabia',
                 'arabian peninsula'],
  senegal: ['sn', 'sen', 'senegal', 'senegalese', 'dakar'],
  serbia: 'serbian',
  seychelles: ['sc', 'syc', 'seychelles', 'seychellois', 'sechellen'],
  sierra_leone: ['sl', 'sle', 'sierra leone', 'freetown'],
  singapore: ['sg', 'sgp', 'singapore', 'singaporean', 'singapura'],
  sint_maarten: ['sx', 'smx', 'sint maarten', 'st maarten', 'saint martin'],
  slovakia: 'slovak',
  slovenia: 'slovenian',
  solomon_islands: ['sb', 'slb', 'solomon', 'solomon islands'],
  somalia: 'somali',
  south_africa: ['za', 'zaf', 'south africa', 'suid afrika', 'rsa',
                 'south african'],
  south_georgia: ['gs', 'sgs', 'south georgia', 'sandwich islands'],
  south_korea: 'korean',
  south_sudan: ['ss', 'ssd', 'south sudan', 'southern sudan', 'juba'],
  spain: 'spanish',
  sri_lanka: ['lk', 'lka', 'sri lanka', 'ceylon', 'serendib'],
  sudan: ['sd', 'sud', 'sudan', 'sudanese', 'nubia'],
  suriname: ['sr', 'suriname', 'surinam', 'surinamese', 'dutch guiana'],
  svalbard: ['sj', 'sjm', 'svalbard', 'jan mayen', 'spitsbergen'],
  swaziland: 'swati',
  sweden: 'swedish',
  switzerland: 'swiss_german',
  syria: ['sy', 'syr', 'syria', 'syrian', 'sham'],
  taiwan: ['tw', 'twn', 'taiwan', 'formosa', 'roc taiwan', 'taiwanese'],
  tajikistan: 'tajik',
  tanzania: ['tz', 'tza', 'tanzania', 'tanzanian', 'zanzibar'],
  thailand: 'thai',
  timor_leste: ['tl', 'tls', 'timor', 'east timor', 'timor leste'],
  togo: ['tg', 'tgo', 'togo', 'togolese', 'lome'],
  tokelau: ['tk', 'tkl', 'tokelau'],
  tonga: ['to', 'ton', 'tonga', 'tongan', 'friendly islands'],
  trinidad: ['tt', 'tto', 'trinidad', 'tobago', 'trinidad and tobago',
             'trinbagonian'],
  tunisia: ['tn', 'tun', 'tunisia', 'tunisian', 'tunesien'],
  turkey: 'turkish',
  turkmenistan: 'turkmen',
  turks_caicos: ['tc', 'tca', 'turks', 'turks and caicos', 'caicos'],
  tuvalu: ['tuv', 'tuvalu', 'ellice islands'],
  uganda: ['ug', 'uga', 'uganda', 'ugandan', 'buganda'],
  ukraine: 'ukrainian',
  united_arab_emirates: ['ae', 'are', 'uae', 'united arab emirates',
                         'emirates', 'emirati', 'trucial'],
  united_states: ['us', 'usa', 'united states', 'america', 'american',
                  'u s a', 'stateside', 'yankee', 'yankees', 'murica'],
  uruguay: ['uy', 'ury', 'uruguay', 'uruguayan'],
  uzbekistan: 'uzbek',
  saint_helena_ascension_tristan_da_cunha: ['sh', 'shn', 'saint helena', 'ascension', 'tristan da cunha'],
  saint_kitts_and_nevis: ['kn', 'kna', 'saint kitts and nevis', 'saint kitts', 'nevis'],
  saint_lucia: ['lc', 'lca', 'saint lucia', 'st lucia'],
  saint_pierre_and_miquelon: ['pm', 'spm', 'saint pierre and miquelon', 'saint pierre', 'miquelon'],
  saint_vincent_and_the_grenadines: ['vc', 'vct', 'saint vincent and the grenadines', 'saint vincent', 'the grenadines'],
  san_marino: ['sm', 'smr', 'san marino', 'sanmarino'],
  sao_tome_and_principe: ['st', 'stp', 'sao tome and principe', 'sao tome', 'principe'],
  united_states_minor_outlying_islands: ['um', 'umi', 'united states minor outlying islands', 'us minor outlying islands'],
  british_virgin_islands: ['vg', 'vgb', 'british virgin islands', 'british virgin-islands'],
  mayotte: ['yt', 'myt', 'mayotte'],
  vanuatu: ['vu', 'vut', 'vanuatu', 'ni vanuatu', 'new hebrides'],
  vatican: ['va', 'vat', 'vatican', 'holy see', 'papal state'],
  venezuela: ['ve', 'ven', 'venezuela', 'venezuelan', 'venezolano'],
  vietnam: 'vietnamese',
  virgin_islands: ['vi', 'vir', 'virgin islands', 'st thomas', 'st croix'],
  wallis_futuna: ['wf', 'wlf', 'wallis', 'futuna', 'wallis and futuna'],
  western_sahara: ['eh', 'esh', 'western sahara', 'sahrawi', 'saguia'],
  yemen: ['ye', 'yem', 'yemen', 'yemeni', 'yemenite'],
  zambia: ['zm', 'zmb', 'zambia', 'zambian', 'barotseland'],
  zimbabwe: ['zw', 'zwe', 'zimbabwe', 'zimbabwean', 'rhodesia']
};
// ---------------------------------------------------------------------------
// Name normalization
// ---------------------------------------------------------------------------

function stripAccents(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// "lang_xx" files are language slugs, "loca_xx"/"local_xx" are local slugs
const SLUG_PREFIXES = {
  lang: 'lang', language: 'lang',
  loca: 'loca', local: 'loca'
};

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

  m = t.match(/^(\d{2})(s|er)?$/);                // 80, 80s, 80er, 00s, 20s
  if (m) {
    // This corpus uses 00s = 2000s, 10s = 2010s, and 20s = 1920s;
    // 30s–90s map to their twentieth-century decades. Full 2020s is explicit.
    const yy = parseInt(m[1], 10);
    const year = yy === 0 ? 2000 : yy === 10 ? 2010 : 1900 + yy;
    return `${year}s`;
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

/** Full normalization: name, tokens, and the "lang_/loca_" slug (if any) */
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

  // Some source lists duplicate a complete decade token without a separator
  // (for example 80s80s). Collapse only recognized decade repetitions; do not
  // apply generic repeated-half folding to real words such as berber/chachacha.
  if (tokens.length === 1) {
    const repeated = tokens[0].match(/^(.+)\1$/);
    if (repeated && decadeToken(repeated[1])) tokens[0] = repeated[1];
  }

  // Italian decade labels such as anni_80 / anni_90 are the same decade
  // playlists as 80s / 90s, not separate names.
  if (tokens.length === 2 && ['anni', 'anos', 'annees'].includes(tokens[0])) {
    const decade = decadeToken(tokens[1]);
    if (decade) tokens = [decade];
  }

  // Slug detection BEFORE any token stripping. The explicit "lang" /
  // "language" / "loca" prefixes may carry a multi-word alias, e.g.
  // loca_united_states. "local" is less specific and only accepts a
  // one-token code so ordinary names such as local_news remain playlists.
  let slug = null;
  if (tokens.length >= 2 && ['lang', 'language', 'loca'].includes(tokens[0])) {
    slug = {
      kind: SLUG_PREFIXES[tokens[0]],
      code: tokens.slice(1).join(' '),
      prefix: tokens[0]
    };
  } else if (tokens.length === 2 && tokens[0] === 'local') {
    slug = { kind: 'loca', code: tokens[1], prefix: 'local' };
  }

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
    if (dec) return { norm: dec, rawStripped, tokens: [dec], slug };
  }

  const norm = tokens.join(' ');
  return { norm, rawStripped, tokens, slug };
}

// ---------------------------------------------------------------------------
// Slug understanding: alias indexes
// ---------------------------------------------------------------------------

/**
 * Turn the family tables into lookup indexes (alias → canonical family).
 * A country entry that is a string ("germany: 'german'") is registered
 * UNDER the language family's key, so files resolved through either index
 * land in the SAME union-find family (de ≡ ger ≡ deu ≡ germany ≡ german).
 */
function buildAliasIndexes() {
  const langFam = new Map();
  for (const [key, val] of Object.entries(LANG_FAMILIES)) {
    langFam.set(key, val.slice());
  }

  const countryFam = new Map();
  for (const [key, val] of Object.entries(COUNTRY_FAMILIES)) {
    if (Array.isArray(val)) countryFam.set(key, val.slice());
    else if (langFam.has(val)) countryFam.set(val, langFam.get(val).slice());
    // dangling pointer → silently ignored
  }

  const langIndex = new Map();
  for (const [canon, aliases] of langFam) {
    for (const a of aliases) if (!langIndex.has(a)) langIndex.set(a, canon);
  }
  const countryIndex = new Map();
  for (const [canon, aliases] of countryFam) {
    for (const a of aliases) if (!countryIndex.has(a)) countryIndex.set(a, canon);
  }
  return { langIndex, countryIndex };
}

const { langIndex, countryIndex } = buildAliasIndexes();
// ISO country codes that share a spelling with a language code, but belong to
// the existing country/language family for explicit loca_* resolution.
countryIndex.set('am', 'armenian');
countryIndex.set('gl', 'kalaallisut');
countryIndex.set('grl', 'kalaallisut');
countryIndex.set('greenland', 'kalaallisut');
countryIndex.set('kalaallit', 'kalaallisut');

/**
 * The slug families a playlist belongs to, from its normalized name:
 *   - "lang_xx" / "language_xx" resolve through the language index
 *     (prefix disambiguates, so lang_bel ≠ lang_ben and lang_sd = Sindhi
 *     even though bare "sd" is blocklisted);
 *   - "loca_xx" / "local_xx" resolve through the country index;
 *   - a bare single-token name resolves through either index; 1–2 letter
 *     names must resolve unambiguously, otherwise they are ignored;
 *   - unknown lang_ / loca_ slugs are ignored instead of becoming playlists;
 *   - multi-word names only match multi-word aliases ("united kingdom").
 */
function slugIdentities(item) {
  const ids = new Set();

  if (item.slug) {
    const idx = item.slug.kind === 'loca' ? countryIndex : langIndex;
    const fam = idx.get(item.slug.code);
    if (fam) ids.add(fam);
    return ids;
  }

  if (item.tokens.length === 1) {
    const t = item.tokens[0];

    // One- and two-letter filenames are treated as codes, not ordinary
    // playlist names. Keep them only when the code is known and unambiguous.
    // The blocklist handles short strings that are also common words/brands.
    if (t.length <= 2) {
      if (BARE_CODE_BLOCKLIST.has(t)) return ids;

      const langFam = langIndex.get(t);
      const countryFam = countryIndex.get(t);
      if (langFam && countryFam && langFam !== countryFam) return ids;

      const fam = langFam || countryFam;
      if (fam) ids.add(fam);
      return ids;
    }

    if (!BARE_CODE_BLOCKLIST.has(t)) {
      const fam = langIndex.get(t) || countryIndex.get(t);
      if (fam) ids.add(fam);
    }
    return ids;
  }

  const fam = langIndex.get(item.norm) || countryIndex.get(item.norm);
  if (fam) ids.add(fam);
  return ids;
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

  // A bare 1–2 character token is a code, not a generic word anchor.
  // Code relationships are handled only by Phase 0's explicit slug-family
  // mapping; this prevents lang_ar (Arabic) from joining loca_ar (Argentina).
  if ([...ta].every(token => token.length <= 2)) return false;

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
// Stream link handling (dedup by stream link, keep the metadata)
// ---------------------------------------------------------------------------

// Treat http://host/x and https://host/x as the same stream?  Most playlist
// collections list the identical encoder once per scheme.
const DEDUP_IGNORE_SCHEME = true;
// Also ignore the "?query" part of links when matching duplicates?
const DEDUP_IGNORE_QUERY = false;

/**
 * Canonical form of a stream link used ONLY for duplicate detection:
 * trimmed, fragment dropped, scheme/host lowercased, http ≡ https
 * (configurable), default ports (:80/:443) dropped, trailing "/" dropped.
 * The ORIGINAL link text is always what gets written to the output.
 */
function canonicalStreamUrl(url) {
  let u = url.trim();
  // Protocol-relative links are equivalent to http/https when schemes are ignored.
  if (u.startsWith('//')) u = `http:${u}`;
  const m = u.match(/^([a-z][a-z0-9+.\-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i);
  if (!m) return u.replace(/#.*$/, '').replace(/\/+$/, '');

  let scheme = m[1].toLowerCase();
  let host = m[2].toLowerCase();
  const pathPart = (m[3] || '').replace(/\/+$/, '');
  const query = DEDUP_IGNORE_QUERY ? '' : (m[4] || '');

  // Drop the default port before optionally equating http and https.
  if (scheme === 'http' && host.endsWith(':80')) host = host.slice(0, -3);
  if (scheme === 'https' && host.endsWith(':443')) host = host.slice(0, -4);
  if (DEDUP_IGNORE_SCHEME && (scheme === 'http' || scheme === 'https')) {
    scheme = 'http';
  }

  return `${scheme}://${host}${pathPart}${query}`;
}

/** The station title of an entry (text after the first comma of #EXTINF) */
function entryTitle(e) {
  if (!e.extinf) return '';
  const c = e.extinf.indexOf(',');
  return c !== -1 ? e.extinf.slice(c + 1).trim() : '';
}

/**
 * Quality of an entry's metadata. Used to decide which duplicate keeps its
 * place: a real stream title wins, then the entry with the most attached
 * lines (#EXTGRP, #EXTVLCOPT …) and the richest #EXTINF attributes.
 */
function metaScore(e) {
  const t = entryTitle(e);
  let s = 0;
  if (t) s += 1000 + Math.min(t.length, 80);
  s += e.extras.length * 25;
  if (e.extinf) s += Math.min(e.extinf.length, 200);
  return s;
}

/**
 * Dedup a list of parsed entries by canonical stream link, keeping the
 * entry with the best metadata (title / attributes / attached lines).
 * Returns { kept, duplicates } – kept is already in first-seen order.
 */
function dedupEntries(entries) {
  const byUrl = new Map(); // canonical url → { best, url, count }
  let duplicates = 0;

  for (const e of entries) {
    const key = canonicalStreamUrl(e.url);
    if (!key) continue;
    const rec = byUrl.get(key);
    if (!rec) {
      byUrl.set(key, { best: e, url: e.url.trim(), count: 1 });
    } else {
      rec.count++;
      duplicates++;
      if (metaScore(e) > metaScore(rec.best)) {
        rec.best = e;
        rec.url = e.url.trim();    // keep the link text of the richer entry
      }
    }
  }
  return { kept: [...byUrl.values()], duplicates };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function isUrlLine(line) {
  const t = line.trim();
  return /^(https?|rtsp|rtmp|mms|udp|file):\/\//i.test(t) || t.startsWith('//');
}

/** Recursively collect playlists, excluding the output directory. */
function collectPlaylistFiles(inputDir, outputDir) {
  const files = [];
  const outputPath = path.resolve(outputDir);

  function visit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      console.warn(`  Warning: could not read directory ${dir}: ${err.message}`);
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.resolve(fullPath) === outputPath) continue;
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        visit(fullPath);
      } else if (entry.isFile() && /\.m3u8?$/i.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }

  visit(inputDir);
  return files.sort((a, b) =>
    path.relative(inputDir, a).localeCompare(path.relative(inputDir, b), undefined,
      { sensitivity: 'base' })
  );
}

/**
 * Parse one m3u into entries that KEEP their metadata:
 *   { extinf:  full "#EXTINF:-1 tvg-id=… ,Title" line (or null),
 *     extras:  attached option lines (#EXTGRP, #EXTVLCOPT, #KODIPROP …),
 *     url:     the stream link }
 */
function parseM3u(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const entries = [];
  let pendingExtinf = null;
  let pendingExtras = [];

  const emit = (url) => {
    entries.push({ extinf: pendingExtinf, extras: pendingExtras, url });
    pendingExtinf = null;
    pendingExtras = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#EXTM3U') || line.startsWith('#EXTENC')) continue;

    if (line.startsWith('#EXTINF:')) {
      if (pendingExtinf) {
        // previous EXTINF never got a URL – keep its metadata with it
        entries.push({ extinf: pendingExtinf, extras: pendingExtras, url: null });
        pendingExtras = [];
      }
      pendingExtinf = line;
      continue;
    }

    if (line.startsWith('#')) {
      // #EXTGRP / #EXTVLCOPT / #KODIPROP / #EXTHTTP … – attached lines may
      // come before or after the #EXTINF of the same entry
      pendingExtras.push(line);
      continue;
    }

    if (isUrlLine(line)) emit(line);
  }

  if (pendingExtinf || pendingExtras.length) {
    entries.push({ extinf: pendingExtinf, extras: pendingExtras, url: null });
  }
  return entries.filter(e => e.url);
}

// ---------------------------------------------------------------------------
// Choose the group name: prefer the clean canonical label
// ---------------------------------------------------------------------------

function cleanBaseName(filename) {
  return path.basename(filename, path.extname(filename))
    .replace(/[_\-\.\+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizedBaseLabel(filename) {
  return stripAccents(path.basename(filename, path.extname(filename)))
    .toLowerCase()
    .replace(/[_\-\.\+]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isBareShortCodeFilename(filename) {
  return /^[a-z]{1,2}$/.test(normalizedBaseLabel(filename));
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

/** Penalty for a non-canonical spelling/descriptor when choosing the label. */
function nameVariantPenalty(clean, item) {
  let penalty = item.attachedDescriptor ? 40 : 0;
  const compactName = stripAccents(clean.toLowerCase()).replace(/[^a-z0-9]/g, '');
  if (item.norm === '1920s' && compactName !== '1920s') penalty += 50;
  const tokens = stripAccents(clean.toLowerCase())
    .replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (TOKEN_SYNONYMS[token] && TOKEN_SYNONYMS[token] !== token) penalty += 30;
  }
  const compact = clean.toLowerCase().replace(/[^a-z0-9]/g, '');
  const repeated = compact.match(/^(.+)\1$/);
  if (repeated && decadeToken(repeated[1])) penalty += 100;
  return penalty;
}

/**
 * Prefer a standalone/canonical label over a joined descriptor or spelling
 * variant. Content is merged regardless of which source supplies the name,
 * so the cleanest label is more useful than simply choosing the biggest file.
 * Station count, file size, and stable comparison break remaining ties.
 */
function chooseBestName(cluster) {
  const descriptive = cluster.filter(item => {
    const base = path.basename(item.file, path.extname(item.file)).toLowerCase();
    const shortBareCode = isBareShortCodeFilename(item.file);
    return !item.slug && !shortBareCode && !/^loca[_-]/i.test(base) && !/^lang(?:uage)?[_-]/i.test(base);
  });
  const candidates = descriptive.length ? descriptive : cluster;

  // If a group consists solely of recognized slug/code filenames, use the
  // resolved family name rather than emitting an opaque code such as "loca_us".
  if (!descriptive.length) {
    const families = new Set();
    for (const item of cluster) for (const family of (item.slugIds || [])) families.add(family);
    if (families.size === 1) {
      return { name: [...families][0], from: cluster[0].file, size: cluster[0].size };
    }
  }

  const ranked = candidates.map(item => {
    const clean = cleanBaseName(item.file);
    return {
      item, clean, size: item.size, entries: item.entries.length,
      penalty: nameVariantPenalty(clean, item)
    };
  });

  ranked.sort((a, b) =>
    a.penalty - b.penalty ||                             // 1. canonical spelling
    cleanlinessScore(b.clean) - cleanlinessScore(a.clean) || // 2. cleaner label
    a.clean.length - b.clean.length ||                   // 3. shorter label
    b.entries - a.entries ||                             // 4. most stations
    b.size - a.size ||                                   // 5. biggest source
    a.clean.localeCompare(b.clean)                       // 6. stable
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

/**
 * Fold a joined-on generic descriptor onto an existing base playlist name.
 * Examples: jazzradio → jazz, newsradio → news, lovesongs → love.
 * This is deliberately conditional: the stripped base must itself exist as
 * a playlist in the input corpus, and must be at least four characters long.
 * Genre compounds such as afropop, punkrock, and rockabilly are not touched.
 */
function applyAttachedDescriptorAliases(items) {
  const knownNames = new Set(
    items.map(item => item.norm.replace(/\s+/g, ''))
  );
  const descriptors = [
    'stations', 'station', 'playlist', 'classics', 'classic', 'oldies',
    'radio', 'music', 'musique', 'muzik', 'muziek', 'muzika', 'musica',
    'songs', 'song', 'hits', 'mix'
  ];

  for (const item of items) {
    if (!item.norm || item.tokens.length !== 1) continue;
    const compact = item.norm.replace(/\s+/g, '');

    for (const suffix of descriptors) {
      if (!compact.endsWith(suffix)) continue;
      const stem = compact.slice(0, -suffix.length);
      if (stem.length < 4) continue;

      const base = normalizeParts(`${stem}.m3u`);
      if (!knownNames.has(base.norm.replace(/\s+/g, ''))) continue;

      item.norm = base.norm;
      item.rawStripped = base.rawStripped;
      item.tokens = base.tokens;
      item.slug = base.slug;
      item.attachedDescriptor = suffix;
      break;
    }
  }
}

/** Serialize one deduped entry back to playlist lines */
function entryLines(e) {
  const lines = [];
  lines.push(e.extinf || `#EXTINF:-1,${entryTitle(e) || e.url.trim()}`);
  for (const x of e.extras) lines.push(x);
  lines.push(e.url.trim());
  return lines;
}

function writePlaylist(outPath, kept) {
  const sorted = kept.slice().sort((a, b) => {
    const ta = entryTitle(a.best) || a.url;
    const tb = entryTitle(b.best) || b.url;
    return ta.localeCompare(tb, undefined, { sensitivity: 'base' }) ||
           a.url.localeCompare(b.url);
  });
  const lines = ['#EXTM3U'];
  for (const rec of sorted) lines.push(...entryLines(rec.best));
  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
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

  if (path.resolve(inputDir) === path.resolve(outputDir)) {
    console.error('Error: output-dir must be different from input-dir.');
    process.exit(1);
  }

  const files = collectPlaylistFiles(inputDir, outputDir);
  const sourceFilesScanned = files.length;

  if (files.length === 0) {
    console.error('No .m3u / .m3u8 files found.');
    process.exit(1);
  }

  console.log(`Found ${files.length} playlist files. Clustering similar names…\n`);

  // Load, measure and parse every playlist once
  const items = files.map(file => {
    const item = { file, norm: '', rawStripped: '', entries: [], size: 0,
                   tokens: [], slug: null, slugIds: null };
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
    item.tokens = parts.tokens;
    item.slug = parts.slug;
    return item;
  });

  // Joined generic descriptors (radio/music/hits/etc.) only fold onto a
  // base when that exact base playlist also exists in the source corpus.
  applyAttachedDescriptorAliases(items);

  // Precompute comparison data
  for (const it of items) {
    it.stripped = it.norm.replace(/\s+/g, '');
    it.tokenSet = new Set(it.tokens);
    it.bigrams = bigramSetOfTokens(it.tokens);
    it.slugIds = slugIdentities(it);
  }

  // Explicit lang_*/loca_* slugs and bare 1–2 letter names are code files.
  // Do not emit a standalone playlist when their meaning is unknown or
  // ambiguous; recognized codes are kept and joined to their family globally,
  // even when the matching files live in different subdirectories.
  const skippedSlugFiles = [];
  const acceptedItems = [];
  for (const item of items) {
    const rawBaseName = path.basename(item.file, path.extname(item.file));
    const hasExplicitSlugPrefix = /^(?:lang|loca)[_-]/i.test(rawBaseName);
    const isExplicitSlug = hasExplicitSlugPrefix || Boolean(item.slug && !['local', 'language'].includes(item.slug.prefix));
    const isShortBareCode = !hasExplicitSlugPrefix && !item.slug &&
      isBareShortCodeFilename(item.file);
    if ((isExplicitSlug || isShortBareCode) && item.slugIds.size === 0) {
      skippedSlugFiles.push(item.file);
      continue;
    }
    acceptedItems.push(item);
  }
  items.length = 0;
  items.push(...acceptedItems);

  if (skippedSlugFiles.length) {
    console.log(`Ignored ${skippedSlugFiles.length} unknown/ambiguous slug or 1–2 letter file(s):`);
    for (const file of skippedSlugFiles) console.log(`  - ${path.relative(inputDir, file)}`);
    console.log('');
  }

  // --- union-find ----------------------------------------------------------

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

  // --- Phase 0: slug understanding -----------------------------------------
  // "lang_cs" ≡ "lang_cze" ≡ "cz" ≡ "czech" ≡ "cesky" (czech family),
  // "loca_no" ≡ "no" ≡ "norway" ≡ "norsk" (norwegian family), etc.
  const familyBuckets = new Map(); // family → first item index
  let slugFiles = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].slugIds.size === 0) continue;
    slugFiles++;
    for (const fam of items[i].slugIds) {
      const prev = familyBuckets.get(fam);
      if (prev === undefined) familyBuckets.set(fam, i);
      else union(prev, i);
    }
  }
  if (slugFiles) {
    console.log(`Slug resolution: ${slugFiles} files joined ${familyBuckets.size} code families (lang_*, loca_*, bare ISO codes).\n`);
  }

  // --- Phase 1: exact + typo/variant-level matches (transitive) ------------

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

  // --- Merge each filename group; deduplication stays within that group ---

  const totalSourceEntries = items.reduce((sum, item) => sum + item.entries.length, 0);
  let mergedCount = 0;
  let singletonCount = 0;
  let totalEntriesOut = 0;
  let duplicatesDropped = 0;

  fs.mkdirSync(outputDir, { recursive: true });

  // Remove stale playlist outputs from a previous run. The input folder and
  // its subfolders are never cleaned or modified.
  for (const f of fs.readdirSync(outputDir)) {
    if (/\.m3u8?$/i.test(f)) {
      try { fs.unlinkSync(path.join(outputDir, f)); } catch { /* ignore */ }
    }
  }

  const usedNames = new Set();
  const expectedFiles = new Map();

  for (const cluster of clusters) {
    const best = chooseBestName(cluster);
    const allEntries = [];
    for (const item of cluster) allEntries.push(...item.entries);

    // This is the only stream deduplication step. It applies to this output
    // playlist alone; other filename groups may keep the same stream URL.
    const { kept, duplicates } = dedupEntries(allEntries);
    duplicatesDropped += duplicates;
    totalEntriesOut += kept.length;

    let outName = best.name;
    if (usedNames.has(outName)) {
      let k = 2;
      while (usedNames.has(`${outName}-${k}`)) k++;
      outName = `${outName}-${k}`;
    }
    usedNames.add(outName);

    const outPath = path.join(outputDir, `${outName}.m3u`);
    writePlaylist(outPath, kept);
    expectedFiles.set(`${outName}.m3u`, kept.length);

    const originalNames = cluster.map(item => path.basename(item.file));
    if (cluster.length > 1) {
      mergedCount++;
      console.log(`✓ Merged ${cluster.length} playlists → ${outName}.m3u`);
      console.log(`    named after: ${path.relative(inputDir, best.from)} (${formatSize(best.size)})`);
      console.log(`    from: ${cluster.map(item => path.relative(inputDir, item.file)).join(', ')}`);
      console.log(`    stations: ${kept.length}` +
        (duplicates ? ` (within-playlist duplicates dropped: ${duplicates})` : '') + '\n');
    } else {
      singletonCount++;
      console.log(`✓ ${outName}.m3u: ${kept.length} stations` +
        (duplicates ? ` (within-playlist duplicates dropped: ${duplicates})` : ''));
    }
  }

  // Verify each output independently. Do NOT share a Set between files:
  // repeated streams across different playlists are intentional and valid.
  let outputDuplicateCheck = 0;
  for (const [fileName, expectedCount] of expectedFiles) {
    const entries = parseM3u(path.join(outputDir, fileName));
    const fileKeys = new Set();
    let fileDuplicates = 0;

    for (const rec of entries) {
      const key = canonicalStreamUrl(rec.url);
      if (fileKeys.has(key)) fileDuplicates++;
      else fileKeys.add(key);
    }

    outputDuplicateCheck += fileDuplicates;
    if (fileDuplicates || entries.length !== expectedCount) {
      throw new Error(
        `Output verification failed for ${fileName}: ` +
        `${fileDuplicates} duplicate references; ${entries.length}/${expectedCount} entries found.`
      );
    }
  }

  console.log('────────────────────────────────────────');
  console.log(`Source files discovered  : ${sourceFilesScanned}`);
  console.log(`Unknown/ambiguous codes skipped: ${skippedSlugFiles.length}`);
  console.log(`Playlists retained       : ${items.length}`);
  console.log(`Filename groups formed   : ${clusters.length}`);
  console.log(`Groups merged            : ${mergedCount}`);
  console.log(`Groups left as singletons: ${singletonCount}`);
  console.log(`Output playlists         : ${expectedFiles.size}`);
  console.log(`Stream references in     : ${totalSourceEntries}`);
  console.log(`Stream references out    : ${totalEntriesOut}`);
  console.log(`Within-playlist duplicates removed: ${duplicatesDropped}`);
  console.log(`Within-playlist duplicates found  : ${outputDuplicateCheck}`);
  console.log(`Cross-playlist repeats  : allowed`);
  console.log(`Output directory         : ${outputDir}`);
  console.log(`Elapsed                  : ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('────────────────────────────────────────');
}

main();
