'use strict';

/* =====================================================================
   1. CONFIGURATION
   Instances de la liste officielle : https://docs.invidious.io/instances/
   Peu d'instances ouvrent leur API aux sites tiers (la première de la liste
   déclarait le faire en décembre 2026). Si aucune ne répond, l'application consulte
   l'annuaire officiel pour en trouver d'autres.
   ===================================================================== */
const DEFAULT_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://invidious.nerdvpn.de',
  'https://inv.nadeko.net',
  'https://invidious.tiekoetter.com',
];
const DIRECTORY = 'https://api.invidious.io/instances.json';
const API_TIMEOUT = 8000;      // ms avant d'essayer l'instance suivante
const STREAM_TIMEOUT = 15000;  // ms avant de passer au lecteur de secours

const HD_TIMEOUT = 10000;      // ms accordées au 720p avant de se rabattre sur le 360p
const STALL_TIMEOUT = 10000;   // ms de blocage en 720p avant de passer en 360p

// Formats YouTube (« itag ») :
// 136 / 298 = MP4 720p (30 / 60 images/s) SANS son, 18 = MP4 360p avec son,
// 140 = audio M4A seul.
const HD_ITAGS = [136, 298];
const VIDEO_ITAGS = [18];
const AUDIO_ITAGS = [140, 18];

// Accueil : pays des tendances, durée du cache, thèmes proposés.
const REGION = 'FR';
const HOME_CACHE_MS = 30 * 60 * 1000;
const TOPICS = ['Musique', 'Actualités', 'Sport', 'Jeux vidéo', 'Humour', 'Cuisine', 'Science', 'Documentaire'];

// SponsorBlock (https://sponsor.ajay.app) : types de passages à sauter.
const SPONSOR_CATEGORIES = ['sponsor', 'selfpromo', 'interaction'];

const $ = (id) => document.getElementById(id);
const video = $('video');
const audio = $('audio');

/* =====================================================================
   2. INSTANCES
   ===================================================================== */
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* navigation privée */ } },
};

/** Listes enregistrées sur l'appareil (favoris, historique). */
function readList(key) {
  try {
    const list = JSON.parse(store.get(key));
    return Array.isArray(list) ? list.filter((v) => /^[\w-]{11}$/.test(v?.id)) : [];
  } catch { return []; }
}
const saveList = (key, list) => store.set(key, JSON.stringify(list));

let instance = store.get('instance') || DEFAULT_INSTANCES[0];

/** Instance active d'abord, puis les autres. */
const instanceOrder = () => [...new Set([instance, ...DEFAULT_INSTANCES])];

/** Télécharge du JSON avec un délai maximal. */
async function fetchJson(url, isValid = Array.isArray) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();          // échoue si l'instance renvoie un captcha HTML
    if (!isValid(data)) throw new Error('réponse inattendue');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Instances de l'annuaire officiel qui déclarent API et CORS ouverts. */
async function discoverInstances() {
  try {
    const list = await fetchJson(DIRECTORY);
    return list
      .filter(([, info]) => info.type === 'https' && info.api && info.cors)
      .map(([, info]) => new URL(info.uri).origin);
  } catch {
    return [];
  }
}

/** Appelle l'API sur chaque instance jusqu'à obtenir une réponse valide. */
async function api(path) {
  const tryAll = async (bases) => {
    for (const base of bases) {
      try {
        const data = await fetchJson(`${base}/api/v1${path}`);
        instance = base;                    // on garde l'instance qui fonctionne
        return data;
      } catch (err) {
        console.warn(`[instance] ${base} : ${err.message}`);
      }
    }
    return null;
  };
  const known = instanceOrder();
  const data = await tryAll(known)
    || await tryAll((await discoverInstances()).filter((base) => !known.includes(base)));
  if (!data) throw new Error('Aucune instance disponible');
  return data;
}

/* =====================================================================
   3. RECHERCHE
   ===================================================================== */
let query = '';
let page = 1;
let searchId = 0;              // ignore les réponses d'une recherche dépassée
const seen = new Set();        // évite les doublons entre pages

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('error', isError);
}

/** Extrait l'identifiant d'un lien YouTube/Invidious, sinon null. */
function parseVideoId(text) {
  const m = text.match(/(?:[?&]v=|youtu\.be\/|\/(?:shorts|embed|live)\/)([\w-]{11})(?![\w-])/);
  return m ? m[1] : null;
}

async function search(newQuery, nextPage = 1) {
  const id = ++searchId;
  query = newQuery;
  showView('search');
  $('btn-more').hidden = true;
  $('search-fallback').hidden = true;
  if (nextPage === 1) { $('results').replaceChildren(); seen.clear(); }
  setStatus($('search-status'), 'Recherche en cours…');

  try {
    const items = await api(`/search?q=${encodeURIComponent(query)}&page=${nextPage}&type=video`);
    if (id !== searchId) return;
    page = nextPage;
    const videos = items.filter((v) =>
      v.type === 'video' && !seen.has(v.videoId)).map(fromApi).filter(Boolean);
    videos.forEach((v) => seen.add(v.id));
    $('results').append(...videos.map((v) => createCard(v)));
    $('btn-more').hidden = videos.length === 0;
    setStatus($('search-status'),
      videos.length ? '' : nextPage === 1 ? 'Aucun résultat pour cette recherche.' : 'Fin des résultats.');
  } catch {
    if (id !== searchId) return;
    setStatus($('search-status'),
      'Aucune instance ne répond à la recherche. Réessayez, changez d\'instance dans les réglages, ou collez un lien YouTube.', true);
    $('search-fallback').href = `${instance}/search?q=${encodeURIComponent(query)}`;
    $('search-fallback').hidden = false;
    $('btn-more').hidden = nextPage === 1;
  }
}

