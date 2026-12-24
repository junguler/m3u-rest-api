#!/usr/bin/env node
/**
 * merge-similar-playlists.js — zero dependencies
 *
 * Usage: node merge-similar-playlists.js [input-dir] [output-dir] (no flags needed)
 *
 * Overrides: --min=N  --null=N (0 = off)  --max-playlists=N  --no-prune
 *
 * 1. IDENTITY  Names that mean the same thing get the same key: ISO codes and
 *              demonyms, spellings/typos, filler words, plurals, decades,
 *              word order. No prefix or chained fuzzy matching.
 * 2. TYPOS     A one-edit variant joins a much bigger name (logged).
 * 3. FOLDING   A compound list with fewer than --min stations is poured into
 *              its parent(s): speed_metal -> metal, french_rap -> french + rap.
 * 4. CONTENT   Lists holding (nearly) the same links are combined.
 *
 * Pruning      also drops lists under --min whose links ALL exist in other
 *              lists, so an endpoint disappears but no station is lost.
 *
 * Null list    lists with fewer than --null stations are not written on their own;
 *              their stations go into null.m3u (nothing is removed).
 *
 * Links are unique within each file; the same link may be in several files.
 * merge-map.json records where every source file went (use it for API aliases).
 */
'use strict';
const fs = require('fs');
const path = require('path');

// ----- tune these ----------------------------------------------------------
const DEFAULT_MIN = 100;       // compound lists smaller than this get folded
const DEFAULT_NULL = 10;       // lists smaller than this go into null.m3u
const DEFAULT_PRUNE = true;    // drop small lists whose links all exist elsewhere
const MAX_PLAYLISTS = 0;       // Optional cap; 0 = OFF (unlimited). Set to 500 to cap at 499 + null.m3u.
const SAME_CONTENT = 0.8;      // link-set Jaccard that means "same playlist"
const CONTENT_MIN_LINKS = 5;   // don't judge content on tiny lists
const TYPO_MIN_BIG = 10;       // the correct spelling needs this many stations
const TYPO_RATIO = 4;          // ...and this many times more than the typo

// Whole names that must never be typo-merged into each other
const KEEP_APART = new Set(['chillout', 'iceland', 'ireland', 'county', 'country', 'island',
  'chilli', 'chill', 'classic', 'classical', 'gothic', 'gospel', 'austria',
  'australia', 'niger', 'nigeria', 'slovak', 'slovene', 'indian', 'indiana',
  'swing', 'sing', 'trash', 'thrash', 'metal', 'mental', 'dance', 'trance']);

// Multi-word names that are ONE concept (applied first)
const PHRASES = [
  [/\b(drum (and |n )?(and )?bass|dnb|d n b)\b/g, 'drumnbass'],
  [/\brock ?(and|n)? ?roll\b|\brock n roll\b/g, 'rocknroll'],
  [/\b(r ?(and|n)? ?b|rhythm (and |n )?blues)\b/g, 'rnb'],
  [/\bhip ?hop\b|\bhip hip\b/g, 'hiphop'],
  [/\blo ?fi\b/g, 'lofi'], [/\bchill ?out\b/g, 'chillout'],
  [/\bmusic ?(?=(pop|regional|en)\b)/g, ''], [/\bpast decades\b/g, 'decades'],
  [/\btop ?(\d+)\b/g, 'top$1'], [/\b24 ?7\b/g, '247'],
  [/\beasy (listening|listning|listen)\b/g, 'easylistening'],
  [/\bin the mix\b/g, 'inthemix'],
  [/\bunited kingdom\b/g, 'england'], [/\buk\b/g, 'england'],
  [/\bnative american\b/g, 'nativeamerican'],
  [/\bx mas\b/g, 'christmas'], [/\bchildren s\b/g, 'children'],
  [/\bt rkiye\b/g, 'turkish'], [/\bbaden wurttemberg\b/g, 'baden wuerttemberg'],
  // usa_texas = texas (states only; georgia stays apart from the country)
  [/\busa (?=(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new ?hampshire|new ?jersey|new ?mexico|new ?york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming)\b)/g, ''],
  [/\bnew (york|jersey|mexico|england|hampshire|orleans|age|wave|westminster)\b/g, 'new$1'],
  [/\bold (school|time)\b/g, 'old$1'],
  [/\b(latin|latino|south|north|central) america(n|na|no)?\b/g, '$1america'],
  [/\b(west|east) coast\b/g, '$1coast'],
  [/\b(k|j|c|synth|brit|euro|afro|indie) (pop|rock)\b/g, '$1$2'],
  [/\b(death|metal|grind|night|hard|speed) core\b/g, '$1core'],
  [/\bsmooth ?jazz( jazz)?\b/g, 'smoothjazz']
];

