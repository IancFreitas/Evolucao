// Armazenamento: gravação recusada pelo IndexedDB não se perde e restaurar guarda os dados atuais.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

/* IndexedDB e localStorage mínimos, em memória. `mode` simula falhas do navegador. */
const disk = new Map();
let mode = 'ok'; // 'ok' | 'fail' (toda operação falha) | 'closed' (a conexão aberta foi encerrada pelo sistema)
const request = (result) => ({ result });
globalThis.indexedDB = {
  open() {
    const req = {};
    let dead = false;
    const db = {
      close() { dead = true; },
      transaction() {
        if (mode === 'closed') { mode = 'ok'; dead = true; }
        if (dead) throw new Error('InvalidStateError');
        const t = { error: null };
        const failed = mode === 'fail';
        t.objectStore = () => ({
          get: (k) => request(structuredClone(disk.get(k))),
          put: (v, k) => { if (!failed) disk.set(k, structuredClone(v)); return request(k); },
          delete: (k) => { if (!failed) disk.delete(k); return request(undefined); },
          getAllKeys: () => request([...disk.keys()]),
        });
        setTimeout(() => (failed ? t.onerror() : t.oncomplete()), 0);
        return t;
      },
    };
    setTimeout(() => { req.result = db; req.onsuccess(); }, 0);
    return req;
  },
};
const local = {};
Object.defineProperty(globalThis, 'localStorage', {
  value: new Proxy(local, {
    get: (t, k) => ({
      getItem: (n) => t[n] ?? null, setItem: (n, v) => { t[n] = String(v); }, removeItem: (n) => { delete t[n]; },
    }[k] ?? t[k]),
  }),
});

const DB = await import('../src/storage/db.js');
const save = (state) => { DB.saveState(state); return DB.flush(); };

beforeEach(() => { disk.clear(); for (const k of Object.keys(local)) delete local[k]; mode = 'ok'; });

test('gravação que o IndexedDB recusa sobrevive e é lida ao reabrir', async () => {
  await save({ xp: 1 });
  mode = 'fail';
  await save({ xp: 2 });
  mode = 'ok';
  assert.deepEqual(await DB.loadState(), { xp: 2 });
  await save({ xp: 3 });
  assert.deepEqual(await DB.loadState(), { xp: 3 });
  assert.equal(Object.keys(local).length, 0);
});

test('conexão encerrada pelo sistema é reaberta na operação seguinte', async () => {
  await save({ xp: 1 });
  mode = 'closed';
  await save({ xp: 2 });
  assert.deepEqual(disk.get('state'), { xp: 2 });
});

test('cópia antiga do localStorage não passa na frente do banco', async () => {
  await save({ xp: 5 });
  local['system-ascension:state'] = JSON.stringify({ xp: 1 });
  assert.deepEqual(await DB.loadState(), { xp: 5 });
});

test('restaurar mantém uma cópia dos dados que estavam no aparelho', async () => {
  const atual = { nome: 'atual' };
  await save(atual);
  await DB.snapshotBeforeRestore(atual);
  await save({ nome: 'restaurado' });
  const snaps = await DB.listSnapshots();
  const before = snaps.filter((s) => s.before);
  assert.equal(before.length, 1);
  assert.match(before[0].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(before[0].before, /^\d{2}:\d{2}:\d{2}$/);
  assert.deepEqual(await DB.get(before[0].key), atual);
  assert.deepEqual(await DB.get(snaps.find((s) => !s.before).key), { nome: 'restaurado' });
});

test('limpeza guarda 7 cópias diárias e 3 de antes de restaurar', async () => {
  for (let d = 1; d <= 9; d++) disk.set(`snap:2020-01-0${d}`, {});
  for (let d = 1; d <= 5; d++) disk.set(`snap:2020-01-0${d} antes 10:00:00`, {});
  await save({ xp: 1 });
  const snaps = await DB.listSnapshots();
  assert.equal(snaps.filter((s) => !s.before).length, 7);
  assert.deepEqual(snaps.filter((s) => s.before).map((s) => s.date), ['2020-01-05', '2020-01-04', '2020-01-03']);
});

test('apagar tudo remove também o que ficou fora do banco', async () => {
  mode = 'fail';
  await save({ xp: 1 });
  mode = 'ok';
  await DB.wipeAll();
  assert.equal(await DB.loadState(), undefined);
  assert.equal(disk.size + Object.keys(local).length, 0);
});