/** Convertit une vidéo de l'API vers notre format ; null si elle est invalide. */
function fromApi(v) {
  if (!/^[\w-]{11}$/.test(v?.videoId) || !v.title) return null;
  return {
    id: v.videoId, title: v.title, author: v.author, authorId: v.authorId,
    live: !!v.liveNow, length: v.lengthSeconds, views: v.viewCount,
  };
}

function formatDuration(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const thumbnail = (id, size = 'mqdefault') => `${instance}/vi/${id}/${size}.jpg`;

/** Crée un élément. textContent (jamais innerHTML) protège des injections. */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const HEART = 'M12 20s-7-4.6-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.4-7 10-7 10z';
const QUEUE = 'M4 7h11M4 12h11M4 17h6M17 14v6M14 17h6';
const CROSS = 'M7 7l10 10M17 7L7 17';

function iconButton(path, label) {
  const btn = el('button', 'btn btn-icon card-action');
  btn.type = 'button';
  btn.setAttribute('aria-label', label);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(ns, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  btn.append(svg);
  return btn;
}

/** Carte d'une vidéo. Si « list » est donné, le cœur devient « retirer de la liste ». */
function createCard(v, list = '') {
  const wrap = el('div', 'card-wrap');
  const card = el('button', 'card');
  card.type = 'button';

  const thumb = el('span', 'thumb');
  const img = el('img');
  img.src = thumbnail(v.id);
  img.alt = '';
  img.loading = 'lazy';
  thumb.append(img);
  if (v.live) thumb.append(el('span', 'duration', 'En direct'));
  else if (v.length > 0) thumb.append(el('span', 'duration', formatDuration(v.length)));
  if (v.pos > 0 && v.length > 0) {
    const bar = el('span', 'progress');
    bar.style.width = `${Math.min(100, (v.pos / v.length) * 100)}%`;
    thumb.append(bar);
  }

  const views = v.views > 0
    ? `${new Intl.NumberFormat('fr', { notation: 'compact' }).format(v.views)} vues` : '';
  card.append(
    thumb,
    el('span', 'card-title', v.title),
    el('span', 'card-meta', [v.author, views].filter(Boolean).join(' · ')),
  );
  card.addEventListener('click', () => openVideo({
    id: v.id, title: v.title, author: v.author, authorId: v.authorId, live: !!v.live, length: v.length,
  }));

  let action;
  if (list) {
    action = iconButton(CROSS, `Retirer de la liste : ${v.title}`);
    action.addEventListener('click', () => {
      saveList(list, readList(list).filter((x) => x.id !== v.id));
      updateListButtons();
      renderLibrary();
    });
  } else {
    action = iconButton(HEART, `Favori : ${v.title}`);
    action.dataset.fav = v.id;
    action.setAttribute('aria-pressed', String(isFavorite(v.id)));
    action.addEventListener('click', () => toggleFavorite(v));
  }
  wrap.append(card, action);
  if (list !== 'queue') {
    const add = iconButton(QUEUE, `File d'attente : ${v.title}`);
    add.classList.add('card-queue');
    add.dataset.queue = v.id;
    add.setAttribute('aria-pressed', String(readList('queue').some((q) => q.id === v.id)));
    add.addEventListener('click', () => toggleQueue(v));
    wrap.append(add);
  }
  return wrap;
}

/* =====================================================================
   3 bis. FAVORIS, HISTORIQUE ET FILE D'ATTENTE
   Tout reste dans le navigateur (localStorage) : rien n'est envoyé ailleurs.
   ===================================================================== */
const HISTORY_MAX = 200;
let view = 'home';

const isFavorite = (id) => readList('favorites').some((f) => f.id === id);

/** Champs à conserver d'une vidéo dans une liste. */
const toEntry = ({ id, title, author, authorId, live, length }) => ({ id, title, author, authorId, live, length });

function toggleFavorite(v) {
  const list = readList('favorites');
  const kept = list.filter((f) => f.id !== v.id);
  if (kept.length === list.length) {
    kept.unshift(toEntry(v));
    // Demande au navigateur de ne pas effacer ces données s'il manque de place.
    navigator.storage?.persist?.().catch(() => {});
  }
  saveList('favorites', kept);
  updateListButtons();
  if (view === 'favorites') renderLibrary();
}

/** Ajoute à la fin de la file, ou retire si déjà présente. */
function toggleQueue(v) {
  const list = readList('queue');
  const kept = list.filter((q) => q.id !== v.id);
  if (kept.length === list.length) kept.push(toEntry(v));
  saveList('queue', kept);
  updateListButtons();
  if (view === 'queue') renderLibrary();
}

/** Met à jour les cœurs, les boutons de file et leur compteur. */
function updateListButtons() {
  const favorites = new Set(readList('favorites').map((f) => f.id));
  const queue = new Set(readList('queue').map((q) => q.id));
  document.querySelectorAll('[data-fav]').forEach((btn) =>
    btn.setAttribute('aria-pressed', String(favorites.has(btn.dataset.fav))));
  document.querySelectorAll('[data-queue]').forEach((btn) =>
    btn.setAttribute('aria-pressed', String(queue.has(btn.dataset.queue))));
  if (current) $('btn-fav').setAttribute('aria-pressed', String(favorites.has(current.id)));
  $('tab-queue').textContent = queue.size ? `File (${queue.size})` : 'File';
  $('btn-next').disabled = !queue.size;
}

/** Place la vidéo en tête de l'historique en gardant sa position. */
function addToHistory(v) {
  const list = readList('history');
  const old = list.find((h) => h.id === v.id);
  const entry = { ...toEntry(v), length: v.length || old?.length, pos: old?.pos || 0 };
  saveList('history', [entry, ...list.filter((h) => h.id !== v.id)].slice(0, HISTORY_MAX));
}

/** Position où reprendre ; 0 si à peine commencée ou presque finie. */
function savedPosition(id) {
  const h = readList('history').find((x) => x.id === id);
  return h && h.pos > 10 && (!h.length || h.pos < h.length - 15) ? h.pos : 0;
}

let lastSave = 0;
function saveProgress() {
  if (!current || !positionReady || mode === 'embed') return;
  const list = readList('history');
  const entry = list.find((h) => h.id === current.id);
  if (!entry) return;          // retirée de l'historique pendant la lecture
  entry.pos = Math.floor(master().currentTime);
  if (Number.isFinite(master().duration)) entry.length = Math.round(master().duration);
  saveList('history', list);
  lastSave = performance.now();
}

const VIEWS = ['home', 'search', 'favorites', 'history', 'queue'];

function showView(next) {
  view = next;
  for (const name of VIEWS) {
    $(`tab-${name}`).setAttribute('aria-pressed', String(name === next));
  }
  $('home-view').hidden = next !== 'home';
  $('search-view').hidden = next !== 'search';
  $('library-view').hidden = next === 'home' || next === 'search';
  renderLibrary();
  if (next === 'home') renderHome();
}

const EMPTY_TEXT = {
  favorites: 'Aucun favori. Touchez le cœur d\'une vidéo pour la garder ici.',
  history: 'Les vidéos que vous regardez apparaîtront ici, avec la reprise là où vous étiez.',
  queue: 'La file est vide. Touchez le bouton en haut d\'une miniature pour y ajouter une vidéo : elles s\'enchaîneront toutes seules.',
};

function renderLibrary() {
  const list = view in EMPTY_TEXT ? readList(view) : [];
  const removable = view === 'favorites' ? '' : view;
  $('library').replaceChildren(...list.map((v) => createCard(v, removable)));
  $('btn-play-queue').hidden = view !== 'queue' || !list.length;
  $('btn-clear').hidden = view === 'favorites' || !list.length;
  $('btn-clear').textContent = view === 'queue' ? 'Vider la file' : 'Effacer l\'historique';
  setStatus($('library-status'), list.length ? '' : EMPTY_TEXT[view] || '');
}

/** Retrouve le titre d'une vidéo ouverte par lien. */
async function resolveTitle(id) {
  try {
    const found = (await api(`/search?q=${id}&type=video`)).find((v) => v.videoId === id);
    if (!found) return;
    const info = { title: found.title, author: found.author, authorId: found.authorId, length: found.lengthSeconds };
    for (const key of ['favorites', 'history', 'queue']) {
      const list = readList(key);
      const entry = list.find((v) => v.id === id);
      if (entry) { Object.assign(entry, info); saveList(key, list); }
    }
    if (current?.id !== id) return;
    Object.assign(current, info);
    delete current.unresolved;
    history.replaceState({ ...current }, '');
    showInfo();
  } catch { /* le titre provisoire reste affiché */ }
}

/* =====================================================================
   3 ter. ACCUEIL
   - « Reprendre » : vidéos commencées (historique local) ;
   - « Nouveautés » : chaînes que vous regardez ou aimez le plus ;
   - « À la une » : vidéos populaires de l'instance, sinon tendances,
     sinon une recherche sur un thème, car les instances désactivent
     souvent les deux premières listes.
   ===================================================================== */
let homeLoading = false;

const instanceJson = (path, isValid) => fetchJson(`${instance}/api/v1${path}`, isValid);

function uniqueVideos(items, max) {
  const map = new Map();
  for (const item of items) {
    const v = fromApi(item);
    if (v && !map.has(v.id)) map.set(v.id, v);
  }
  return [...map.values()].slice(0, max);
}

async function loadHighlights() {
  for (const [title, path] of [['À la une', '/popular'], ['Tendances', `/trending?region=${REGION}`]]) {
    try {
      const videos = uniqueVideos(await instanceJson(path), 24);
      if (videos.length >= 4) return { title, videos };
    } catch (err) { console.warn(`[accueil] ${path} : ${err.message}`); }
  }
  const topic = TOPICS[new Date().getDate() % TOPICS.length];   // un thème par jour
  const items = await api(`/search?q=${encodeURIComponent(topic)}&type=video&date=week`);
  return { title: `À découvrir : ${topic}`, videos: uniqueVideos(items, 24) };
}

/** Chaînes les plus présentes dans les favoris et l'historique. */
function topChannels(max = 4) {
  const score = new Map();
  for (const [key, weight] of [['favorites', 2], ['history', 1]]) {
    for (const v of readList(key)) {
      if (/^UC[\w-]{22}$/.test(v.authorId)) score.set(v.authorId, (score.get(v.authorId) || 0) + weight);
    }
  }
  return [...score].sort((a, b) => b[1] - a[1]).slice(0, max).map(([id]) => id);
}

async function loadNews() {
  const answers = await Promise.allSettled(topChannels().map((id) =>
    instanceJson(`/channels/${id}/latest`, (d) => Array.isArray(d?.videos))));
  const items = answers.flatMap((a) => (a.status === 'fulfilled' ? a.value.videos.slice(0, 5) : []));
  items.sort((a, b) => (b.published || 0) - (a.published || 0));
  return uniqueVideos(items, 12);
}

function readHomeCache() {
  try {
    const cache = JSON.parse(store.get('home'));
    return Array.isArray(cache?.highlights?.videos) && Array.isArray(cache.news) ? cache : null;
  } catch { return null; }
}

function paintHome(cache) {
  const resume = readList('history').filter((v) => savedPosition(v.id) > 0).slice(0, 10);
  const watched = new Set(readList('history').map((v) => v.id));
  const news = (cache?.news || []).filter((v) => !watched.has(v.id));
  const fill = (name, videos) => {
    $(`home-${name}`).hidden = !videos.length;
    $(`home-${name}-list`).replaceChildren(...videos.map((v) => createCard(v)));
  };
  fill('resume', resume);
  fill('news', news);
  fill('top', cache?.highlights.videos || []);
  $('home-top-title').textContent = cache?.highlights.title || '';
}

/** Affiche tout de suite ce qu'on a en cache, puis rafraîchit si besoin. */
async function renderHome(force = false) {
  const cache = readHomeCache();
  paintHome(cache);
  $('home-retry').hidden = true;
  const age = Date.now() - (cache?.at || 0);
  if (homeLoading || (!force && age >= 0 && age < HOME_CACHE_MS)) return;
  homeLoading = true;
  setStatus($('home-status'), cache ? '' : 'Chargement de l\'accueil…');
  try {
    const [highlights, news] = await Promise.all([loadHighlights(), loadNews()]);
    const fresh = { at: Date.now(), highlights, news };
    if (highlights.videos.length) store.set('home', JSON.stringify(fresh));   // un accueil vide n'est pas gardé
    if (view === 'home') paintHome(fresh);
    setStatus($('home-status'), highlights.videos.length ? '' : 'Rien à afficher pour le moment.');
  } catch {
    if (!cache) {
      setStatus($('home-status'), 'Aucune instance ne répond. Vérifiez la connexion ou changez d\'instance dans les réglages.', true);
      $('home-retry').hidden = false;
    }
  } finally {
    homeLoading = false;
  }
}

/* =====================================================================
   4. LECTEUR
   Trois modes :
   - 'video' : <video> natif pour l'image, compatible PiP ;
   - 'audio' : la même piste <audio>, sans l'image ;
   - 'embed' : iframe Invidious, secours si le flux direct est refusé.
     Le navigateur interdit de piloter la vidéo d'un iframe d'un autre
     domaine : dans ce mode, nos boutons PiP et arrière-plan sont inactifs.

   Le son vient toujours de l'élément <audio> et la <video> est muette.
   Chrome Android coupe les vidéos quand l'écran s'éteint, mais pas un
   <audio> déjà en lecture : le son continue donc sans rien recharger.
   ===================================================================== */
let current = null;            // vidéo en cours
let mode = null;
let loadId = 0;                // annule les chargements dépassés
let split = false;             // vrai si le son vient de <audio>
let wantPlay = false;          // l'utilisateur veut-il que ça joue ?
let buffering = false;         // son suspendu le temps que l'image charge
let ignoreWaiting = false;     // l'image se recale : ne pas couper le son
let hd = false;                // l'image affichée est-elle en 720p ?
let positionReady = false;     // vrai quand la position de lecture est fiable
let stallTimer = 0;
let audioOnly = false;         // seul le son est chargé (enchaînement en arrière-plan)
let backToVideo = false;       // recharger l'image quand la page redevient visible
let lastPause = -Infinity;
let lastAlign = -Infinity;

/** Élément qui donne la position de lecture. */
const master = () => (split ? audio : video);

/** Flux relayé par l'instance (local=true) : pas d'appel direct à Google. */
const streamUrl = (id, itag) => `${instance}/latest_version?id=${id}&itag=${itag}&local=true`;

function unload(media) {
  media.pause();
  media.removeAttribute('src');
  media.load();
}

/** Charge une URL dans un élément média ; rejette si erreur ou délai dépassé. */
function loadMedia(media, url, timeout = STREAM_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const finish = (fn, arg) => {
      clearTimeout(timer);
      media.removeEventListener('loadedmetadata', ok);
      media.removeEventListener('error', ko);
      fn(arg);
    };
    const ok = () => finish(resolve);
    const ko = () => finish(reject, new Error('flux indisponible'));
    const timer = setTimeout(ko, timeout);
    media.addEventListener('loadedmetadata', ok);
    media.addEventListener('error', ko);
    media.src = url;
    media.load();
  });
}