// Single-word spellings and typos -> canonical
const SYNONYMS = {};
for (const [good, bad] of Object.entries({
  // popular name: every other spelling that folds into it
  alternative: 'alt alternativ alternatif alternativo alternitive alternate',
  christian: 'chistian cristian cristiana christan cristiano christ',
  contemporary: 'contempary contemporany',
  reggaeton: 'raggaeton reggeaton reggaet',
  reggae: 'regge raggae',
  christmas: 'xmas navidad weihnachtslieder',
  electronic: 'electronica elektronik electronical eletronic eletronica',
  electro: 'elektro eletro',
  classical: 'clasical clasica klassik classique',
  instrumental: 'instrumentals',
  romantic: 'romantica romanticas romantik romance',
  news: 'noticias nachrichten actualites',
  sports: 'sport deportes spor',
  folk: 'folklor folklore folclor folclore folkloric folkmusik',
  love: 'amor',
  jazz: 'jazzy',
  oldies: 'oldie',
  relax: 'relaxing relaxation',
  portuguese: 'portoguese portu portuguesa',
  french: 'francaise frances',
  italian: 'italiana talian',
  german: 'deutsche deutscher deutch',
  turkish: 'turkisch turkiye',
  balkan: 'balcan',
  cumbia: 'kumbia',
  ethnic: 'etnic ehthnic ethno etno',
  kompa: 'konpa',
  hungary: 'hungaria hungarian',
  azores: 'acores',
  chillout: 'chill chil',
  blues: 'blue',
  hits: 'hit hitradio',
  remixes: 'remix',
  decades: 'years',
  drumnbass: 'dnb drumandbass',
  mix: 'mixed',
  funk: 'funky',
  culture: 'kult cultural',
  local: 'lokal lokalradio',
  greek: 'ellada',
  croatian: 'hrvatska',
  hungarian: 'magyarorszag',
  dutch: 'nederland flammish',
  czech: 'cestina',
  slovak: 'slovensko',
  spanish: 'espa espanish musicen',
  ukrainian: 'ukrayinska ukranian ucrania',
  japanese: 'japanish',
  bulgarian: 'bielgarski',
  greenlandic: 'kalaallisut',
  england: 'gb british',
  united_states_of_america: 'us usa',
  comedy: 'humor humour',
  variety: 'various varied variada varios varoius variouys var',
  uncategorized: 'others',
  information: 'info informativa informacion informaci',
  internet: 'web webradio',
  education: 'educational',
  jewish: 'judaism',
  romani: 'roma',
  gothic: 'goth',
  indie: 'indi',
  light: 'lite',
  hiphop: 'hip hh',
  rnb: 'rb',
  psytrance: 'psy',
  synthpop: 'synthiepop',
  children: 'kinderlieder kids kinder kind',
  school: 'schulerradio',
  creole: 'creol',
  seattle: 'seatle',
  sertanejo: 'sertaneja',
  grupera: 'grupero',
  pirate: 'pirat',
  multikulti: 'multiculti',
  carnival: 'carnaval',
  futbol: 'futebol',
  music: 'muzic muisc',
  violin: 'violon',
  belarusian: 'belarussian belaruskaia',
  latinamerica: 'latinoamerica latinoamericana',
  acapella: 'acappella accapella cappella',
  accordion: 'accordeon',
  acadian: 'acadien',
  acdc: 'ac_dc',
  acoustic: 'acustic',
  aggression: 'agressive aggressive',
  africa: 'afrique',
  arabesque: 'arabesk',
  argentina: 'argentia',
  ballad: 'balada balade ballade ballady ballads',
  baroque: 'barock barocco',
  bible: 'biblica bibel biblical',
  bebop: 'bebob bepop',
  catholic: 'catolic catolica',
  documentary: 'documentaries documentaires documentation',
  easylistening: 'easylisten',
  english: 'engilsh englisg englsih',
  entertainment: 'enterntainment entretenimiento',
  gospel: 'gospell',
  gujarati: 'gujurati',
  nostalgia: 'nostalgie nostalgic nostalji',
  orthodox: 'ortodox orthodoxy orthodoxia',
  ramadan: 'ramadam',
  tropical: 'tropicale tropic',
  tradition: 'trad traditional',
  volksmusik: 'volk volks',
  weather: 'wetter',
  arabic: 'srabic',
  latino: 'latine latina',
  nortena: 'norteno',
  religion: 'religious religous',
  talk: 'talking',
  university: 'universidad universitaria',
})) for (const b of bad.split(' ')) SYNONYMS[b] = good;

