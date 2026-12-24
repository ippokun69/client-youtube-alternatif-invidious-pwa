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

// Formats YouTube (« itag ») : 18 = MP4 360p avec son, 140 = audio M4A seul.
// 18 est le seul format courant qui réunit image et son dans un même fichier.
const VIDEO_ITAGS = [18];
const AUDIO_ITAGS = [140, 18];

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

let instance = store.get('instance') || DEFAULT_INSTANCES[0];

/** Instance active d'abord, puis les autres. */
const instanceOrder = () => [...new Set([instance, ...DEFAULT_INSTANCES])];

/** Télécharge du JSON avec un délai maximal. */
async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();          // échoue si l'instance renvoie un captcha HTML
    if (!Array.isArray(data)) throw new Error('réponse inattendue');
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
  $('btn-more').hidden = true;
  $('search-fallback').hidden = true;
  if (nextPage === 1) { $('results').replaceChildren(); seen.clear(); }
  setStatus($('search-status'), 'Recherche en cours…');

  try {
    const items = await api(`/search?q=${encodeURIComponent(query)}&page=${nextPage}&type=video`);
    if (id !== searchId) return;
    page = nextPage;
    const videos = items.filter((v) =>
      v.type === 'video' && /^[\w-]{11}$/.test(v.videoId) && !seen.has(v.videoId));
    videos.forEach((v) => seen.add(v.videoId));
    $('results').append(...videos.map(createCard));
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

function createCard(v) {
  const card = el('button', 'card');
  card.type = 'button';

  const thumb = el('span', 'thumb');
  const img = el('img');
  img.src = thumbnail(v.videoId);
  img.alt = '';
  img.loading = 'lazy';
  thumb.append(img);
  if (v.liveNow) thumb.append(el('span', 'duration', 'En direct'));
  else if (v.lengthSeconds > 0) thumb.append(el('span', 'duration', formatDuration(v.lengthSeconds)));

  const views = v.viewCount > 0
    ? `${new Intl.NumberFormat('fr', { notation: 'compact' }).format(v.viewCount)} vues` : '';
  card.append(
    thumb,
    el('span', 'card-title', v.title),
    el('span', 'card-meta', [v.author, views].filter(Boolean).join(' · ')),
  );
  card.addEventListener('click', () => openVideo({
    id: v.videoId, title: v.title, author: v.author, live: !!v.liveNow,
  }));
  return card;
}

/* =====================================================================
   4. LECTEUR
   Trois modes :
   - 'video' : <video> natif, compatible PiP ;
   - 'audio' : <audio> natif, continue écran éteint ;
   - 'embed' : iframe Invidious, secours si le flux direct est refusé.
     Le navigateur interdit de piloter la vidéo d'un iframe d'un autre
     domaine : dans ce mode, nos boutons PiP et arrière-plan sont inactifs.
   ===================================================================== */
let current = null;            // vidéo en cours
let mode = null;
let loadId = 0;                // annule les chargements dépassés
let handedOff = false;         // vrai si on est passé en audio automatiquement

const activeMedia = () => (mode === 'audio' ? audio : video);

/** Flux relayé par l'instance (local=true) : pas d'appel direct à Google. */
const streamUrl = (id, itag) => `${instance}/latest_version?id=${id}&itag=${itag}&local=true`;

function unload(media) {
  media.pause();
  media.removeAttribute('src');
  media.load();
}

/** Charge une URL dans un élément média ; rejette si erreur ou délai dépassé. */
function loadMedia(media, url) {
  return new Promise((resolve, reject) => {
    const finish = (fn, arg) => {
      clearTimeout(timer);
      media.removeEventListener('loadedmetadata', ok);
      media.removeEventListener('error', ko);
      fn(arg);
    };
    const ok = () => finish(resolve);
    const ko = () => finish(reject, new Error('flux indisponible'));
    const timer = setTimeout(ko, STREAM_TIMEOUT);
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
  $('btn-pip').disabled = next === 'embed' || !document.pictureInPictureEnabled;
}

/** Lance la lecture native (vidéo ou audio) à la position donnée. */
async function playNative(next, position = 0, autoplay = true) {
  const id = ++loadId;
  const media = next === 'audio' ? audio : video;
  const other = next === 'audio' ? video : audio;
  if (next === 'audio' && document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
  }
  unload(other);
  showMode(next);
  setStatus($('player-status'), 'Chargement…');

  for (const itag of next === 'audio' ? AUDIO_ITAGS : VIDEO_ITAGS) {
    try {
      await loadMedia(media, streamUrl(current.id, itag));
      if (id !== loadId) return false;
      if (position > 0) media.currentTime = position;
      setStatus($('player-status'), '');
      // Le navigateur peut refuser l'autoplay : l'utilisateur appuie alors sur lecture.
      if (autoplay) await media.play().catch(() => {});
      return id === loadId;
    } catch {
      if (id !== loadId) return false;
    }
  }
  unload(media);
  playEmbed('Cette instance refuse le flux direct : lecture dans le lecteur Invidious, sans mode audio ni fenêtre flottante. Essayez une autre instance dans les réglages.', position);
  return false;
}

/** Lecteur de secours : iframe de l'instance. */
function playEmbed(message = '', position = 0) {
  ++loadId;
  handedOff = false;
  unload(video);
  unload(audio);
  showMode('embed');
  const frame = el('iframe');
  frame.title = current.title;
  frame.allow = 'autoplay; fullscreen; picture-in-picture; encrypted-media';
  frame.allowFullscreen = true;
  frame.src = `${instance}/embed/${current.id}?autoplay=1&local=true&start=${Math.floor(position)}`;
  $('embed-pane').replaceChildren(frame);
  setStatus($('player-status'), message);
}

function openVideo(v, pushHistory = true) {
  // Le bouton « retour » d'Android ferme le lecteur au lieu de quitter l'app.
  if (pushHistory) {
    const url = `?v=${v.id}`;
    if (current) history.replaceState(v, '', url);
    else history.pushState(v, '', url);
  }
  current = v;
  handedOff = false;
  $('player').hidden = false;
  $('player-title').textContent = v.title;
  $('player-author').textContent = v.author || '';
  document.title = `${v.title} – LiteTube`;
  video.poster = thumbnail(v.id, 'hqdefault');
  $('audio-pane').style.backgroundImage = `url("${thumbnail(v.id, 'hqdefault')}")`;
  updateMediaSession();
  window.scrollTo({ top: 0 });
  // Un direct n'a pas de fichier 360p : on va droit au lecteur Invidious.
  if (v.live) playEmbed();
  else playNative('video');
}

function closePlayer() {
  ++loadId;
  current = null;
  handedOff = false;
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  unload(video);
  unload(audio);
  $('embed-pane').replaceChildren();
  $('player').hidden = true;
  setStatus($('player-status'), '');
  document.title = 'LiteTube';
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}

/* =====================================================================
   5. PICTURE-IN-PICTURE
   ===================================================================== */
async function togglePiP() {
  if (!document.pictureInPictureEnabled || !current) return;
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return;
    }
    if (mode === 'audio') {
      handedOff = false;
      if (!(await playNative('video', audio.currentTime))) return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
      setStatus($('player-status'), 'La vidéo charge encore, réessayez dans un instant.');
      return;
    }
    await video.requestPictureInPicture();
  } catch {
    // Chrome exige un appui récent ; il peut expirer pendant un chargement.
    setStatus($('player-status'), 'Appuyez de nouveau sur « Fenêtre flottante » pour l\'ouvrir.');
  }
}

/* =====================================================================
   6. LECTURE EN ARRIÈRE-PLAN
   Chrome Android met en pause un <video> dès que la page est masquée,
   mais laisse jouer un <audio>. On bascule donc la lecture sur <audio>
   au moment du masquage, puis on revient à la vidéo au retour.
   ===================================================================== */
let lastPause = -Infinity;
video.addEventListener('pause', () => { lastPause = performance.now(); });

document.addEventListener('visibilitychange', () => {
  if (!current) return;

  if (document.hidden) {
    if (mode !== 'video' || document.pictureInPictureElement) return;
    // Selon l'appareil, Chrome met la vidéo en pause juste avant l'événement.
    const wasPlaying = !video.ended && video.currentTime > 0 &&
      (!video.paused || performance.now() - lastPause < 300);
    if (!wasPlaying) return;
    handedOff = true;
    playNative('audio', video.currentTime);
  } else if (handedOff && mode === 'audio') {
    handedOff = false;
    // Respecte une pause faite depuis la notification ou l'écran verrouillé.
    playNative('video', audio.currentTime, !audio.paused);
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
  const seekBy = (delta) => {
    const m = activeMedia();
    m.currentTime = Math.min(Math.max(0, m.currentTime + delta), m.duration || Infinity);
  };
  const handlers = {
    play: () => activeMedia().play().catch(() => {}),
    pause: () => activeMedia().pause(),
    seekbackward: (d) => seekBy(-(d.seekOffset || 10)),
    seekforward: (d) => seekBy(d.seekOffset || 10),
    seekto: (d) => { activeMedia().currentTime = d.seekTime; },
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
  instance = next;
  store.set('instance', next);
  // Relance la vidéo en cours avec la nouvelle instance.
  if (current) openVideo(current, false);
}

/* =====================================================================
   8. ÉVÉNEMENTS ET DÉMARRAGE
   ===================================================================== */
const openById = (id, push) => openVideo({ id, title: 'Vidéo partagée', author: '' }, push);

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

$('btn-audio').addEventListener('click', () => {
  handedOff = false;
  if (mode === 'audio') playNative('video', audio.currentTime);
  else playNative('audio', video.currentTime || 0);
});
$('btn-pip').addEventListener('click', togglePiP);
$('btn-embed').addEventListener('click', () => {
  if (mode === 'embed') playNative('video');
  else playEmbed('', activeMedia().currentTime || 0);
});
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