function showMode(next) {
  mode = next;
  video.hidden = next !== 'video';
  $('audio-pane').hidden = next !== 'audio';
  $('embed-pane').hidden = next !== 'embed';
  if (next !== 'embed') $('embed-pane').replaceChildren();
  $('btn-audio').setAttribute('aria-pressed', String(next === 'audio'));
  $('btn-embed').setAttribute('aria-pressed', String(next === 'embed'));
  $('btn-pip').disabled = next === 'embed';
}

/** Essaie plusieurs formats ; renvoie vrai dès que l'un d'eux se charge. */
async function loadFirst(media, itags, id, budget = Infinity) {
  const start = performance.now();
  for (const itag of itags) {
    const left = budget - (performance.now() - start);
    if (id !== loadId || left <= 0) return false;
    try {
      await loadMedia(media, streamUrl(current.id, itag), Math.min(left, STREAM_TIMEOUT));
      return id === loadId;
    } catch { /* format suivant */ }
  }
  return false;
}

const wantsHd = () => store.get('quality') !== '360';

function updateQualityButton() {
  $('btn-quality').textContent = `Qualité : ${hd ? '720p' : '360p'}`;
}

function resetMedia() {
  clearTimeout(stallTimer);
  positionReady = false;
  hd = false;
  audioOnly = false;
  backToVideo = false;
  split = false;
  buffering = false;
  ignoreWaiting = false;
  unload(video);
  unload(audio);
  video.muted = false;
}