const MUSIC = new Set(['music', 'musik', 'musique', 'muzik', 'muziek', 'muzika',
  'musica', 'musiki', 'muzica']);
const GLUE = new Set(['the', 'and', 'n', 'of']);
const TRAILING = new Set(['radio', 'radios', 'station', 'stations', 'playlist',
  'song', 'songs', 'hits', 'hit', 'mix', 'fm', 'online', 'classic', 'classics', 'lang', 'kieli']);

// Bare 2-3 letter FILE names that are safe to read as a language/country.
// (lang_xx and loca_xx files accept every code.)
const BARE_SAFE = new Set(('de deu ger fr fre fra es nl pl pt ru rus tr cz dk gr hu jp ' +
  'jpn cn zh kr ua uk us usa br mx uae ie nz ro bg hr fi sk rs ba ir hin eng en por pol ' +
  'ae at au by ch cl ec el gh gt he hn id il it lv ng ni no pe ph pk pr pri py ' +
  'sg spa th tw va ve wi za ny nyc dc').split(' '));
// Aliases too ambiguous to translate when they appear inside a longer name
const INNER_SKIP = new Set(('latin java creole gaelic jersey jordan kiwi platt pars ' +
  'alba male mann guy chad multi misc other var various min may sun ice cat car').split(' '));
// Words that are no use as a folding parent
const NOT_PARENT = new Set(('new old top the all free live easy hard deep soft city ' +
  'island islands coast school time world art net big best fm 247 in on to my ' +
  'bay park valley beach springs hot cool sound sounds mix hits radio').split(' '));
// Output names (matched against the name with spaces/underscores removed)
const DISPLAY = {
  swissgerman: 'swiss', haitiancreole: 'creole', england: 'united_kingdom', top40pop: 'pop_top40', classic: 'classics',
  drumnbass: 'drum_and_bass', rocknroll: 'rock_n_roll', easylistening: 'easy_listening',
  newwave: 'new_wave', newage: 'new_age', bossanova: 'bossa_nova', bigband: 'big_band',
  triphop: 'trip_hop', newyork: 'new_york', neworleans: 'new_orleans',
  newjersey: 'new_jersey', newmexico: 'new_mexico', newhampshire: 'new_hampshire',
  nativeamerican: 'native_american', northamerica: 'north_america',
  southamerica: 'south_america', latinamerica: 'latin_america', oldschool: 'old_school',
  oldtime: 'old_time', kalaallisut: 'greenlandic', slowjam: 'slow_jams', talknews: 'news_talk'
};
const SPLIT = {};
for (const pair of ('classic rock,hard rock,indie rock,pop rock,post rock,blues rock,' +
  'post punk,deep house,dark techno,dub techno,tech house,italo disco,smooth jazz,' +
  'heavy metal,news talk').split(',')) SPLIT[pair.replace(' ', '')] = pair.split(' ');
// plurals that are the usual name, so never cut to singular
const PLURAL_NAMES = new Set(['news', 'blues', 'hits', 'sports', 'oldies', 'remixes', 'decades']);

// ----- your language / country tables --------------------------------------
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
  belarusian: ['by', 'blr', 'belorussia', 'belorussian'],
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
  united_states_of_america: ['us', 'usa', 'united states', 'united states of america',
                             'america', 'american', 'u s a', 'stateside',
                             'yankee', 'yankees', 'murica'],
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


