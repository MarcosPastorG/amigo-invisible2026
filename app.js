/**
 * ============================================================================
 * AMIGO INVISIBLE EN FAMILIA — Lógica Principal + Listas de Deseos en Vivo
 * 100% compatible con GitHub Pages · Sin servidores propios · Privacidad total
 * ============================================================================
 */

(() => {
  'use strict';

  /* --------------------------------------------------------------------------
   * Constantes de configuración y almacenamiento local
   * -------------------------------------------------------------------------- */
  const STORAGE_KEYS = {
    ACTIVE_DRAW: 'amigo_invisible_active_draw_v2',
    LEGACY_DRAW: 'amigo_invisible_active_draw_v1',
    SETUP_DRAFT: 'amigo_invisible_setup_draft_v1',
    BOARD_CACHE_PREFIX: 'amigo_invisible_board_cache_',
  };

  // Endpoint público CORS sin registro para sincronizar las listas de deseos
  const WISHLIST_API_BASE = 'https://api.telegra.ph';

  // Clave fija para ofuscación XOR tanto de enlaces como del tablón en la nube
  const XOR_KEY = new TextEncoder().encode('AmigoInvisible*Familia#2026!');

  // Estado en memoria del Modo Organizador
  let state = {
    event: {
      title: defaultEventTitle(),
      budget: '25 €',
      date: '',
      notes: '',
    },
    participants: [], // [{ id, name, exclusions: [id, ...] }]
    expandedParticipantId: null,
    mutualExclusions: true,
    activeDraw: null, // { createdAt, event, sync: { w, k }, members: [...], envelopes: [...] }
    orgActiveTab: 'links', // 'links' | 'wishes'
    orgEditingMember: null, // nombre del familiar cuya lista edita el organizador
  };

  // Caché en memoria del tablón de deseos actual: { members: string[], lists: Record<string, WishItem[]> }
  let currentBoardData = {
    members: [],
    lists: {},
  };

  // Cola secuencial para evitar condiciones de carrera al añadir/borrar deseos rápido
  let wishlistMutationQueue = Promise.resolve();

  let modalConfirmCallback = null;
  let toastTimer = null;

  /* --------------------------------------------------------------------------
   * Utilidades de URL, Fechas y Texto
   * -------------------------------------------------------------------------- */

  /**
   * Construye dinámicamente la URL base limpia usando origin + pathname.
   * Garantiza compatibilidad tanto en local como en subcarpetas de GitHub Pages
   * (ej. https://usuario.github.io/nombre-repo/).
   */
  function getBaseUrl() {
    if (window.location.origin && window.location.origin !== 'null') {
      return window.location.origin + window.location.pathname;
    }
    return window.location.href.split('?')[0].split('#')[0];
  }

  /**
   * Extrae el parámetro del sobre si la URL se abre en Modo Participante (?s=... o #s=...).
   */
  function extractUrlToken() {
    const searchParams = new URLSearchParams(window.location.search);
    if (searchParams.has('s')) {
      return searchParams.get('s') || '';
    }
    if (window.location.hash.startsWith('#s=')) {
      return window.location.hash.slice(3);
    }
    return null;
  }

  function defaultEventTitle() {
    const now = new Date();
    const year = now.getMonth() === 11 && now.getDate() > 26
      ? now.getFullYear() + 1
      : now.getFullYear();
    return `Amigo Invisible Familia ${year}`;
  }

  function computePresetDate(monthDay) {
    const [mm, dd] = monthDay.split('-').map(Number);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let targetYear = today.getFullYear();
    const candidate = new Date(targetYear, mm - 1, dd);

    if (candidate < today) {
      targetYear += 1;
    }

    const mStr = String(mm).padStart(2, '0');
    const dStr = String(dd).padStart(2, '0');
    return `${targetYear}-${mStr}-${dStr}`;
  }

  function formatSpanishDate(isoDate) {
    if (!isoDate) return 'Por concretar';
    const parts = isoDate.split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return isoDate;

    const dateObj = new Date(parts[0], parts[1] - 1, parts[2]);
    return new Intl.DateTimeFormat('es-ES', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(dateObj);
  }

  function generateId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID().slice(0, 8);
    }
    return Math.random().toString(36).slice(2, 10);
  }

  function getInitials(name) {
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return '?';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  /**
   * Normaliza un texto opcional para detectar si es una URL segura http(s).
   * Devuelve la URL limpia si todo el campo es un enlace, o null si es una nota de texto.
   */
  function parseSafeHttpUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || /\s/.test(trimmed)) return null;

    const candidate = /^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  /* --------------------------------------------------------------------------
   * Codificación / Decodificación Base64 URL-Safe + UTF-8 + Ofuscación XOR
   * -------------------------------------------------------------------------- */

  function computeChecksum(bytes) {
    let chk = 0x5A;
    for (let i = 0; i < bytes.length; i++) {
      chk = (((chk << 1) | (chk >>> 7)) ^ bytes[i]) & 0xFF;
    }
    return chk;
  }

  /**
   * Codifica cualquier objeto JSON en una cadena Base64 URL-safe ofuscada con XOR,
   * sal aleatoria de 2 bytes y byte de integridad (soporte completo UTF-8).
   */
  function encodeObfuscatedJson(obj) {
    const jsonStr = JSON.stringify(obj);
    const utf8Bytes = new TextEncoder().encode(jsonStr);
    const checksum = computeChecksum(utf8Bytes);

    const salt = new Uint8Array(2);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(salt);
    } else {
      salt[0] = Math.floor(Math.random() * 256);
      salt[1] = Math.floor(Math.random() * 256);
    }

    const out = new Uint8Array(3 + utf8Bytes.length);
    out[0] = salt[0];
    out[1] = salt[1];
    out[2] = checksum ^ XOR_KEY[0] ^ salt[0];

    for (let i = 0; i < utf8Bytes.length; i++) {
      const saltByte = i % 2 === 0 ? salt[0] : salt[1];
      out[3 + i] = utf8Bytes[i] ^ XOR_KEY[i % XOR_KEY.length] ^ saltByte;
    }

    let binary = '';
    for (let i = 0; i < out.length; i++) {
      binary += String.fromCharCode(out[i]);
    }

    return btoa(binary)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /**
   * Decodifica y verifica la integridad de una cadena generada por encodeObfuscatedJson.
   */
  function decodeObfuscatedJson(token) {
    if (!token || typeof token !== 'string' || !/^[A-Za-z0-9\-_]+$/.test(token)) {
      throw new Error('Formato de código no válido');
    }

    let base64 = token.replace(/-/g, '+').replace(/_/g, '/');
    const mod = base64.length % 4;
    if (mod === 1) {
      throw new Error('Longitud Base64 corrupta');
    }
    if (mod > 0) {
      base64 += '='.repeat(4 - mod);
    }

    const binary = atob(base64);
    if (binary.length < 6) {
      throw new Error('Contenido demasiado corto');
    }

    const raw = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      raw[i] = binary.charCodeAt(i);
    }

    const s0 = raw[0];
    const s1 = raw[1];
    const expectedChecksum = raw[2] ^ XOR_KEY[0] ^ s0;

    const utf8Bytes = new Uint8Array(raw.length - 3);
    for (let i = 0; i < utf8Bytes.length; i++) {
      const saltByte = i % 2 === 0 ? s0 : s1;
      utf8Bytes[i] = raw[3 + i] ^ XOR_KEY[i % XOR_KEY.length] ^ saltByte;
    }

    const actualChecksum = computeChecksum(utf8Bytes);
    if (actualChecksum !== expectedChecksum) {
      throw new Error('El código de verificación no coincide');
    }

    const jsonStr = new TextDecoder('utf-8', { fatal: true }).decode(utf8Bytes);
    return JSON.parse(jsonStr);
  }

  function encodeEnvelopePayload(payload) {
    return encodeObfuscatedJson(payload);
  }

  function decodeEnvelopePayload(token) {
    const data = decodeObfuscatedJson(token);
    if (
      !data ||
      typeof data.e !== 'string' || !data.e.trim() ||
      typeof data.r !== 'string' || !data.r.trim() ||
      typeof data.t !== 'string' || !data.t.trim()
    ) {
      throw new Error('Faltan campos esenciales en el sobre');
    }
    return data;
  }

  /**
   * Compacta un token hexadecimal de 60 caracteres a Base64url (40 caracteres)
   * para mantener los enlaces de WhatsApp lo más cortos posible.
   */
  function packHexToken(hexStr) {
    if (!hexStr) return '';
    if (!/^[0-9a-f]+$/i.test(hexStr) || hexStr.length % 2 !== 0) {
      return `~${hexStr}`;
    }
    let bin = '';
    for (let i = 0; i < hexStr.length; i += 2) {
      bin += String.fromCharCode(parseInt(hexStr.slice(i, i + 2), 16));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function unpackHexToken(packed) {
    if (!packed) return '';
    if (packed.startsWith('~')) return packed.slice(1);
    let b64 = packed.replace(/-/g, '+').replace(/_/g, '/');
    const mod = b64.length % 4;
    if (mod > 0) b64 += '='.repeat(4 - mod);
    const bin = atob(b64);
    let hex = '';
    for (let i = 0; i < bin.length; i++) {
      hex += bin.charCodeAt(i).toString(16).padStart(2, '0');
    }
    return hex;
  }

  /* --------------------------------------------------------------------------
   * Sincronización en la Nube de Listas de Deseos (0 spoilers, 0 cuentas)
   * -------------------------------------------------------------------------- */

  function getLocalBoardCacheKey(sync) {
    const id = sync && sync.w ? sync.w : 'local_fallback';
    return `${STORAGE_KEYS.BOARD_CACHE_PREFIX}${id}`;
  }

  function saveBoardToLocalCache(sync, board) {
    try {
      localStorage.setItem(getLocalBoardCacheKey(sync), JSON.stringify(board));
    } catch (_) {
      // Ignorar si almacenamiento restringido
    }
  }

  function loadBoardFromLocalCache(sync, fallbackMembers = []) {
    try {
      const raw = localStorage.getItem(getLocalBoardCacheKey(sync));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.lists === 'object') {
          return normalizeBoardData(parsed, fallbackMembers);
        }
      }
    } catch (_) {
      // Ignorar
    }
    return normalizeBoardData({ members: fallbackMembers, lists: {} }, fallbackMembers);
  }

  function normalizeBoardData(rawBoard, fallbackMembers = []) {
    const membersSet = new Set(
      Array.isArray(rawBoard?.m)
        ? rawBoard.m
        : Array.isArray(rawBoard?.members)
          ? rawBoard.members
          : fallbackMembers
    );
    fallbackMembers.forEach((m) => {
      if (m) membersSet.add(m);
    });

    const rawLists = rawBoard?.l || rawBoard?.lists || {};
    Object.keys(rawLists).forEach((name) => {
      if (name) membersSet.add(name);
    });

    const members = Array.from(membersSet);
    const lists = {};

    members.forEach((name) => {
      const arr = Array.isArray(rawLists[name]) ? rawLists[name] : [];
      lists[name] = arr
        .map((item) => ({
          id: String(item.i || item.id || generateId()),
          text: String(item.t || item.text || '').trim(),
          extra: String(item.e || item.extra || '').trim(),
        }))
        .filter((item) => item.text.length > 0);
    });

    return { members, lists };
  }

  function serializeBoardForCloud(board) {
    const compactLists = {};
    Object.entries(board.lists || {}).forEach(([name, items]) => {
      compactLists[name] = (items || []).map((item) => ({
        i: item.id,
        t: item.text,
        ...(item.extra ? { e: item.extra } : {}),
      }));
    });

    return encodeObfuscatedJson({
      v: 1,
      m: board.members || [],
      l: compactLists,
    });
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 7000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Crea un tablón compartido ofuscado en la nube al generar un sorteo nuevo.
   * Jamás guarda quién regala a quién: únicamente los nombres del grupo y sus listas vacías.
   */
  async function createCloudWishlistBoard(memberNames) {
    const initialBoard = normalizeBoardData({ members: memberNames, lists: {} }, memberNames);

    try {
      const accRes = await fetchWithTimeout(
        `${WISHLIST_API_BASE}/createAccount?short_name=SorteoFamiliar`
      );
      const accJson = await accRes.json();
      if (!accJson?.ok || !accJson.result?.access_token) {
        throw new Error('No se pudo inicializar cuenta efímera');
      }

      const rawAccessToken = accJson.result.access_token;
      const encodedContent = serializeBoardForCloud(initialBoard);

      const pageRes = await fetchWithTimeout(`${WISHLIST_API_BASE}/createPage`, {
        method: 'POST',
        body: new URLSearchParams({
          access_token: rawAccessToken,
          title: `SF-${generateId()}`,
          content: JSON.stringify([{ tag: 'p', children: [encodedContent] }]),
        }),
      });
      const pageJson = await pageRes.json();
      if (!pageJson?.ok || !pageJson.result?.path) {
        throw new Error('No se pudo crear el tablón de deseos');
      }

      const sync = {
        w: pageJson.result.path,
        k: packHexToken(rawAccessToken),
      };

      saveBoardToLocalCache(sync, initialBoard);
      return sync;
    } catch (_) {
      // Si no hay conexión en el momento de crear el sorteo, funciona en modo local sin fallar
      const fallbackSync = { w: '', k: '' };
      saveBoardToLocalCache(fallbackSync, initialBoard);
      return fallbackSync;
    }
  }

  /**
   * Descarga el estado más reciente de las listas de deseos del grupo.
   */
  async function fetchCloudWishlistBoard(sync, fallbackMembers = []) {
    if (!sync || !sync.w) {
      return {
        online: false,
        board: loadBoardFromLocalCache(sync, fallbackMembers),
      };
    }

    try {
      const res = await fetchWithTimeout(
        `${WISHLIST_API_BASE}/getPage/${encodeURIComponent(sync.w)}?return_content=true&_=${Date.now()}`,
        { cache: 'no-store' }
      );
      const json = await res.json();
      const encodedStr = json?.result?.content?.[0]?.children?.[0];
      if (!json?.ok || typeof encodedStr !== 'string') {
        throw new Error('Respuesta de tablón inválida');
      }

      const decoded = decodeObfuscatedJson(encodedStr);
      const board = normalizeBoardData(decoded, fallbackMembers);
      saveBoardToLocalCache(sync, board);
      return { online: true, board };
    } catch (_) {
      return {
        online: false,
        board: loadBoardFromLocalCache(sync, fallbackMembers),
      };
    }
  }

  /**
   * Actualiza de forma segura únicamente la lista de deseos de `personName`,
   * leyendo justo antes la última versión de la nube para no pisar deseos de otros familiares.
   */
  function updatePersonWishlist(sync, personName, mutatorFn, fallbackMembers = []) {
    wishlistMutationQueue = wishlistMutationQueue.then(async () => {
      const latest = await fetchCloudWishlistBoard(sync, fallbackMembers);
      const board = latest.board;

      if (!board.members.includes(personName)) {
        board.members.push(personName);
      }

      const currentItems = Array.isArray(board.lists[personName])
        ? [...board.lists[personName]]
        : [];
      board.lists[personName] = mutatorFn(currentItems);

      saveBoardToLocalCache(sync, board);

      if (!sync || !sync.w || !sync.k) {
        return { online: false, board };
      }

      const accessToken = unpackHexToken(sync.k);
      const encodedContent = serializeBoardForCloud(board);

      const editRes = await fetchWithTimeout(`${WISHLIST_API_BASE}/editPage/${encodeURIComponent(sync.w)}`, {
        method: 'POST',
        body: new URLSearchParams({
          access_token: accessToken,
          title: `SF-${sync.w.slice(0, 8)}`,
          content: JSON.stringify([{ tag: 'p', children: [encodedContent] }]),
        }),
      });
      const editJson = await editRes.json();
      if (!editJson?.ok) {
        throw new Error('Error guardando cambios en la nube');
      }

      return { online: true, board };
    });

    return wishlistMutationQueue;
  }

  /* --------------------------------------------------------------------------
   * Algoritmo de Sorteo: Fisher-Yates + Validación y Respaldo Exacto
   * -------------------------------------------------------------------------- */

  function fisherYatesShuffle(list) {
    const arr = [...list];
    for (let i = arr.length - 1; i > 0; i--) {
      const randIndex = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[randIndex]] = [arr[randIndex], arr[i]];
    }
    return arr;
  }

  function computeSecretSantaDraw(participants) {
    const n = participants.length;
    if (n < 3) {
      return {
        ok: false,
        reason: 'Se necesitan al menos 3 participantes para hacer el sorteo.',
      };
    }

    const exclusionSets = participants.map((p) => new Set(p.exclusions));
    const allowedReceivers = participants.map((_, giverIdx) => {
      const valid = [];
      for (let recIdx = 0; recIdx < n; recIdx++) {
        if (recIdx !== giverIdx && !exclusionSets[giverIdx].has(participants[recIdx].id)) {
          valid.push(recIdx);
        }
      }
      return valid;
    });

    for (let i = 0; i < n; i++) {
      if (allowedReceivers[i].length === 0) {
        return {
          ok: false,
          reason: `«${participants[i].name}» tiene excluidos a todos los demás y no tiene a quién regalar. Revisa sus exclusiones.`,
        };
      }
    }

    for (let recIdx = 0; recIdx < n; recIdx++) {
      const canReceiveFromSomeone = allowedReceivers.some((list) => list.includes(recIdx));
      if (!canReceiveFromSomeone) {
        return {
          ok: false,
          reason: `Nadie puede regalarle a «${participants[recIdx].name}» con las exclusiones actuales. Quita alguna restricción para continuar.`,
        };
      }
    }

    const allIndices = Array.from({ length: n }, (_, idx) => idx);

    // FASE 1: Muestreo uniforme mediante barajado Fisher-Yates
    const FAST_ATTEMPTS = 500;
    for (let attempt = 0; attempt < FAST_ATTEMPTS; attempt++) {
      const candidate = fisherYatesShuffle(allIndices);
      let isValid = true;

      for (let giverIdx = 0; giverIdx < n; giverIdx++) {
        const recIdx = candidate[giverIdx];
        if (recIdx === giverIdx || exclusionSets[giverIdx].has(participants[recIdx].id)) {
          isValid = false;
          break;
        }
      }

      if (isValid) {
        return {
          ok: true,
          pairs: participants.map((giver, idx) => ({
            giver,
            receiver: participants[candidate[idx]],
          })),
        };
      }
    }

    // FASE 2: Backtracking aleatorio con listas barajadas por Fisher-Yates y orden MRV
    const giverOrder = fisherYatesShuffle(allIndices).sort(
      (a, b) => allowedReceivers[a].length - allowedReceivers[b].length
    );
    const shuffledOptions = allowedReceivers.map((list) => fisherYatesShuffle(list));

    const assignment = new Array(n).fill(-1);
    const usedReceiver = new Array(n).fill(false);
    let operations = 0;
    const MAX_OPERATIONS = 60000;

    function backtrack(step) {
      if (step === n) return true;
      if (++operations > MAX_OPERATIONS) return false;

      const giverIdx = giverOrder[step];
      const candidates = shuffledOptions[giverIdx];

      for (let i = 0; i < candidates.length; i++) {
        const recIdx = candidates[i];
        if (!usedReceiver[recIdx]) {
          usedReceiver[recIdx] = true;
          assignment[giverIdx] = recIdx;

          if (backtrack(step + 1)) {
            return true;
          }

          usedReceiver[recIdx] = false;
          assignment[giverIdx] = -1;
        }
      }
      return false;
    }

    if (backtrack(0)) {
      return {
        ok: true,
        pairs: participants.map((giver, idx) => ({
          giver,
          receiver: participants[assignment[idx]],
        })),
      };
    }

    return {
      ok: false,
      reason: 'Las exclusiones marcadas hacen matemáticamente imposible emparejar a todo el grupo sin que nadie se quede colgado. Prueba a quitar alguna exclusión o añadir más participantes.',
    };
  }

  /* --------------------------------------------------------------------------
   * Persistencia en localStorage (Modo Organizador)
   * -------------------------------------------------------------------------- */

  function saveDraftToStorage() {
    try {
      const draft = {
        event: state.event,
        participants: state.participants,
        mutualExclusions: state.mutualExclusions,
      };
      localStorage.setItem(STORAGE_KEYS.SETUP_DRAFT, JSON.stringify(draft));
    } catch (_) {
      // Ignorar
    }
  }

  function loadDraftFromStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SETUP_DRAFT);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (parsed.event) {
          state.event = {
            title: parsed.event.title ?? defaultEventTitle(),
            budget: parsed.event.budget ?? '25 €',
            date: parsed.event.date ?? '',
            notes: parsed.event.notes ?? '',
          };
        }
        if (Array.isArray(parsed.participants)) {
          state.participants = parsed.participants.map((p) => ({
            id: String(p.id || generateId()),
            name: String(p.name || '').trim(),
            exclusions: Array.isArray(p.exclusions) ? p.exclusions.map(String) : [],
          })).filter((p) => p.name.length > 0);
        }
        if (typeof parsed.mutualExclusions === 'boolean') {
          state.mutualExclusions = parsed.mutualExclusions;
        }
      }
    } catch (_) {
      // Ignorar
    }
  }

  function saveActiveDrawToStorage() {
    try {
      if (state.activeDraw) {
        localStorage.setItem(STORAGE_KEYS.ACTIVE_DRAW, JSON.stringify(state.activeDraw));
      } else {
        localStorage.removeItem(STORAGE_KEYS.ACTIVE_DRAW);
        localStorage.removeItem(STORAGE_KEYS.LEGACY_DRAW);
      }
    } catch (_) {
      // Ignorar
    }
  }

  function loadActiveDrawFromStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.ACTIVE_DRAW) || localStorage.getItem(STORAGE_KEYS.LEGACY_DRAW);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        parsed.event &&
        Array.isArray(parsed.envelopes) &&
        parsed.envelopes.length >= 3
      ) {
        if (!parsed.members) {
          parsed.members = parsed.envelopes.map((env) => env.name);
        }
        if (!parsed.sync) {
          parsed.sync = { w: '', k: '' };
        }
        return parsed;
      }
    } catch (_) {
      // Ignorar
    }
    return null;
  }

  /* --------------------------------------------------------------------------
   * Referencias al DOM
   * -------------------------------------------------------------------------- */
  const dom = {
    headerSubtitle: document.getElementById('header-subtitle'),

    // Vistas principales
    viewSetup: document.getElementById('view-setup'),
    viewDistribution: document.getElementById('view-distribution'),
    viewParticipant: document.getElementById('view-participant'),
    viewError: document.getElementById('view-error'),

    // Configuración
    setupForm: document.getElementById('setup-form'),
    inputTitle: document.getElementById('event-title'),
    inputBudget: document.getElementById('event-budget'),
    inputDate: document.getElementById('event-date'),
    inputNotes: document.getElementById('event-notes'),
    presetDateBtns: document.querySelectorAll('[data-preset-date]'),
    runDrawBtn: document.getElementById('run-draw-btn'),
    runDrawBtnLabel: document.getElementById('run-draw-btn-label'),

    // Participantes
    participantInput: document.getElementById('participant-input'),
    addParticipantBtn: document.getElementById('add-participant-btn'),
    participantFeedback: document.getElementById('participant-feedback'),
    participantCountBadge: document.getElementById('participant-count-badge'),
    mutualToggle: document.getElementById('mutual-exclusion-toggle'),
    participantsList: document.getElementById('participants-list'),
    participantsEmpty: document.getElementById('participants-empty'),

    // Errores de sorteo
    drawErrorBox: document.getElementById('draw-error-box'),
    drawErrorTitle: document.getElementById('draw-error-title'),
    drawErrorMsg: document.getElementById('draw-error-msg'),

    // Panel Organizador (Reparto + Tablón de deseos)
    sentProgressPill: document.getElementById('sent-progress-pill'),
    distEventSummary: document.getElementById('dist-event-summary'),
    orgTabLinks: document.getElementById('org-tab-links'),
    orgTabWishes: document.getElementById('org-tab-wishes'),
    orgPanelLinks: document.getElementById('org-panel-links'),
    orgPanelWishes: document.getElementById('org-panel-wishes'),
    distributionList: document.getElementById('distribution-list'),
    orgSyncStatus: document.getElementById('org-sync-status'),
    orgRefreshWishesBtn: document.getElementById('org-refresh-wishes-btn'),
    orgWishlistsBoard: document.getElementById('org-wishlists-board'),
    editDrawBtn: document.getElementById('edit-draw-btn'),
    resetDrawBtn: document.getElementById('reset-draw-btn'),

    // Modo Participante
    participantGreeting: document.getElementById('participant-greeting'),
    participantEventTitle: document.getElementById('participant-event-title'),
    participantBudget: document.getElementById('participant-budget'),
    participantDate: document.getElementById('participant-date'),
    detailNotesWrap: document.getElementById('detail-notes-wrap'),
    participantNotes: document.getElementById('participant-notes'),
    giftClosedState: document.getElementById('gift-closed-state'),
    giftRevealedState: document.getElementById('gift-revealed-state'),
    revealBtn: document.getElementById('reveal-btn'),
    recipientName: document.getElementById('recipient-name'),
    recipientWishesHeading: document.getElementById('recipient-wishes-heading'),
    recipientWishesContent: document.getElementById('recipient-wishes-content'),
    refreshRecipientWishesBtn: document.getElementById('refresh-recipient-wishes-btn'),
    hideAgainBtn: document.getElementById('hide-again-btn'),
    celebrateAgainBtn: document.getElementById('celebrate-again-btn'),

    // Mi lista de deseos y tablón familiar (Modo Participante)
    participantSyncBadge: document.getElementById('participant-sync-badge'),
    myWishForm: document.getElementById('my-wish-form'),
    myWishText: document.getElementById('my-wish-text'),
    myWishLink: document.getElementById('my-wish-link'),
    addMyWishBtn: document.getElementById('add-my-wish-btn'),
    myWishFeedback: document.getElementById('my-wish-feedback'),
    myWishesList: document.getElementById('my-wishes-list'),
    toggleFamilyBoardBtn: document.getElementById('toggle-family-board-btn'),
    familyBoardBody: document.getElementById('family-board-body'),
    partRefreshBoardBtn: document.getElementById('part-refresh-board-btn'),
    participantFamilyBoard: document.getElementById('participant-family-board'),

    goOrganizerLink: document.getElementById('go-organizer-link'),
    errorHomeBtn: document.getElementById('error-home-btn'),

    // Modal y Toast
    confirmModal: document.getElementById('confirm-modal'),
    modalTitle: document.getElementById('modal-title'),
    modalDesc: document.getElementById('modal-desc'),
    modalCancelBtn: document.getElementById('modal-cancel-btn'),
    modalConfirmBtn: document.getElementById('modal-confirm-btn'),
    toast: document.getElementById('toast'),
    confettiCanvas: document.getElementById('confetti-canvas'),
  };

  /* --------------------------------------------------------------------------
   * Utilidades de UI y Renderizado Común de Deseos
   * -------------------------------------------------------------------------- */

  function showOnlyView(activeSection) {
    [dom.viewSetup, dom.viewDistribution, dom.viewParticipant, dom.viewError].forEach((sec) => {
      sec.hidden = sec !== activeSection;
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function showToast(message) {
    if (toastTimer) clearTimeout(toastTimer);
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, 2600);
  }

  function openConfirmModal({ title, description, confirmLabel, onConfirm }) {
    dom.modalTitle.textContent = title;
    dom.modalDesc.textContent = description;
    dom.modalConfirmBtn.textContent = confirmLabel || 'Confirmar';
    modalConfirmCallback = onConfirm;
    dom.confirmModal.hidden = false;
    dom.modalCancelBtn.focus();
  }

  function closeConfirmModal() {
    dom.confirmModal.hidden = true;
    modalConfirmCallback = null;
  }

  function updateSyncBadgeElement(badgeEl, status) {
    if (!badgeEl) return;
    badgeEl.classList.remove('is-saving', 'is-offline');
    if (status === 'saving') {
      badgeEl.textContent = '⏳ Guardando...';
      badgeEl.classList.add('is-saving');
    } else if (status === 'online') {
      badgeEl.textContent = '☁️ Sincronizado';
    } else {
      badgeEl.textContent = '💾 Solo en este dispositivo';
      badgeEl.classList.add('is-offline');
    }
  }

  /**
   * Construye un elemento <li> seguro para un deseo individual (con o sin botón Quitar).
   */
  function createWishItemElement(item, onDelete = null) {
    const li = document.createElement('li');
    li.className = 'wish-item';

    const main = document.createElement('div');
    main.className = 'wish-item-main';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'wish-item-title';
    titleSpan.textContent = `🎁 ${item.text}`;
    main.appendChild(titleSpan);

    if (item.extra) {
      const directUrl = parseSafeHttpUrl(item.extra);
      if (directUrl) {
        const linkEl = document.createElement('a');
        linkEl.className = 'wish-item-link';
        linkEl.href = directUrl;
        linkEl.target = '_blank';
        linkEl.rel = 'noopener noreferrer';
        linkEl.textContent = '🔗 Ver enlace de tienda / referencia ↗';
        main.appendChild(linkEl);
      } else {
        const detailSpan = document.createElement('span');
        detailSpan.className = 'wish-item-detail';
        detailSpan.textContent = item.extra;
        main.appendChild(detailSpan);
      }
    }

    li.appendChild(main);

    if (typeof onDelete === 'function') {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-delete-wish';
      delBtn.setAttribute('aria-label', `Quitar «${item.text}» de la lista`);
      delBtn.title = 'Quitar de la lista';
      delBtn.textContent = '✕ Quitar';
      delBtn.addEventListener('click', () => onDelete(item.id));
      li.appendChild(delBtn);
    }

    return li;
  }

  /**
   * Renderiza el tablón completo de deseos de todos los participantes.
   * Permite modo lectura (para participantes) o modo con edición opcional (para organizador).
   */
  function renderFamilyBoard(containerEl, {
    board,
    highlightSelfName = '',
    allowOrganizerEdit = false,
    onAddWishForMember = null,
    onRemoveWishForMember = null,
  }) {
    containerEl.innerHTML = '';
    const members = board.members || [];

    if (members.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wish-empty-hint';
      empty.textContent = 'Todavía no hay participantes sincronizados en este tablón.';
      containerEl.appendChild(empty);
      return;
    }

    members.forEach((memberName) => {
      const wishes = board.lists[memberName] || [];
      const card = document.createElement('div');
      card.className = 'member-wish-card';

      const header = document.createElement('div');
      header.className = 'member-wish-card-header';

      const personWrap = document.createElement('div');
      personWrap.className = 'member-wish-person';

      const avatar = document.createElement('span');
      avatar.className = 'avatar-circle';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = getInitials(memberName);

      const nameEl = document.createElement('span');
      nameEl.className = 'member-wish-name';
      nameEl.textContent = memberName === highlightSelfName ? `${memberName} (Tú)` : memberName;

      personWrap.appendChild(avatar);
      personWrap.appendChild(nameEl);

      const rightControls = document.createElement('div');
      rightControls.className = 'participant-actions';

      const countBadge = document.createElement('span');
      countBadge.className = `member-wish-count${wishes.length > 0 ? ' has-items' : ''}`;
      countBadge.textContent = wishes.length === 0
        ? 'Sin apuntar aún'
        : `${wishes.length} ${wishes.length === 1 ? 'idea' : 'ideas'}`;
      rightControls.appendChild(countBadge);

      const isEditingThis = allowOrganizerEdit && state.orgEditingMember === memberName;

      if (allowOrganizerEdit) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn-excl-toggle';
        editBtn.textContent = isEditingThis ? 'Cerrar' : 'Editar deseos';
        editBtn.addEventListener('click', () => {
          state.orgEditingMember = isEditingThis ? null : memberName;
          renderOrganizerWishlistsBoard();
        });
        rightControls.appendChild(editBtn);
      }

      header.appendChild(personWrap);
      header.appendChild(rightControls);
      card.appendChild(header);

      if (wishes.length === 0) {
        const emptyMsg = document.createElement('p');
        emptyMsg.className = 'recipient-wishes-empty';
        emptyMsg.textContent = `${memberName} aún no ha añadido regalos a su lista.`;
        card.appendChild(emptyMsg);
      } else {
        const ul = document.createElement('ul');
        ul.className = 'wish-items-list';
        wishes.forEach((wish) => {
          const deleteHandler = isEditingThis && onRemoveWishForMember
            ? (wishId) => onRemoveWishForMember(memberName, wishId)
            : null;
          ul.appendChild(createWishItemElement(wish, deleteHandler));
        });
        card.appendChild(ul);
      }

      // Editor desplegable en el panel del organizador (útil para ayudar a familiares mayores)
      if (isEditingThis && onAddWishForMember) {
        const editor = document.createElement('form');
        editor.className = 'member-inline-editor';
        editor.innerHTML = `
          <div class="field">
            <input type="text" class="field-input field-input--compact org-wish-text" placeholder="Añadir deseo para ${escapeHtml(memberName)}..." maxlength="120" required />
          </div>
          <div class="wish-form-secondary-row">
            <input type="text" class="field-input field-input--compact org-wish-extra" placeholder="Enlace o talla/detalle (opcional)" maxlength="240" />
            <button type="submit" class="btn btn--secondary btn--small">+ Añadir</button>
          </div>
        `;
        editor.addEventListener('submit', (ev) => {
          ev.preventDefault();
          const textInput = editor.querySelector('.org-wish-text');
          const extraInput = editor.querySelector('.org-wish-extra');
          const cleanText = textInput.value.trim();
          const cleanExtra = extraInput.value.trim();
          if (!cleanText) return;
          textInput.value = '';
          extraInput.value = '';
          onAddWishForMember(memberName, cleanText, cleanExtra);
        });
        card.appendChild(editor);
      }

      containerEl.appendChild(card);
    });
  }

  /* --------------------------------------------------------------------------
   * Modo Organizador: Paso 1 (Configuración de Participantes y Sorteo)
   * -------------------------------------------------------------------------- */

  function syncFormFromState() {
    dom.inputTitle.value = state.event.title;
    dom.inputBudget.value = state.event.budget;
    dom.inputDate.value = state.event.date;
    dom.inputNotes.value = state.event.notes;
    dom.mutualToggle.checked = state.mutualExclusions;
    highlightMatchingPresetDate();
  }

  function highlightMatchingPresetDate() {
    const currentVal = dom.inputDate.value;
    dom.presetDateBtns.forEach((btn) => {
      const presetIso = computePresetDate(btn.dataset.presetDate);
      btn.classList.toggle('is-active', currentVal === presetIso);
    });
  }

  function showParticipantFeedback(msg) {
    if (!msg) {
      dom.participantFeedback.hidden = true;
      dom.participantFeedback.textContent = '';
      return;
    }
    dom.participantFeedback.textContent = msg;
    dom.participantFeedback.hidden = false;
  }

  function hideDrawError() {
    dom.drawErrorBox.hidden = true;
  }

  function showDrawError(title, message) {
    dom.drawErrorTitle.textContent = title;
    dom.drawErrorMsg.textContent = message;
    dom.drawErrorBox.hidden = false;
    dom.drawErrorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function addParticipant() {
    const cleanName = dom.participantInput.value.trim().replace(/\s+/g, ' ');
    if (!cleanName) {
      showParticipantFeedback('Escribe un nombre antes de pulsar Añadir.');
      dom.participantInput.focus();
      return;
    }

    const exists = state.participants.some(
      (p) => p.name.toLocaleLowerCase('es-ES') === cleanName.toLocaleLowerCase('es-ES')
    );

    if (exists) {
      showParticipantFeedback(`«${cleanName}» ya está en la lista. Añade una inicial o apodo si hay dos familiares con el mismo nombre.`);
      dom.participantInput.select();
      return;
    }

    showParticipantFeedback('');
    hideDrawError();

    state.participants.push({
      id: generateId(),
      name: cleanName,
      exclusions: [],
    });

    dom.participantInput.value = '';
    dom.participantInput.focus();

    saveDraftToStorage();
    renderParticipantsList();
  }

  function removeParticipant(personId) {
    state.participants = state.participants
      .filter((p) => p.id !== personId)
      .map((p) => ({
        ...p,
        exclusions: p.exclusions.filter((exId) => exId !== personId),
      }));

    if (state.expandedParticipantId === personId) {
      state.expandedParticipantId = null;
    }

    hideDrawError();
    saveDraftToStorage();
    renderParticipantsList();
  }

  function toggleExclusion(giverId, targetId) {
    const giver = state.participants.find((p) => p.id === giverId);
    const target = state.participants.find((p) => p.id === targetId);
    if (!giver || !target || giverId === targetId) return;

    const isCurrentlyExcluded = giver.exclusions.includes(targetId);

    if (isCurrentlyExcluded) {
      giver.exclusions = giver.exclusions.filter((id) => id !== targetId);
      if (state.mutualExclusions) {
        target.exclusions = target.exclusions.filter((id) => id !== giverId);
      }
    } else {
      giver.exclusions.push(targetId);
      if (state.mutualExclusions && !target.exclusions.includes(giverId)) {
        target.exclusions.push(giverId);
      }
    }

    hideDrawError();
    saveDraftToStorage();
    renderParticipantsList();
  }

  function renderParticipantsList() {
    const total = state.participants.length;
    const isReady = total >= 3;

    if (total === 0) {
      dom.participantCountBadge.textContent = '0 participantes (mínimo 3)';
    } else if (total < 3) {
      const remaining = 3 - total;
      dom.participantCountBadge.textContent = `${total} ${total === 1 ? 'participante' : 'participantes'} (falta${remaining > 1 ? 'n' : ''} ${remaining})`;
    } else {
      dom.participantCountBadge.textContent = `${total} participantes listos ✓`;
    }
    dom.participantCountBadge.classList.toggle('is-ready', isReady);

    dom.participantsEmpty.hidden = total > 0;
    dom.participantsList.innerHTML = '';

    if (total === 0) return;

    const idToName = new Map(state.participants.map((p) => [p.id, p.name]));

    state.participants.forEach((person) => {
      const li = document.createElement('li');
      const isExpanded = state.expandedParticipantId === person.id;
      li.className = `participant-item${isExpanded ? ' is-expanded' : ''}`;

      const row = document.createElement('div');
      row.className = 'participant-row';

      const ident = document.createElement('div');
      ident.className = 'participant-ident';

      const avatar = document.createElement('span');
      avatar.className = 'avatar-circle';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = getInitials(person.name);

      const meta = document.createElement('div');
      meta.className = 'participant-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'participant-name';
      nameEl.textContent = person.name;
      meta.appendChild(nameEl);

      const excludedNames = person.exclusions
        .map((id) => idToName.get(id))
        .filter(Boolean);

      if (excludedNames.length > 0) {
        const exclSummary = document.createElement('span');
        exclSummary.className = 'participant-excl-summary';
        exclSummary.textContent = `No regala a: ${excludedNames.join(', ')}`;
        meta.appendChild(exclSummary);
      }

      ident.appendChild(avatar);
      ident.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'participant-actions';

      if (total >= 2) {
        const exclBtn = document.createElement('button');
        exclBtn.type = 'button';
        const exclCount = excludedNames.length;
        exclBtn.className = `btn-excl-toggle${exclCount > 0 ? ' has-exclusions' : ''}`;
        exclBtn.setAttribute('aria-expanded', String(isExpanded));
        exclBtn.textContent = isExpanded
          ? 'Cerrar'
          : exclCount > 0
            ? `Exclusiones (${exclCount})`
            : 'Exclusiones';

        exclBtn.addEventListener('click', () => {
          state.expandedParticipantId = isExpanded ? null : person.id;
          renderParticipantsList();
        });
        actions.appendChild(exclBtn);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn-remove-person';
      removeBtn.setAttribute('aria-label', `Eliminar a ${person.name}`);
      removeBtn.title = `Eliminar a ${person.name}`;
      removeBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      `;
      removeBtn.addEventListener('click', () => removeParticipant(person.id));
      actions.appendChild(removeBtn);

      row.appendChild(ident);
      row.appendChild(actions);
      li.appendChild(row);

      if (isExpanded && total >= 2) {
        const drawer = document.createElement('div');
        drawer.className = 'exclusion-drawer';

        const drawerTitle = document.createElement('p');
        drawerTitle.className = 'exclusion-drawer-title';
        drawerTitle.innerHTML = `Marca a quién <strong>NO</strong> puede regalar <strong>${escapeHtml(person.name)}</strong>:`;

        const chipsWrap = document.createElement('div');
        chipsWrap.className = 'exclusion-chips';

        state.participants
          .filter((other) => other.id !== person.id)
          .forEach((other) => {
            const excluded = person.exclusions.includes(other.id);
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `excl-chip${excluded ? ' is-excluded' : ''}`;
            chip.setAttribute('aria-pressed', String(excluded));
            chip.textContent = excluded ? `✕ ${other.name}` : other.name;
            chip.addEventListener('click', () => toggleExclusion(person.id, other.id));
            chipsWrap.appendChild(chip);
          });

        drawer.appendChild(drawerTitle);
        drawer.appendChild(chipsWrap);
        li.appendChild(drawer);
      }

      dom.participantsList.appendChild(li);
    });
  }

  /* --------------------------------------------------------------------------
   * Modo Organizador: Paso 2 (Ejecución, Reparto y Tablón de Deseos)
   * -------------------------------------------------------------------------- */

  async function handleRunDraw(ev) {
    ev.preventDefault();
    hideDrawError();

    const title = dom.inputTitle.value.trim() || defaultEventTitle();
    const budget = dom.inputBudget.value.trim() || 'Sin límite fijado';
    const date = dom.inputDate.value.trim();
    const notes = dom.inputNotes.value.trim();

    state.event = { title, budget, date, notes };
    saveDraftToStorage();

    if (state.participants.length < 3) {
      showDrawError(
        'Faltan participantes',
        'Añade al menos a 3 personas en la lista para poder celebrar el Amigo Invisible.'
      );
      dom.participantInput.focus();
      return;
    }

    const result = computeSecretSantaDraw(state.participants);
    if (!result.ok) {
      showDrawError('Sorteo imposible con estas exclusiones', result.reason);
      return;
    }

    // Mostrar estado de creación mientras se prepara el tablón de deseos en la nube
    dom.runDrawBtn.disabled = true;
    dom.runDrawBtnLabel.textContent = '⏳ Preparando sobres y listas de deseos...';

    const memberNames = state.participants.map((p) => p.name);
    const sync = await createCloudWishlistBoard(memberNames);

    dom.runDrawBtn.disabled = false;
    dom.runDrawBtnLabel.textContent = '🎄 Realizar sorteo secreto';

    const envelopes = result.pairs.map(({ giver, receiver }) => {
      const token = encodeEnvelopePayload({
        v: 2,
        e: giver.name,
        r: receiver.name,
        t: title,
        p: budget,
        f: date,
        n: notes,
        w: sync.w,
        k: sync.k,
      });

      return {
        id: giver.id,
        name: giver.name,
        token,
        sent: false,
      };
    });

    state.activeDraw = {
      createdAt: new Date().toISOString(),
      event: { title, budget, date, notes },
      sync,
      members: memberNames,
      envelopes,
    };

    state.orgActiveTab = 'links';
    state.orgEditingMember = null;
    currentBoardData = loadBoardFromLocalCache(sync, memberNames);

    saveActiveDrawToStorage();
    renderDistributionView();
    showOnlyView(dom.viewDistribution);
    showToast('🎄 ¡Sorteo y listas de deseos creados!');
  }

  function buildParticipantUrl(token) {
    return `${getBaseUrl()}?s=${token}`;
  }

  function buildWhatsAppUrl(personName, eventTitle, secretUrl) {
    const message = [
      `🎄 ¡Hola, ${personName}! Ya tenemos hecho el sorteo de *${eventTitle}*.`,
      '',
      '🎁 Entra en tu enlace secreto para ver a quién te toca regalar y apuntar qué te gustaría recibir en tu lista de deseos:',
      secretUrl,
    ].join('\n');

    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const tempArea = document.createElement('textarea');
    tempArea.value = text;
    tempArea.style.position = 'fixed';
    tempArea.style.left = '-9999px';
    document.body.appendChild(tempArea);
    tempArea.focus();
    tempArea.select();
    document.execCommand('copy');
    document.body.removeChild(tempArea);
  }

  function setOrganizerTab(tabName) {
    state.orgActiveTab = tabName;
    const isLinks = tabName === 'links';

    dom.orgTabLinks.classList.toggle('is-active', isLinks);
    dom.orgTabLinks.setAttribute('aria-selected', String(isLinks));
    dom.orgPanelLinks.hidden = !isLinks;

    dom.orgTabWishes.classList.toggle('is-active', !isLinks);
    dom.orgTabWishes.setAttribute('aria-selected', String(!isLinks));
    dom.orgPanelWishes.hidden = isLinks;

    if (!isLinks && state.activeDraw) {
      refreshOrganizerWishlists();
    }
  }

  async function refreshOrganizerWishlists() {
    if (!state.activeDraw) return;
    const { sync, members } = state.activeDraw;
    updateSyncBadgeElement(dom.orgSyncStatus, 'saving');
    const { online, board } = await fetchCloudWishlistBoard(sync, members);
    currentBoardData = board;
    updateSyncBadgeElement(dom.orgSyncStatus, online ? 'online' : 'offline');
    renderOrganizerWishlistsBoard();
  }

  function renderOrganizerWishlistsBoard() {
    if (!state.activeDraw) return;
    const { sync, members } = state.activeDraw;

    renderFamilyBoard(dom.orgWishlistsBoard, {
      board: currentBoardData,
      allowOrganizerEdit: true,
      onAddWishForMember: async (memberName, text, extra) => {
        updateSyncBadgeElement(dom.orgSyncStatus, 'saving');
        try {
          const { online, board } = await updatePersonWishlist(
            sync,
            memberName,
            (items) => [...items, { id: generateId(), text, extra }],
            members
          );
          currentBoardData = board;
          updateSyncBadgeElement(dom.orgSyncStatus, online ? 'online' : 'offline');
          renderOrganizerWishlistsBoard();
          showToast(`Deseo añadido a la lista de ${memberName}`);
        } catch (_) {
          updateSyncBadgeElement(dom.orgSyncStatus, 'offline');
          showToast('No se pudo sincronizar en este momento');
        }
      },
      onRemoveWishForMember: async (memberName, wishId) => {
        updateSyncBadgeElement(dom.orgSyncStatus, 'saving');
        try {
          const { online, board } = await updatePersonWishlist(
            sync,
            memberName,
            (items) => items.filter((item) => item.id !== wishId),
            members
          );
          currentBoardData = board;
          updateSyncBadgeElement(dom.orgSyncStatus, online ? 'online' : 'offline');
          renderOrganizerWishlistsBoard();
          showToast('Deseo eliminado');
        } catch (_) {
          updateSyncBadgeElement(dom.orgSyncStatus, 'offline');
        }
      },
    });
  }

  function updateSentProgressUI() {
    if (!state.activeDraw) return;
    const total = state.activeDraw.envelopes.length;
    const sentCount = state.activeDraw.envelopes.filter((env) => env.sent).length;

    dom.sentProgressPill.textContent = sentCount === total
      ? `¡Todos enviados! (${sentCount}/${total})`
      : `${sentCount} de ${total} enviados`;

    dom.sentProgressPill.classList.toggle('all-sent', sentCount === total);
  }

  function renderDistributionView() {
    if (!state.activeDraw) return;
    const { event, envelopes, sync, members } = state.activeDraw;

    dom.headerSubtitle.textContent = 'Panel privado · Enlaces secretos y listas de deseos del grupo';

    dom.distEventSummary.innerHTML = '';
    [
      { label: 'Evento', value: event.title },
      { label: 'Presupuesto', value: event.budget || 'Libre' },
      { label: 'Entrega', value: formatSpanishDate(event.date) },
    ].forEach(({ label, value }) => {
      const span = document.createElement('span');
      span.innerHTML = `${escapeHtml(label)}: <strong>${escapeHtml(value)}</strong>`;
      dom.distEventSummary.appendChild(span);
    });

    updateSentProgressUI();

    dom.distributionList.innerHTML = '';

    envelopes.forEach((env) => {
      const secretUrl = buildParticipantUrl(env.token);
      const waUrl = buildWhatsAppUrl(env.name, event.title, secretUrl);

      const li = document.createElement('li');
      li.className = `dist-card${env.sent ? ' is-sent' : ''}`;

      const header = document.createElement('div');
      header.className = 'dist-card-header';

      const personWrap = document.createElement('div');
      personWrap.className = 'dist-person';

      const avatar = document.createElement('span');
      avatar.className = 'avatar-circle';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = env.sent ? '✓' : getInitials(env.name);

      const nameSpan = document.createElement('span');
      nameSpan.className = 'dist-person-name';
      nameSpan.textContent = env.name;

      personWrap.appendChild(avatar);
      personWrap.appendChild(nameSpan);

      const checkLabel = document.createElement('label');
      checkLabel.className = 'sent-check-label';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(env.sent);

      const checkText = document.createElement('span');
      checkText.textContent = env.sent ? 'Enviado' : 'Marcar enviado';

      checkbox.addEventListener('change', () => {
        env.sent = checkbox.checked;
        li.classList.toggle('is-sent', env.sent);
        avatar.textContent = env.sent ? '✓' : getInitials(env.name);
        checkText.textContent = env.sent ? 'Enviado' : 'Marcar enviado';
        saveActiveDrawToStorage();
        updateSentProgressUI();
      });

      checkLabel.appendChild(checkbox);
      checkLabel.appendChild(checkText);

      header.appendChild(personWrap);
      header.appendChild(checkLabel);

      const btnGroup = document.createElement('div');
      btnGroup.className = 'dist-card-buttons';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn--outline';
      copyBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
        </svg>
        <span>Copiar enlace</span>
      `;

      copyBtn.addEventListener('click', async () => {
        try {
          await copyTextToClipboard(secretUrl);
          const spanLabel = copyBtn.querySelector('span');
          copyBtn.classList.add('is-copied');
          spanLabel.textContent = '¡Copiado!';
          showToast(`Enlace de ${env.name} copiado al portapapeles`);
          setTimeout(() => {
            copyBtn.classList.remove('is-copied');
            spanLabel.textContent = 'Copiar enlace';
          }, 2200);
        } catch (_) {
          showToast('No se pudo copiar automáticamente. Usa el botón de WhatsApp.');
        }
      });

      const waLink = document.createElement('a');
      waLink.href = waUrl;
      waLink.target = '_blank';
      waLink.rel = 'noopener noreferrer';
      waLink.className = 'btn btn--whatsapp';
      waLink.innerHTML = `
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>
        </svg>
        <span>Enviar por WhatsApp</span>
      `;

      waLink.addEventListener('click', () => {
        if (!env.sent) {
          env.sent = true;
          checkbox.checked = true;
          li.classList.add('is-sent');
          avatar.textContent = '✓';
          checkText.textContent = 'Enviado';
          saveActiveDrawToStorage();
          updateSentProgressUI();
        }
      });

      btnGroup.appendChild(copyBtn);
      btnGroup.appendChild(waLink);

      li.appendChild(header);
      li.appendChild(btnGroup);
      dom.distributionList.appendChild(li);
    });

    currentBoardData = loadBoardFromLocalCache(sync, members);
    renderOrganizerWishlistsBoard();
    setOrganizerTab(state.orgActiveTab);
  }

  /* --------------------------------------------------------------------------
   * Modo Participante: Revelación + Mi Lista de Deseos + Deseos Destinatario
   * -------------------------------------------------------------------------- */

  function initParticipantMode(token) {
    const cleanHome = getBaseUrl();
    dom.goOrganizerLink.href = cleanHome;
    dom.errorHomeBtn.href = cleanHome;

    let payload;
    try {
      payload = decodeEnvelopePayload(token);
    } catch (_) {
      dom.headerSubtitle.textContent = 'No hemos podido leer este sobre secreto';
      showOnlyView(dom.viewError);
      return;
    }

    const selfName = payload.e;
    const recipientName = payload.r;
    const sync = {
      w: payload.w || '',
      k: payload.k || '',
    };
    const fallbackMembers = [selfName, recipientName];

    document.title = `Sobre de ${selfName} · ${payload.t}`;
    dom.headerSubtitle.textContent = 'Tu sobre secreto y tu lista de deseos';

    dom.participantGreeting.textContent = `¡Hola, ${selfName}!`;
    dom.participantEventTitle.textContent = payload.t;
    dom.participantBudget.textContent = payload.p && payload.p.trim() ? payload.p : 'Libre';
    dom.participantDate.textContent = formatSpanishDate(payload.f);

    if (payload.n && payload.n.trim()) {
      dom.participantNotes.textContent = payload.n;
      dom.detailNotesWrap.hidden = false;
    } else {
      dom.detailNotesWrap.hidden = true;
    }

    dom.recipientName.textContent = recipientName;
    dom.recipientWishesHeading.textContent = `🎁 Lo que le gustaría a ${recipientName}`;

    // Mantener oculto el nombre y su lista de deseos al cargar para evitar miradas indiscretas
    dom.giftClosedState.hidden = false;
    dom.giftRevealedState.hidden = true;
    dom.revealBtn.classList.remove('is-opening');

    // Cargar caché inmediata y lanzar sincronización en vivo con la nube
    currentBoardData = loadBoardFromLocalCache(sync, fallbackMembers);
    renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers);
    refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers);

    let openingBusy = false;

    dom.revealBtn.onclick = () => {
      if (openingBusy) return;
      openingBusy = true;
      dom.revealBtn.classList.add('is-opening');

      setTimeout(() => {
        dom.giftClosedState.hidden = true;
        dom.giftRevealedState.hidden = false;
        dom.revealBtn.classList.remove('is-opening');
        openingBusy = false;
        launchConfetti();
        // Refrescar por si el destinatario acaba de actualizar su lista
        refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers);
      }, 420);
    };

    dom.hideAgainBtn.onclick = () => {
      dom.giftRevealedState.hidden = true;
      dom.giftClosedState.hidden = false;
    };

    dom.celebrateAgainBtn.onclick = () => {
      launchConfetti();
    };

    dom.refreshRecipientWishesBtn.onclick = () => {
      refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers, true);
    };

    dom.partRefreshBoardBtn.onclick = () => {
      refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers, true);
    };

    // Añadir nuevo deseo a mi propia lista
    dom.myWishForm.onsubmit = async (ev) => {
      ev.preventDefault();
      const wishText = dom.myWishText.value.trim();
      const wishExtra = dom.myWishLink.value.trim();

      if (!wishText) {
        dom.myWishFeedback.textContent = 'Escribe qué te gustaría recibir antes de pulsar Añadir.';
        dom.myWishFeedback.hidden = false;
        dom.myWishText.focus();
        return;
      }

      dom.myWishFeedback.hidden = true;
      dom.addMyWishBtn.disabled = true;
      updateSyncBadgeElement(dom.participantSyncBadge, 'saving');

      const newItem = {
        id: generateId(),
        text: wishText,
        extra: wishExtra,
      };

      dom.myWishText.value = '';
      dom.myWishLink.value = '';

      try {
        const { online, board } = await updatePersonWishlist(
          sync,
          selfName,
          (items) => [...items, newItem],
          fallbackMembers
        );
        currentBoardData = board;
        updateSyncBadgeElement(dom.participantSyncBadge, online ? 'online' : 'offline');
        renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers);
        showToast('🎁 ¡Añadido a tu lista de deseos!');
      } catch (_) {
        updateSyncBadgeElement(dom.participantSyncBadge, 'offline');
        renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers);
        showToast('Guardado en tu móvil (revisa tu conexión para compartirlo)');
      } finally {
        dom.addMyWishBtn.disabled = false;
        dom.myWishText.focus();
      }
    };

    dom.myWishText.oninput = () => {
      if (!dom.myWishFeedback.hidden) dom.myWishFeedback.hidden = true;
    };

    // Desplegable del tablón familiar completo
    dom.toggleFamilyBoardBtn.onclick = () => {
      const isExpanded = dom.toggleFamilyBoardBtn.getAttribute('aria-expanded') === 'true';
      const nextState = !isExpanded;
      dom.toggleFamilyBoardBtn.setAttribute('aria-expanded', String(nextState));
      dom.familyBoardBody.hidden = !nextState;
      if (nextState) {
        refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers);
      }
    };

    // Auto-refrescar al volver a abrir la pestaña del navegador en el móvil
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers);
      }
    });

    showOnlyView(dom.viewParticipant);
  }

  async function refreshParticipantWishlists(selfName, recipientName, sync, fallbackMembers, notifyToast = false) {
    updateSyncBadgeElement(dom.participantSyncBadge, 'saving');
    const { online, board } = await fetchCloudWishlistBoard(sync, fallbackMembers);
    currentBoardData = board;
    updateSyncBadgeElement(dom.participantSyncBadge, online ? 'online' : 'offline');
    renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers);
    if (notifyToast) {
      showToast(online ? '✓ Listas de deseos actualizadas' : 'Mostrando copia local sin conexión');
    }
  }

  function renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers) {
    // 1. Renderizar deseos de la persona que me ha tocado regalar
    const recipientWishes = currentBoardData.lists[recipientName] || [];
    dom.recipientWishesContent.innerHTML = '';

    if (recipientWishes.length === 0) {
      const p = document.createElement('p');
      p.className = 'recipient-wishes-empty';
      p.textContent = `${recipientName} todavía no ha apuntado ideas en su lista. Puedes volver a entrar en tu enlace más adelante: se actualiza automáticamente.`;
      dom.recipientWishesContent.appendChild(p);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'wish-items-list';
      recipientWishes.forEach((wish) => {
        ul.appendChild(createWishItemElement(wish, null));
      });
      dom.recipientWishesContent.appendChild(ul);
    }

    // 2. Renderizar MI propia lista de deseos (con botón para quitar cuando quiera)
    const myWishes = currentBoardData.lists[selfName] || [];
    dom.myWishesList.innerHTML = '';

    if (myWishes.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'wish-empty-hint';
      emptyLi.textContent = 'Tu lista está vacía. Añade alguna idea arriba para darle pistas a tu Amigo Invisible.';
      dom.myWishesList.appendChild(emptyLi);
    } else {
      myWishes.forEach((wish) => {
        const li = createWishItemElement(wish, async (wishId) => {
          updateSyncBadgeElement(dom.participantSyncBadge, 'saving');
          try {
            const { online, board } = await updatePersonWishlist(
              sync,
              selfName,
              (items) => items.filter((it) => it.id !== wishId),
              fallbackMembers
            );
            currentBoardData = board;
            updateSyncBadgeElement(dom.participantSyncBadge, online ? 'online' : 'offline');
            renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers);
            showToast('Idea eliminada de tu lista');
          } catch (_) {
            updateSyncBadgeElement(dom.participantSyncBadge, 'offline');
            renderParticipantWishViews(selfName, recipientName, sync, fallbackMembers);
          }
        });
        dom.myWishesList.appendChild(li);
      });
    }

    // 3. Renderizar tablón general de toda la familia (solo lectura para no borrar lo ajeno)
    renderFamilyBoard(dom.participantFamilyBoard, {
      board: currentBoardData,
      highlightSelfName: selfName,
      allowOrganizerEdit: false,
    });
  }

  /* --------------------------------------------------------------------------
   * Motor ligero de Confeti en HTML5 Canvas (0 dependencias externas)
   * -------------------------------------------------------------------------- */
  let confettiAnimId = null;
  let confettiParticles = [];

  function launchConfetti() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    const canvas = dom.confettiCanvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = ['#8C1D2E', '#1B4332', '#DFB760', '#C89B3C', '#E85D75', '#2D6A4F'];
    const originX = window.innerWidth / 2;
    const originY = Math.min(window.innerHeight * 0.42, 380);

    for (let i = 0; i < 85; i++) {
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.15;
      const speed = 5 + Math.random() * 10;
      confettiParticles.push({
        x: originX + (Math.random() - 0.5) * 60,
        y: originY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 2,
        width: 7 + Math.random() * 6,
        height: 5 + Math.random() * 5,
        color: colors[Math.floor(Math.random() * colors.length)],
        tilt: Math.random() * Math.PI * 2,
        tiltSpeed: 0.08 + Math.random() * 0.14,
        alpha: 1,
        gravity: 0.24 + Math.random() * 0.08,
        drag: 0.985,
      });
    }

    if (confettiAnimId) return;

    function renderFrame() {
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

      confettiParticles = confettiParticles.filter((p) => {
        p.vx *= p.drag;
        p.vy = p.vy * p.drag + p.gravity;
        p.x += p.vx;
        p.y += p.vy;
        p.tilt += p.tiltSpeed;

        if (p.y > window.innerHeight * 0.78) {
          p.alpha -= 0.03;
        }

        if (p.alpha <= 0 || p.y > window.innerHeight + 30) {
          return false;
        }

        ctx.save();
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.translate(p.x, p.y);
        ctx.rotate(Math.sin(p.tilt) * 0.8);
        ctx.scale(1, Math.cos(p.tilt));
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.width / 2, -p.height / 2, p.width, p.height);
        ctx.restore();

        return true;
      });

      if (confettiParticles.length > 0) {
        confettiAnimId = requestAnimationFrame(renderFrame);
      } else {
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        confettiAnimId = null;
      }
    }

    confettiAnimId = requestAnimationFrame(renderFrame);
  }

  /* --------------------------------------------------------------------------
   * Eventos del Modo Organizador e Inicialización
   * -------------------------------------------------------------------------- */

  function bindOrganizerEvents() {
    const syncEventFields = () => {
      state.event.title = dom.inputTitle.value;
      state.event.budget = dom.inputBudget.value;
      state.event.date = dom.inputDate.value;
      state.event.notes = dom.inputNotes.value;
      highlightMatchingPresetDate();
      saveDraftToStorage();
    };

    [dom.inputTitle, dom.inputBudget, dom.inputDate, dom.inputNotes].forEach((el) => {
      el.addEventListener('input', syncEventFields);
      el.addEventListener('change', syncEventFields);
    });

    dom.presetDateBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const iso = computePresetDate(btn.dataset.presetDate);
        dom.inputDate.value = iso;
        syncEventFields();
      });
    });

    dom.addParticipantBtn.addEventListener('click', addParticipant);
    dom.participantInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addParticipant();
      } else if (!dom.participantFeedback.hidden) {
        showParticipantFeedback('');
      }
    });

    dom.mutualToggle.addEventListener('change', () => {
      state.mutualExclusions = dom.mutualToggle.checked;
      saveDraftToStorage();
    });

    dom.setupForm.addEventListener('submit', handleRunDraw);

    // Pestañas del panel de organizador
    dom.orgTabLinks.addEventListener('click', () => setOrganizerTab('links'));
    dom.orgTabWishes.addEventListener('click', () => setOrganizerTab('wishes'));
    dom.orgRefreshWishesBtn.addEventListener('click', async () => {
      await refreshOrganizerWishlists();
      showToast('✓ Listas de deseos actualizadas');
    });

    dom.editDrawBtn.addEventListener('click', () => {
      openConfirmModal({
        title: '¿Repetir o modificar el sorteo?',
        description: 'Los enlaces actuales dejarán de ser los definitivos si generas un sorteo nuevo, pero conservaremos la lista de familiares y sus exclusiones para que no tengas que escribirlos otra vez.',
        confirmLabel: 'Sí, modificar y repetir',
        onConfirm: () => {
          state.activeDraw = null;
          saveActiveDrawToStorage();
          dom.headerSubtitle.textContent = 'Con listas de deseos en vivo · 100% secreto hasta para quien organiza';
          syncFormFromState();
          renderParticipantsList();
          showOnlyView(dom.viewSetup);
        },
      });
    });

    dom.resetDrawBtn.addEventListener('click', () => {
      openConfirmModal({
        title: '¿Empezar un nuevo sorteo desde cero?',
        description: 'Se borrarán los enlaces guardados y la lista actual de participantes en este navegador. Asegúrate de haber enviado todos los enlaces si el sorteo anterior sigue en marcha.',
        confirmLabel: 'Sí, borrar y empezar nuevo',
        onConfirm: () => {
          state.activeDraw = null;
          state.participants = [];
          state.expandedParticipantId = null;
          state.mutualExclusions = true;
          state.event = {
            title: defaultEventTitle(),
            budget: '25 €',
            date: '',
            notes: '',
          };
          saveActiveDrawToStorage();
          saveDraftToStorage();
          dom.headerSubtitle.textContent = 'Con listas de deseos en vivo · 100% secreto hasta para quien organiza';
          syncFormFromState();
          renderParticipantsList();
          showOnlyView(dom.viewSetup);
          showToast('Listo para preparar un nuevo sorteo');
        },
      });
    });

    dom.modalCancelBtn.addEventListener('click', closeConfirmModal);
    dom.modalConfirmBtn.addEventListener('click', () => {
      const cb = modalConfirmCallback;
      closeConfirmModal();
      if (typeof cb === 'function') cb();
    });
    dom.confirmModal.addEventListener('click', (ev) => {
      if (ev.target === dom.confirmModal) closeConfirmModal();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !dom.confirmModal.hidden) {
        closeConfirmModal();
      }
    });
  }

  function initOrganizerMode() {
    loadDraftFromStorage();
    bindOrganizerEvents();

    const savedDraw = loadActiveDrawFromStorage();
    if (savedDraw) {
      state.activeDraw = savedDraw;
      renderDistributionView();
      showOnlyView(dom.viewDistribution);
      return;
    }

    if (!state.event.date) {
      state.event.date = computePresetDate('12-25');
    }

    syncFormFromState();
    renderParticipantsList();
    showOnlyView(dom.viewSetup);
  }

  function bootstrap() {
    const token = extractUrlToken();
    if (token !== null) {
      initParticipantMode(token);
    } else {
      initOrganizerMode();
    }
  }

  bootstrap();
})();