/** Charge l'image et le son en parallèle, puis lance la lecture. */
async function playNative(position = 0, { tryHd = wantsHd(), autoplay = true, note = '' } = {}) {
  const id = ++loadId;
  resetMedia();
  wantPlay = autoplay;
  showMode('video');
  $('btn-audio').disabled = true;
  $('btn-quality').disabled = true;
  setStatus($('player-status'), 'Chargement…');

  const audioReady = loadFirst(audio, AUDIO_ITAGS, id);
  // Le 720p n'a pas de son : il ne sert que si la piste audio se charge aussi.
  if (tryHd && await loadFirst(video, HD_ITAGS, id, HD_TIMEOUT)) hd = await audioReady;
  if (id !== loadId) return;
  if (!hd && !(await loadFirst(video, VIDEO_ITAGS, id))) {
    if (id !== loadId) return;
    playEmbed('Cette instance refuse le flux direct : lecture dans le lecteur Invidious, sans mode audio ni fenêtre flottante. Essayez une autre instance dans les réglages.', position);
    return;
  }
  updateQualityButton();
  $('btn-quality').disabled = false;
  if (tryHd && !hd && !note) note = '720p indisponible pour cette vidéo : lecture en 360p.';
  if (position > 0) video.currentTime = position;
  positionReady = true;
  setStatus($('player-status'), note);
  // En attendant la piste audio, la vidéo joue avec son propre son.
  // Si l'autoplay est refusé, l'utilisateur appuie sur lecture.
  if (wantPlay && !document.hidden) video.play().catch(() => { wantPlay = false; });

  const ok = await audioReady;
  if (id !== loadId) return;
  if (!ok) {
    unload(audio);
    setStatus($('player-status'), 'Piste audio indisponible : le son s\'arrêtera écran éteint.');
    return;
  }
  audio.currentTime = video.currentTime || position;
  audio.playbackRate = video.playbackRate;
  split = true;
  $('btn-audio').disabled = false;
  if (!wantPlay) { video.muted = true; return; }
  try {
    await audio.play();
    if (id === loadId) video.muted = true;   // muet seulement une fois le relais pris
  } catch {
    if (id === loadId && audio.paused) video.muted = true;
  }
}