// ----- naming --------------------------------------------------------------
const FAMILY_KEYS = new Set();
const langIndex = new Map();
const countryIndex = new Map();
for (const [key, list] of Object.entries(LANG_FAMILIES)) {
  FAMILY_KEYS.add(key);
  for (const a of list) if (!langIndex.has(a)) langIndex.set(a, key);
}
for (const [key, val] of Object.entries(COUNTRY_FAMILIES)) {
  const canon = Array.isArray(val) ? key : val;
  FAMILY_KEYS.add(canon);
  const own = key.replace(/_/g, ' ');
  if (!countryIndex.has(own)) countryIndex.set(own, canon);
  for (const a of Array.isArray(val) ? val : LANG_FAMILIES[val] || []) {
    if (!countryIndex.has(a)) countryIndex.set(a, canon);
  }
}
countryIndex.set('am', 'armenian');
countryIndex.set('gl', 'kalaallisut');

// Exact geographic aliases: city, metro-area and state playlists join the
// country family. Keep this list explicit; don't infer countries from fuzzy
// city-name matches. Targets are the canonical families already used above.
const GEO_ALIASES = {
  united_states_of_america: [
    // States and state-level names
    'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado',
    'connecticut', 'delaware', 'florida', 'georgia state', 'hawaii', 'idaho', 'illinois', 'indiana',
    'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland',
    'massachusetts', 'michigan', 'minnesota', 'mississippi', 'missouri',
    'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey',
    'new mexico', 'new york', 'new york state', 'north carolina',
    'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania',
    'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas',
    'utah', 'vermont', 'virginia', 'washington', 'west virginia',
    'wisconsin', 'wyoming', 'ny', 'nyc', 'dc', 'district of columbia', 'usa georgia', 'va', 'wi',
    // Cities and metro-area playlists present in the source tree
    'akron', 'albuquerque', 'amarillo', 'anchorage', 'aspen', 'augusta',
    'atlanta', 'austin', 'baton rouge', 'bakersfield',
    'baltimore', 'boise', 'boston', 'buffalo', 'burlington', 'charleston',
    'charleston sc', 'charlotte', 'charlotte gastonia rock hill',
    'chattanooga', 'chicago', 'cincinnati', 'cleveland', 'columbus',
    'dallas', 'dayton', 'denver', 'detroit', 'durham', 'fargo', 'fresno',
    'greenville new bern jacksonville', 'houston', 'houston galveston',
    'indianapolis', 'jackson',
    'jackson ms', 'jacksonville', 'knoxville', 'louisville', 'madison',
    'miami', 'miami fort lauderdale hollywood', 'milwaukee', 'minneapolis',
    'nashville', 'new orleans', 'new york city', 'usa new york', 'usa new york city',
    'las vegas',
    'orlando', 'philadelphia', 'phoenix', 'portland', 'providence', 'reno',
    'pittsburgh pa', 'richmond', 'riverside', 'sacramento', 'san antonio',
    'san diego', 'san francisco',
    'san jose', 'seattle', 'tampa st petersburg clearwater', 'troy', 'tucson',
    'tulsa', 'washington', 'washington dc', 'wichita', 'buffalo niagara falls',
    'albany schenectady troy', 'allentown', 'allentown bethlehem',
    'raleigh durham'
  ],
  england: [
    'london', 'london gb', 'london united kingdom', 'birmingham', 'bristol'
  ],
  dutch: ['amsterdam', 'amsterdam zuidoost', 'rotterdam'],
  german: ['aachen', 'baden wuerttemberg', 'berlin', 'frankfurt', 'hamburg', 'munich', 'bavaria', 'bavarian', 'frankisch'],
  spanish: ['albacete', 'barcelona', 'bilbao', 'madrid', 'palma', 'catalonia'],
  french: ['paris', 'auvergne rhone alpes'],
  italian: ['alpignano', 'rome'],
  russian: ['moscow', 'moscow ru'],
  turkish: ['istanbul'],
  colombia: ['antioquia', 'anserma', 'bogota', 'bogota dc', 'cali'],
  chile: ['santiago', 'santiago metropolitan'],
  mexico: ['cdmx', 'mexico city', 'chihuahua', 'coahuila', 'guadalajara',
           'jalisco', 'monterrey', 'sinaloa', 'sonora', 'veracruz'],
  portuguese: ['bahia', 'ceara', 'goias', 'paraiba', 'pernambuco',
                'rio de janeiro', 'sao paulo'],
  australia: ['adelaide', 'melbourne', 'melbourne au', 'sydney', 'sydney au'],
  chinese: ['beijing', 'shanghai'],
  egypt: ['cairo', 'cairo eg'],
  canada: ['calgary', 'montreal', 'ontario', 'ottawa', 'quebec', 'toronto', 'vancouver'],
  vietnamese: ['hanoi'],
  finnish: ['helsinki'],
  hong_kong: ['hong kong s'],
  indonesian: ['jakarta'],
  south_africa: ['johannesburg'],
  pakistan: ['karachi', 'lahore'],
  nigeria: ['lagos ng'],
  japanese: ['tokyo'],
  korean: ['seoul'],
  bulgarian: ['sofia capital'],
  greek: ['attica'],
  argentina: ['buenos aires', 'buenos aires fd'],
  estonian: ['harjumaa'],
  azerbaijani: ['baku'],
  congo: ['kinshasa'],
  croatian: ['zagreb'],
  el_salvador: ['san salvador'],
  iraq: ['baghdad'],
  lebanon: ['beirut'],
  peru: ['lima', 'lima pe'],
  paraguay: ['asuncion'],
  saint_lucia: ['castries'],
  saudi_arabia: ['riyadh'],
  sri_lanka: ['colombo'],
  thai: ['bangkok'],
  ivory_coast: ['abidjan']
};
for (const [family, aliases] of Object.entries(GEO_ALIASES)) {
  for (const alias of aliases) {
    // Preserve language codes; explicit place aliases may resolve country-code
    // collisions from this corpus (for example, bare 'va' is Virginia here).
    if (!langIndex.has(alias)) countryIndex.set(alias, family);
  }
}
const lookup = a => langIndex.get(a) || countryIndex.get(a);
// long aliases made of several words ("saudi arabia", "puerto rico")
const MULTI = [...new Set([...langIndex.keys(), ...countryIndex.keys()])]
  .filter(a => a.includes(' ')).sort((a, b) => b.length - a.length);

