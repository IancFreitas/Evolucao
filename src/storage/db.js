// Armazenamento local persistente: IndexedDB (com fallback para localStorage).
// Os dados nunca saem do dispositivo, a menos que você exporte um backup.
const DB_NAME = 'system-ascension';
const STORE = 'kv';
const STATE_KEY = 'state';
const SNAPSHOT_PREFIX = 'snap:';
const MAX_SNAPSHOTS = 7;
const BEFORE = ' antes '; // marca as cópias feitas antes de uma restauração
const MAX_BEFORE = 3;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) return reject(new Error('IndexedDB indisponível'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      // o iOS pode encerrar a conexão com o app em segundo plano: a próxima operação reabre
      req.result.onclose = () => { dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(mode, fn) {
  try { return await runTx(mode, fn); } catch {
    const old = dbPromise;
    dbPromise = null;
    old?.then((db) => db.close(), () => {});
    return runTx(mode, fn);
  }
}

function runTx(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const result = fn(store);
    t.oncomplete = () => resolve(result?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

const ls = {
  get: (k) => {
    try { const v = localStorage.getItem(`${DB_NAME}:${k}`); return v ? JSON.parse(v) : undefined; } catch { return undefined; }
  },
  set: (k, v) => { try { localStorage.setItem(`${DB_NAME}:${k}`, JSON.stringify(v)); } catch { /* cota cheia */ } },
  del: (k) => { try { localStorage.removeItem(`${DB_NAME}:${k}`); } catch { /* ignore */ } },
  keys: () => {
    try { return Object.keys(localStorage).filter((k) => k.startsWith(`${DB_NAME}:`)).map((k) => k.slice(DB_NAME.length + 1)); } catch { return []; }
  },
};

// Gravações que o IndexedDB recusou ficam em `fb:` até a próxima gravação dar certo. Enquanto
// existirem são mais novas que o banco, por isso a leitura as prefere (senão se perderiam ao reabrir).
const FB = 'fb:';

export async function get(key) {
  const newer = ls.get(FB + key);
  if (newer !== undefined) return newer;
  try { return await tx('readonly', (s) => s.get(key)); } catch { return ls.get(key); }
}
export async function set(key, value) {
  try { await tx('readwrite', (s) => s.put(value, key)); ls.del(FB + key); } catch { ls.set(FB + key, value); }
}
export async function del(key) {
  ls.del(FB + key);
  try { await tx('readwrite', (s) => s.delete(key)); } catch { ls.del(key); }
}
export async function keys() {
  const local = ls.keys();
  const newer = local.filter((k) => k.startsWith(FB)).map((k) => k.slice(FB.length));
  let base;
  try { base = await tx('readonly', (s) => s.getAllKeys()); } catch { base = local.filter((k) => !k.startsWith(FB)); }
  return [...new Set([...base, ...newer])];
}

export const loadState = () => get(STATE_KEY);

let pending = null;
let timer = null;
/** Salvamento com pequeno atraso para agrupar alterações; `flush` força a gravação. */
export function saveState(state) {
  pending = state;
  clearTimeout(timer);
  timer = setTimeout(flush, 250);
}
export async function flush() {
  clearTimeout(timer);
  if (!pending) return;
  const s = pending;
  pending = null;
  await set(STATE_KEY, s);
  await snapshot(s);
}

/** Mantém uma cópia por dia dos últimos 7 dias para recuperação. */
async function snapshot(state) {
  await set(todaySnapshotKey(), state);
  await pruneSnapshots();
}

const two = (n) => String(n).padStart(2, '0');
const todaySnapshotKey = (d = new Date()) => `${SNAPSHOT_PREFIX}${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

async function pruneSnapshots() {
  const snaps = (await keys()).filter((k) => String(k).startsWith(SNAPSHOT_PREFIX)).sort();
  const before = snaps.filter((k) => k.includes(BEFORE));
  const daily = snaps.filter((k) => !k.includes(BEFORE));
  for (const old of [...daily.slice(0, -MAX_SNAPSHOTS), ...before.slice(0, -MAX_BEFORE)]) await del(old);
}

/** Guarda os dados atuais antes de uma restauração: a cópia do dia é regravada logo depois com os dados restaurados. */
export async function snapshotBeforeRestore(state) {
  if (!state) return;
  const d = new Date();
  await set(`${todaySnapshotKey(d)}${BEFORE}${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`, state);
  await pruneSnapshots();
}

/** Cópias disponíveis, da mais nova para a mais antiga. `before` = horário, se foi feita antes de uma restauração. */
export async function listSnapshots() {
  return (await keys()).filter((k) => String(k).startsWith(SNAPSHOT_PREFIX)).sort().reverse()
    .map((k) => {
      const [date, before = null] = String(k).slice(SNAPSHOT_PREFIX.length).split(BEFORE);
      return { key: k, date, before };
    });
}

export async function wipeAll() {
  for (const k of await keys()) await del(k);
}

export async function requestPersistence() {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch { /* ignore */ }
  return false;
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => { flush(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
}