/**
 * Lance seulement le son. Sert à enchaîner la file écran éteint, où charger
 * l'image serait inutile et retarderait le son.
 */
async function playAudioOnly(position, returnToVideo) {
  const id = ++loadId;
  clearTimeout(stallTimer);
  split = false;               // d'abord : les événements de l'ancienne vidéo sont ignorés
  positionReady = false;
  buffering = false;
  ignoreWaiting = false;
  hd = false;
  unload(video);
  wantPlay = true;
  audioOnly = true;
  backToVideo = returnToVideo;
  showMode('audio');
  $('btn-audio').disabled = true;
  $('btn-quality').disabled = true;
  setStatus($('player-status'), 'Chargement…');
  // On remplace la source sans vider <audio> : la notification Android reste.
  const ok = await loadFirst(audio, AUDIO_ITAGS, id);
  if (id !== loadId) return;
  if (!ok) { playNative(position); return; }
  if (position > 0) audio.currentTime = position;
  audio.playbackRate = video.playbackRate;
  split = true;
  positionReady = true;
  $('btn-audio').disabled = false;
  setStatus($('player-status'), '');
  if (wantPlay) audio.play().catch(() => {});
}

/** Change la qualité en gardant la position et l'état lecture/pause. */
function setQuality(toHd, note) {
  playNative(master().currentTime, { tryHd: toHd, autoplay: wantPlay, note });
}

/** En 720p, un blocage trop long fait passer cette vidéo en 360p. */
function watchStall() {
  clearTimeout(stallTimer);
  if (!hd) return;
  stallTimer = setTimeout(() => {
    if (hd && wantPlay && synced() && !document.hidden) {
      setQuality(false, 'Connexion trop lente pour le 720p : passage en 360p.');
    }
  }, STALL_TIMEOUT);
}

/** Recale l'image sur le son, sans interrompre le son. */
function alignVideo() {
  if (Math.abs(video.currentTime - audio.currentTime) < 0.25) return;
  ignoreWaiting = true;
  lastAlign = performance.now();
  video.currentTime = audio.currentTime;
}

function setAudioMode(on) {
  if (!split) return;
  if (!on && audioOnly) {      // l'image n'a jamais été chargée
    playNative(audio.currentTime, { autoplay: wantPlay });
    return;
  }
  if (on) {
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    showMode('audio');         // avant pause() : la pause de l'image n'arrête pas le son
    video.pause();
    if (wantPlay) audio.play().catch(() => {});
  } else {
    showMode('video');
    alignVideo();
    if (wantPlay) video.play().catch(() => {});
  }
}

function resume() {
  wantPlay = true;
  buffering = false;
  if (split) audio.play().catch(() => {});
  if (mode === 'video' && (!document.hidden || document.pictureInPictureElement)) {
    if (split) alignVideo();
    video.play().catch(() => {});
  }
}

function pauseAll() {
  wantPlay = false;
  audio.pause();
  video.pause();
}