function decade(t) {
  const words = { twenties: 1920, thirties: 1930, forties: 1940, fifties: 1950,
    sixties: 1960, seventies: 1970, eighties: 1980, nineties: 1990 };
  if (words[t]) return `${words[t]}s`;
  let m = t.match(/^(19\d\d|20\d\d)(s|er)?$/);
  if (m) return `${Math.floor(m[1] / 10) * 10}s`;
  m = t.match(/^(00|10|20|30|40|50|60|70|80|90)(s|er)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  return `${n <= 10 ? 2000 + n : 1900 + n}s`;   // 20s = 1920s in this corpus
}

/** file name -> ordered list of canonical words */
function words(file) {
  let s = path.basename(file, path.extname(file));
  try { s = decodeURIComponent(s); } catch { /* keep as is */ }
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim()
    .replace(/bokm l\b/, 'bokmal')
    .replace(/(\d) (s|er)\b/g, '$1$2')
    .replace(/^(\d\ds)\1$/, '$1')
    .replace(/^(anni|anos|annees) /, '');

  const slug = s.match(/^(lang|language|loca) (.+)$/) || s.match(/^(local) ([a-z]{2,3})$/);
  if (slug) {
    const fam = (slug[1][2] === 'c' ? countryIndex : langIndex).get(slug[2]);
    return [fam || s.replace(/ /g, '')];
  }
  if (s === 'uk') return ['england'];    // bare UK is geographic; lang_uk remains Ukrainian
  // whole name is a known code / demonym
  if (!SYNONYMS[s] && (s.length > 3 || BARE_SAFE.has(s))) {
    const fam = lookup(s);
    if (fam) return [fam];
  }
  if (s.length <= 3) return [decade(s) || SYNONYMS[s] || s.replace(/ /g, '')];

  for (const [re, to] of PHRASES) s = s.replace(re, to);
  for (const a of MULTI) {
    s = s.replace(new RegExp(`\\b${a}\\b`, 'g'), lookup(a));
  }
  let t = s.split(' ').filter(Boolean)
    .map(w => (MUSIC.has(w) ? 'music' : SYNONYMS[w] || w));
  const keep = f => { const n = t.filter(f); if (n.length) t = n; };
  keep(w => !GLUE.has(w));
  keep(w => w !== 'music');
  while (t.length > 1 && TRAILING.has(t[t.length - 1])) t.pop();

  // spaced form, so these fold into their parent like any other compound
  t = t.flatMap(w => SPLIT[w] || w);
  t = t.map(w => decade(w) ||
    (w.length >= 4 && !INNER_SKIP.has(w) && lookup(w)) || w);
  // "rock en spanish" = "spanish rock"
  if (t.length > 1 && t.some(w => FAMILY_KEYS.has(w))) keep(w => w !== 'en' && w !== 'in');
  // official long forms: "bolivarian republic of venezuela" = venezuela
  if (t.includes('republic') && t.some(w => FAMILY_KEYS.has(w))) {
    keep(w => !/^(republic|democratic|bolivarian|islamic|arab|plurinational|state)$/.test(w));
  }
  if (t.includes('plurinational') || t.includes('federation')) {
    if (t.some(w => FAMILY_KEYS.has(w))) keep(w => !/^(plurinational|state|federation)$/.test(w));
  }
  if (t.length > 1 && t.some(w => FAMILY_KEYS.has(w))) keep(w => w !== 'e');
  // any mix of several decades is just "decades"
  if (t.length > 1 && t.every(w => w === 'decades' || /^\d{4}s$/.test(w))) t = ['decades'];
  // "falklands islands" must not become falkland_islands + islands
  return [...new Set(t)].filter((w, i, a) => !a.some(o => o !== w && o.split('_').includes(w)));
}

const keyOf = w => [...w].sort().join(' ');
const nameOf = w => (DISPLAY[w.join('').replace(/_/g, '')] ||
  w.map(x => (x !== 'classic' && DISPLAY[x.replace(/_/g, '')]) || x).join('_')).replace(/[<>:"/\\|?*]/g, '');

// ----- groups --------------------------------------------------------------
function makeGroup(w) {
  return { words: w, key: keyOf(w), entries: new Map(), sources: new Set(), dead: false };
}
function addEntry(g, e) {
  const k = canonicalStreamUrl(e.url);
  if (!k) return;
  const old = g.entries.get(k);
  if (!old || metaScore(e) > metaScore(old)) g.entries.set(k, e);
}
function pour(from, to) {
  for (const e of from.entries.values()) addEntry(to, e);
  for (const s of from.sources) to.sources.add(s);
}

/** true if a and b differ by exactly one insert/delete/substitute/swap */
function oneEdit(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  if (b.length > a.length) return b.slice(i + 1) === a.slice(i);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function collect(dir, outDir, out = []) {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) {
      if (path.resolve(p) !== outDir && d.name !== '.git' && d.name !== 'node_modules') {
        collect(p, outDir, out);
      }
    } else if (/\.m3u8?$/i.test(d.name)) out.push(p);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const flag = args.find(a => a.startsWith('--min='));
  const MIN = flag ? Number(flag.slice(6)) : DEFAULT_MIN;
  const dirs = args.filter(a => !a.startsWith('--'));
  const inDir = path.resolve(dirs[0] || '.');
  const outDir = path.resolve(dirs[1] || path.join(inDir, 'merged'));
  if (inDir === outDir || inDir.startsWith(outDir + path.sep)) {
    console.error('Error: output-dir must not be or contain input-dir.');
    process.exit(1);
  }
  const files = collect(inDir, outDir).sort();
  if (!files.length) { console.error('No .m3u / .m3u8 files found.'); process.exit(1); }

  const parsed = files.map(f => ({ file: path.relative(inDir, f), w: words(f), entries: parseM3u(f) }));

  // jazzradio -> jazz, lovesongs -> love (only if the stem exists)
  const known = new Set(parsed.map(p => keyOf(p.w)));
  for (const p of parsed) {
    if (p.w.length !== 1) continue;
    const m = p.w[0].match(/^(.{4,}?)(radio|music|songs|song|hits|mix|station|fm)$/);
    if (m && known.has(m[1])) p.w = [m[1]];
  }
  // plural -> singular when both exist ("beats"/"beat")
  for (const p of parsed) {
    p.w = p.w.map(w => (w.length > 4 && w.endsWith('s') && !PLURAL_NAMES.has(w) &&
      known.has(w.slice(0, -1)) ? w.slice(0, -1) : w));
  }

  // "belarusian_2", "china2" -> the unnumbered list, if it exists
  for (const p of parsed) {
    const m = p.w[p.w.length - 1].match(/^([a-z]{4,})?([2-9])$/);
    if (!m) continue;
    const stem = m[1] ? [...p.w.slice(0, -1), lookup(m[1]) || m[1]] : p.w.slice(0, -1);
    if (stem.length && known.has(keyOf(stem))) p.w = stem;
  }

  // 1. identity (also "new wave" = "newwave", "dance hall" = "dancehall")
  const groups = new Map();
  const joined = new Map(); // key without spaces -> group
  parsed.sort((a, b) => a.w.length - b.w.length);
  for (const p of parsed) {
    if (!p.entries.length) continue;
    let g = groups.get(keyOf(p.w)) || joined.get(p.w.join(''));
    if (!g) {
      g = makeGroup(p.w);
      groups.set(g.key, g);
      joined.set(p.w.join(''), g);
    }
    if (keyOf(p.w) === g.key && p.entries.length > (g.best || 0)) {
      g.best = p.entries.length;
      g.words = p.w;
    }
    for (const e of p.entries) addEntry(g, e);
    g.sources.add(p.file);
  }

  // null.m3u is the catch-all: keep it out of typo, folding and content merges
  const sink = groups.get('null') || makeGroup(['null']);
  groups.delete('null');

  // 2. typos
  const typoLog = [];
  const singles = [...groups.values()].filter(g => g.words.length === 1)
    .sort((a, b) => b.entries.size - a.entries.size);
  for (const small of singles) {
    const s = small.words[0];
    if (s.length < 6 || /\d/.test(s) || FAMILY_KEYS.has(s) || KEEP_APART.has(s)) continue;
    const big = singles.find(g => !g.dead && g !== small &&
      g.entries.size >= TYPO_MIN_BIG && g.entries.size >= small.entries.size * TYPO_RATIO &&
      g.words[0].slice(0, 2) === s.slice(0, 2) && oneEdit(s, g.words[0]));
    if (!big) continue;
    pour(small, big);
    small.dead = true;
    typoLog.push(`${s} -> ${big.words[0]}`);
  }

  // 3. fold small compounds into parents, longest names first
  const alive = k => { const g = groups.get(k); return g && !g.dead ? g : null; };
  let folded = 0;
  const compounds = [...groups.values()].filter(g => !g.dead && g.words.length > 1)
    .sort((a, b) => b.words.length - a.words.length);
  for (const g of compounds) {
    if (g.entries.size >= MIN) continue;
    const w = g.words;
    const parents = new Set();
    // head noun: longest existing suffix ("melodic death metal" -> "death metal")
    for (let i = 1; i < w.length; i++) {
      const tail = w.slice(i);
      if (tail.length === 1 && NOT_PARENT.has(tail[0])) continue;
      const p = alive(keyOf(tail));
      if (p) { parents.add(p); break; }
    }
    // any language / country / decade word
    for (const x of w) {
      if ((FAMILY_KEYS.has(x) || /^\d{4}s$/.test(x)) && alive(x)) parents.add(alive(x));
    }
    // otherwise the leading word ("metal ballads" -> "metal")
    if (!parents.size && !NOT_PARENT.has(w[0]) && alive(w[0])) parents.add(alive(w[0]));
    if (!parents.size) continue;
    for (const p of parents) pour(g, p);
    g.dead = true;
    folded++;
  }

  // 4. same content under different names: biggest list absorbs the other
  const list = [...groups.values()].filter(g => !g.dead)
    .sort((a, b) => b.entries.size - a.entries.size || a.key.localeCompare(b.key));
  const holders = new Map(); // link -> lists already accepted
  const sameLog = [];
  for (const g of list) {
    const hits = new Map();
    for (const k of g.entries.keys()) {
      for (const h of holders.get(k) || []) hits.set(h, (hits.get(h) || 0) + 1);
    }
    let into = null;
    for (const [h, n] of hits) {
      const jaccard = n / (g.entries.size + h.entries.size - n);
      if (g.entries.size >= CONTENT_MIN_LINKS && jaccard >= SAME_CONTENT) { into = h; break; }
    }
    if (into) {
      sameLog.push(`${nameOf(g.words)} -> ${nameOf(into.words)}`);
      pour(g, into);
      g.dead = true;
      continue;
    }
    for (const k of g.entries.keys()) {
      if (!holders.has(k)) holders.set(k, []);
      holders.get(k).push(g);
    }
  }

  // 5. optional: drop small lists that add no station of their own
  const pruned = [];
  if (DEFAULT_PRUNE && !args.includes('--no-prune')) {
    const count = new Map();
    const alive5 = list.filter(g => !g.dead);
    for (const g of alive5) for (const k of g.entries.keys()) count.set(k, (count.get(k) || 0) + 1);
    for (const g of alive5.slice().reverse()) {   // smallest first
      if (g.entries.size >= MIN) continue;
      const links = [...g.entries.keys()];
      if (!links.every(k => count.get(k) > 1)) continue;
      for (const k of links) count.set(k, count.get(k) - 1);
      g.dead = true;
      pruned.push(g);
    }
  }

  // 6. optional: move tiny lists into null.m3u
  const nullFlag = args.find(a => a.startsWith('--null='));
  const NULL_MIN = nullFlag ? Number(nullFlag.slice(7)) : DEFAULT_NULL;
  const maxFlag = args.find(a => a.startsWith('--max-playlists='));
  const MAX = maxFlag ? Number(maxFlag.slice(16)) : MAX_PLAYLISTS;
  if (!Number.isSafeInteger(MAX) || MAX < 0) {
    console.error('Error: --max-playlists must be a non-negative integer (0 = unlimited).');
    process.exit(1);
  }
  let moved = 0;
  for (const g of list) {
    if (g.dead || g.entries.size >= NULL_MIN) continue;
    pour(g, sink);
    g.dead = true;
    moved++;
  }

  // 7. optional hard cap: keep the largest playlists and pour the rest into
  // null.m3u. null itself is a reserved slot, never a candidate for removal.
  let capped = 0;
  if (MAX > 0) {
    const live = list.filter(g => !g.dead && g !== sink)
      .sort((a, b) => b.entries.size - a.entries.size || a.key.localeCompare(b.key));
    const keepCount = MAX - 1; // reserve one slot for null if overflow exists
    const overflow = live.length > (sink.entries.size ? keepCount : MAX)
      ? live.slice(keepCount)
      : [];
    for (const g of overflow) {
      pour(g, sink);
      g.dead = true;
      capped++;
    }
  }

  // write
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) {
    if (/\.m3u8?$/i.test(f)) fs.unlinkSync(path.join(outDir, f));
  }
  const map = {};
  const used = new Set();
  let refs = 0;
  let small = 0;
  const out = list.filter(g => !g.dead).sort((a, b) => a.key.localeCompare(b.key));
  if (sink.entries.size) out.push(sink);
  for (const g of out) {
    let name = nameOf(g.words) || 'unnamed';
    for (let i = 2; used.has(name); i++) name = `${nameOf(g.words)}-${i}`;
    used.add(name);
    const rows = [...g.entries.values()].sort((a, b) =>
      (entryTitle(a) || a.url).localeCompare(entryTitle(b) || b.url) || a.url.localeCompare(b.url));
    const lines = ['#EXTM3U'];
    for (const e of rows) {
      lines.push(e.extinf || `#EXTINF:-1,${e.url.trim()}`, ...e.extras, e.url.trim());
    }
    fs.writeFileSync(path.join(outDir, `${name}.m3u`), lines.join('\n') + '\n');
    for (const s of g.sources) (map[s] = map[s] || []).push(name);
    refs += rows.length;
    if (rows.length < MIN) small++;
  }
  // pruned sources point at the surviving lists that hold their links
  if (pruned.length) {
    const where = new Map();
    for (const g of out) {
      for (const k of g.entries.keys()) if (!where.has(k)) where.set(k, nameOf(g.words));
    }
    for (const g of pruned) {
      const targets = new Set([...g.entries.keys()].map(k => where.get(k)).filter(Boolean));
      for (const s of g.sources) map[s] = [...new Set([...(map[s] || []), ...targets])];
    }
  }
  fs.writeFileSync(path.join(outDir, 'merge-map.json'), JSON.stringify(map, null, 1));

  if (typoLog.length) console.log(`Typos fixed:\n  ${typoLog.join('\n  ')}\n`);
  if (sameLog.length) console.log(`Same content:\n  ${sameLog.join('\n  ')}\n`);
  console.log(`Source files      : ${files.length}`);
  console.log(`Endpoints written : ${out.length}`);
  console.log(`Folded compounds  : ${folded}`);
  console.log(`Pruned (redundant) : ${pruned.length}`);
  console.log(`Moved to null.m3u : ${moved} small + ${capped} cap overflow (${sink.entries.size} stations)`);
  console.log(`Max playlists     : ${MAX || 'unlimited'} (including null.m3u)`);
  console.log(`Under ${MIN} stations : ${small}`);
  console.log(`Station entries   : ${refs}`);
  console.log(`Output            : ${outDir}`);
}

main();