/* --- Synchronisation : les commandes de la vidéo pilotent aussi le son --- */
const synced = () => split && mode === 'video';

video.addEventListener('play', () => {
  wantPlay = true;
  if (!synced() || !audio.paused) return;
  if (audio.ended) {           // relecture après la fin
    if (video.currentTime > video.duration - 1) video.currentTime = 0;
    audio.currentTime = video.currentTime;
  }
  audio.play().catch(() => {});
});
video.addEventListener('pause', () => {
  // Page masquée : c'est Chrome qui coupe l'image, le son doit continuer.
  // Image terminée un peu avant le son : on laisse le son aller au bout.
  if (mode !== 'video' || document.hidden || !video.paused || (split && video.ended)) return;
  wantPlay = false;
  lastPause = performance.now();
  if (split) audio.pause();
});
video.addEventListener('seeking', () => {
  if (synced() && !ignoreWaiting && Math.abs(video.currentTime - audio.currentTime) > 0.3) {
    audio.currentTime = video.currentTime;
  }
});
video.addEventListener('waiting', () => {
  watchStall();
  if (!synced() || document.hidden || ignoreWaiting) return;
  buffering = true;
  audio.pause();
});
video.addEventListener('playing', () => {
  clearTimeout(stallTimer);
  ignoreWaiting = false;
  if (!synced() || !buffering) return;
  buffering = false;
  audio.currentTime = video.currentTime;
  if (wantPlay) audio.play().catch(() => {});
});
video.addEventListener('ratechange', () => { audio.playbackRate = video.playbackRate; });
video.addEventListener('timeupdate', () => {
  if (!synced() || video.paused || video.seeking || audio.paused || audio.seeking) return;
  if (performance.now() - lastAlign > 5000) alignVideo();
});
for (const media of [video, audio]) {
  media.addEventListener('timeupdate', () => {
    if (media === master() && !media.paused && performance.now() - lastSave > 5000) saveProgress();
  });
  media.addEventListener('pause', () => { if (media === master()) saveProgress(); });
}
video.addEventListener('ended', () => { if (!split && mode === 'video') onEnded(); });
audio.addEventListener('ended', () => { if (split) onEnded(); });
audio.addEventListener('play', () => { if (split) wantPlay = true; });
audio.addEventListener('pause', () => {
  // Pause venue d'ailleurs : casque débranché, appel, commandes du mode audio…
  if (!split || buffering || audio.ended || !audio.paused) return;
  wantPlay = false;
  if (mode === 'video') video.pause();
});

/** Lecteur de secours : iframe de l'instance. */
function playEmbed(message = '', position = 0) {
  ++loadId;
  resetMedia();
  showMode('embed');
  $('btn-audio').disabled = true;
  $('btn-quality').disabled = true;
  const frame = el('iframe');
  frame.title = current.title;
  frame.allow = 'autoplay; fullscreen; picture-in-picture; encrypted-media';
  frame.allowFullscreen = true;
  frame.src = `${instance}/embed/${current.id}?autoplay=1&local=true&start=${Math.floor(position)}`;
  $('embed-pane').replaceChildren(frame);
  setStatus($('player-status'), message);
}

/** Affiche titre et auteur (page, onglet, notification). */
function showInfo() {
  $('player-title').textContent = current.title;
  $('player-author').textContent = current.author || '';
  document.title = `${current.title} – LiteTube`;
  updateMediaSession();
}

function openVideo(v, pushHistory = true, { auto = false } = {}) {
  const keepAudio = auto && mode === 'audio' && !backToVideo;   // l'utilisateur était en mode audio
  saveProgress();              // position de la vidéo précédente
  // Le bouton « retour » d'Android ferme le lecteur au lieu de quitter l'app.
  if (pushHistory) {
    const url = `?v=${v.id}`;
    if (current) history.replaceState(v, '', url);
    else history.pushState(v, '', url);
  }
  current = v;
  $('player').hidden = false;
  video.poster = thumbnail(v.id, 'hqdefault');
  $('audio-pane').style.backgroundImage = `url("${thumbnail(v.id, 'hqdefault')}")`;
  showInfo();
  addToHistory(v);
  // Une vidéo lancée quitte la file.
  saveList('queue', readList('queue').filter((q) => q.id !== v.id));
  updateListButtons();
  if (view === 'queue') renderLibrary();
  loadSponsors(v.id);
  if (v.unresolved) resolveTitle(v.id);
  if (!auto) window.scrollTo({ top: 0 });
  // Un direct n'a pas de fichier 360p : on va droit au lecteur Invidious.
  if (v.live) playEmbed();
  else if (keepAudio || (auto && document.hidden)) playAudioOnly(savedPosition(v.id), !keepAudio);
  else playNative(savedPosition(v.id));
}

function closePlayer() {
  saveProgress();
  ++loadId;
  current = null;
  wantPlay = false;
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  resetMedia();
  $('embed-pane').replaceChildren();
  $('player').hidden = true;
  setStatus($('player-status'), '');
  document.title = 'LiteTube';
  setSleep('');
  sponsors = [];
  $('btn-unskip').hidden = true;
  if (view === 'home') paintHome(readHomeCache());
  else renderLibrary();
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}

/* =====================================================================
   4 bis. ENCHAÎNEMENT, MINUTERIE ET SEGMENTS SPONSORISÉS
   ===================================================================== */
function playNext() {
  const next = readList('queue')[0];
  if (next) openVideo(next, true, { auto: true });
}

function onEnded() {
  wantPlay = false;
  video.pause();
  saveProgress();
  if (sleep === 'end') setSleep('');
  else playNext();
}

/* --- Minuterie : '' (inactive), 'end' (fin de la vidéo) ou un nombre de minutes --- */
let sleep = '';
let sleepAt = 0;

function setSleep(value) {
  sleep = value;
  sleepAt = Number(value) ? Date.now() + Number(value) * 60000 : 0;
  $('sleep').value = value;
  $('sleep').classList.toggle('on', !!value);
  $('sleep').options[0].textContent = value ? 'Annuler la minuterie' : 'Minuterie';
  updateSleepLabel();
}

function updateSleepLabel() {
  for (const option of $('sleep').options) {
    const minutes = Number(option.value);
    if (minutes) {
      option.textContent = option.value === sleep
        ? `Arrêt dans ${Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000))} min` : `${minutes} minutes`;
    }
  }
}

function checkSleep() {
  if (!sleepAt) return;
  if (Date.now() < sleepAt) { updateSleepLabel(); return; }
  setSleep('');
  if (mode === 'embed') { $('btn-close').click(); return; }   // un iframe ne se met pas en pause
  pauseAll();
  setStatus($('player-status'), 'Lecture arrêtée par la minuterie.');
}
// Les événements de lecture continuent écran éteint, contrairement aux
// minuteurs que Chrome peut ralentir : on vérifie des deux façons.
setInterval(checkSleep, 5000);
audio.addEventListener('timeupdate', checkSleep);
video.addEventListener('timeupdate', checkSleep);

/* --- SponsorBlock : passages signalés par la communauté --- */
let sponsors = [];
let lastSkip = null;
let unskipTimer = 0;
const wantsSponsorSkip = () => store.get('sponsorblock') !== 'off';

async function loadSponsors(id) {
  sponsors = [];
  lastSkip = null;
  $('btn-unskip').hidden = true;
  if (!wantsSponsorSkip() || !crypto.subtle) return;
  try {
    // Seuls 4 caractères de l'empreinte partent : le service ne sait pas
    // exactement quelle vidéo vous regardez.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
    const prefix = [...new Uint8Array(digest)].slice(0, 2).map((b) => b.toString(16).padStart(2, '0')).join('');
    const categories = encodeURIComponent(JSON.stringify(SPONSOR_CATEGORIES));
    const data = await fetchJson(`https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${categories}`);
    if (current?.id !== id) return;
    const found = data.find((x) => x.videoID === id)?.segments || [];
    sponsors = found
      .filter((x) => !x.actionType || x.actionType === 'skip')
      .map((x) => ({ start: x.segment[0], end: x.segment[1], done: false }))
      .filter((x) => x.end - x.start > 1);
  } catch { /* aucun segment connu (404) ou service injoignable */ }
}

function skipSponsors() {
  if (!sponsors.length || !positionReady || mode === 'embed') return;
  const media = master();
  if (media.paused || media.seeking) return;
  const t = media.currentTime;
  const hit = sponsors.find((x) => !x.done && t >= x.start && t < x.end - 0.5);
  if (!hit) return;
  hit.done = true;             // une seule fois : on peut revenir le regarder
  lastSkip = { from: t };
  media.currentTime = Math.min(hit.end, media.duration || hit.end);
  if (synced()) alignVideo();
  $('btn-unskip').hidden = false;
  clearTimeout(unskipTimer);
  unskipTimer = setTimeout(() => { $('btn-unskip').hidden = true; }, 8000);
}
audio.addEventListener('timeupdate', () => { if (split) skipSponsors(); });
video.addEventListener('timeupdate', () => { if (!split) skipSponsors(); });

/* =====================================================================
   5. PICTURE-IN-PICTURE
   ===================================================================== */
async function togglePiP() {
  if (!current || mode === 'embed') return;
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
    return;
  }
  if (mode === 'audio') setAudioMode(false);
  if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
    setStatus($('player-status'), 'La vidéo charge encore, réessayez dans un instant.');
    return;
  }
  let reason = 'non pris en charge par ce navigateur';
  if (document.pictureInPictureEnabled) {
    try {
      await video.requestPictureInPicture();
      setStatus($('player-status'), '');
      return;
    } catch (err) {
      reason = `${err.name} : ${err.message}`;
      console.warn('PiP :', err);
    }
  }
  // Plan B : Chrome Android transforme lui-même une vidéo en plein écran
  // en fenêtre flottante quand on revient à l'écran d'accueil.
  setStatus($('player-status'),
    `Fenêtre flottante refusée (${reason}). Mettez la vidéo en plein écran puis revenez à l'accueil du téléphone. Vérifiez aussi l'autorisation « Picture-in-picture » de Chrome dans les réglages Android.`);
  video.requestFullscreen?.().catch(() => {});
}

/* =====================================================================
   6. LECTURE EN ARRIÈRE-PLAN
   Le son joue déjà dans <audio> : il suffit de ne pas l'arrêter quand la
   page est masquée, puis de recaler l'image au retour.
   ===================================================================== */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveProgress();
  if (!current || !split) return;
  if (document.hidden) {
    // Selon l'appareil, Chrome coupe la vidéo juste avant cet événement :
    // une pause aussi récente ne vient pas de l'utilisateur.
    if (performance.now() - lastPause < 300) wantPlay = true;
    buffering = false;
    if (wantPlay && audio.paused && !audio.ended) audio.play().catch(() => {});
  } else if (backToVideo) {
    playNative(audio.currentTime, { autoplay: wantPlay });
  } else if (mode === 'video') {
    alignVideo();
    if (wantPlay) video.play().catch(() => {});
    else video.pause();
  }
});

/** Contrôles dans la notification Android et sur l'écran verrouillé. */
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: current.title,
    artist: current.author || '',
    artwork: [{ src: thumbnail(current.id, 'hqdefault'), sizes: '480x360', type: 'image/jpeg' }],
  });
}

if ('mediaSession' in navigator) {
  const seekTo = (time) => {
    master().currentTime = time;
    if (synced()) alignVideo();
  };
  const seekBy = (delta) => {
    const m = master();
    seekTo(Math.min(Math.max(0, m.currentTime + delta), m.duration || Infinity));
  };
  const handlers = {
    play: resume,
    pause: pauseAll,
    seekbackward: (d) => seekBy(-(d.seekOffset || 10)),
    seekforward: (d) => seekBy(d.seekOffset || 10),
    seekto: (d) => seekTo(d.seekTime),
    nexttrack: playNext,
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* action non gérée */ }
  }
}

/* =====================================================================
   7. RÉGLAGES
   ===================================================================== */
function openSettings() {
  $('instance-select').replaceChildren(...DEFAULT_INSTANCES.map((url) =>
    new Option(new URL(url).host, url, false, url === instance)));
  $('instance-custom').value = DEFAULT_INSTANCES.includes(instance) ? '' : instance;
  $('setting-sponsor').checked = wantsSponsorSkip();
  setStatus($('settings-error'), '', true);
  $('settings').showModal();
}

function saveSettings(event) {
  const custom = $('instance-custom').value.trim();
  let next = $('instance-select').value;
  if (custom) {
    try {
      const url = new URL(custom);
      if (!/^https?:$/.test(url.protocol)) throw new Error();
      if (url.protocol === 'http:' && location.protocol === 'https:' && url.hostname !== 'localhost') {
        throw new Error();     // le navigateur bloquerait ce contenu mixte
      }
      next = url.origin;
    } catch {
      event.preventDefault();
      setStatus($('settings-error'), 'Entrez une adresse complète commençant par https://', true);
      return;
    }
  }
  store.set('sponsorblock', $('setting-sponsor').checked ? 'on' : 'off');
  if (current) loadSponsors(current.id);
  store.set('instance', next);
  if (next === instance) return;
  instance = next;
  if (view === 'home') renderHome(true);
  // Relance la vidéo en cours avec la nouvelle instance.
  if (current) openVideo(current, false);
}

/* =====================================================================
   8. ÉVÉNEMENTS ET DÉMARRAGE
   ===================================================================== */
const openById = (id, push) => openVideo({ id, title: 'Vidéo partagée', author: '', unresolved: true }, push);

$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('search-input').value.trim();
  if (!text) return;
  $('search-input').blur();    // referme le clavier
  const id = parseVideoId(text);
  if (id) openById(id, true);
  else search(text);
});
$('btn-more').addEventListener('click', () => search(query, page + 1));

$('btn-audio').addEventListener('click', () => setAudioMode(mode !== 'audio'));
$('btn-pip').addEventListener('click', togglePiP);
$('btn-embed').addEventListener('click', () => {
  if (mode === 'embed') playNative();
  else playEmbed('', master().currentTime || 0);
});
$('btn-quality').addEventListener('click', () => {
  store.set('quality', hd ? '360' : '720');
  setQuality(!hd);
});
$('btn-fav').addEventListener('click', () => toggleFavorite(current));
for (const name of VIEWS) {
  $(`tab-${name}`).addEventListener('click', () => showView(name));
}
$('btn-clear').addEventListener('click', () => {
  if (view === 'history' && !confirm('Effacer tout l\'historique de cet appareil ?')) return;
  saveList(view, []);
  updateListButtons();
  renderLibrary();
});
$('btn-play-queue').addEventListener('click', () => openVideo(readList('queue')[0]));
$('btn-next').addEventListener('click', playNext);
$('sleep').addEventListener('change', (e) => setSleep(e.target.value));
$('btn-unskip').addEventListener('click', () => {
  if (lastSkip) master().currentTime = lastSkip.from;
  if (synced()) alignVideo();
  $('btn-unskip').hidden = true;
});
$('home-retry').addEventListener('click', () => renderHome(true));
$('topics').append(...TOPICS.map((topic) => {
  const btn = el('button', 'btn', topic);
  btn.type = 'button';
  btn.addEventListener('click', () => { $('search-input').value = topic; search(topic); });
  return btn;
}));
$('btn-close').addEventListener('click', () => {
  if (history.state?.id) history.back();   // déclenche popstate, qui ferme le lecteur
  else { closePlayer(); history.replaceState(null, '', location.pathname); }
});
window.addEventListener('popstate', (e) => {
  if (e.state?.id) openVideo(e.state, false);
  else if (current) closePlayer();
});

$('settings-open').addEventListener('click', openSettings);
$('settings-cancel').addEventListener('click', () => $('settings').close());
$('settings-form').addEventListener('submit', saveSettings);

updateListButtons();
showView('home');

// Ouverture par lien (?v=ID) ou via « Partager » depuis une autre app Android.
{
  const params = new URLSearchParams(location.search);
  const v = params.get('v') || '';
  const shared = ['url', 'text', 'title'].map((k) => parseVideoId(params.get(k) || '')).find(Boolean);
  const id = /^[\w-]{11}$/.test(v) ? v : shared;
  const saved = history.state?.id === id ? history.state : null;   // rechargement de page
  history.replaceState(null, '', location.pathname);
  if (saved) openVideo(saved);
  else if (id) openById(id, true);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker :', err));
}
