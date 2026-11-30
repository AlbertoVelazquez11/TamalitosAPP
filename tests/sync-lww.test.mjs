import test from 'node:test';
import assert from 'node:assert/strict';

import worker, { lwwWins, validarWorkspace, checkSyncAuth } from '../cloudflare/src/index.js';

const BASE = 'https://sync.test';

function request(ruta, { metodo = 'GET', clave, cuerpo } = {}) {
  const headers = new Headers();
  if (clave !== undefined) headers.set('X-API-Key', clave);
  return new Request(BASE + ruta, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
}

function envConD1(db) {
  return { SYNC_API_KEY: 'secreta', DB: db };
}

/**
 * Fake en memoria del binding D1. Sólo implementa las sentencias que usa el
 * Worker (push/pull/bootstrap + sync_meta), con la semántica de clave
 * (workspace_id, id) y columna `data` como JSON.
 */
class FakeD1 {
  constructor() {
    this.tables = new Map(); // nombre -> Map(`${workspace}\u0000${id}` -> fila)
    this.meta = new Map();   // `${workspace}\u0000${device}` -> { cursor, updatedAt }
  }

  _tabla(sql) {
    const m = sql.match(/(?:FROM|INTO)\s+([a-zA-Z_]+)/);
    return m ? m[1] : null;
  }

  prepare(sql) {
    const tabla = this._tabla(sql);

    return {
      bind: (...args) => ({
        all: async () => {
          if (/SELECT id, updatedAt, deleted, deviceId, data FROM/.test(sql)) {
            const [workspace, cursor] = args;
            const mapa = this.tables.get(tabla) || new Map();
            const resultados = [...mapa.values()]
              .filter((r) => r.workspace === workspace && String(r.updatedAt) > String(cursor))
              .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
              .map((r) => ({
                id: r.id,
                updatedAt: r.updatedAt,
                deleted: r.deleted,
                deviceId: r.deviceId,
                data: r.data,
              }));
            return { results: resultados };
          }
          return { results: [] };
        },
        first: async () => {
          if (/SELECT updatedAt, deviceId FROM/.test(sql)) {
            const [workspace, id] = args;
            const mapa = this.tables.get(tabla) || new Map();
            const fila = mapa.get(`${workspace}\u0000${id}`);
            return fila ? { updatedAt: fila.updatedAt, deviceId: fila.deviceId } : null;
          }
          return null;
        },
        run: async () => {
          if (/INSERT INTO sync_meta/.test(sql)) {
            const [workspace, device, cursor, updatedAt] = args;
            this.meta.set(`${workspace}\u0000${device}`, { cursor, updatedAt });
            return {};
          }
          const m = sql.match(/INSERT INTO ([a-zA-Z_]+) \(([^)]+)\) VALUES \(([^)]+)\)/);
          if (m) {
            const nombreTabla = m[1];
            const columnas = m[2].split(',').map((s) => s.trim());
            const fila = {};
            columnas.forEach((col, i) => { fila[col] = args[i]; });
            const mapa = this.tables.get(nombreTabla) || new Map();
            mapa.set(`${fila.workspace_id}\u0000${fila.id}`, {
              workspace: fila.workspace_id,
              id: fila.id,
              updatedAt: fila.updatedAt,
              deleted: fila.deleted,
              deviceId: fila.deviceId,
              data: fila.data,
            });
            this.tables.set(nombreTabla, mapa);
            return {};
          }
          return {};
        },
      }),
    };
  }
}

// ══════════════════════════════════════════════════════════
// UNIDADES PURAS
// ══════════════════════════════════════════════════════════

test('lwwWins: gana el updatedAt más nuevo', () => {
  assert.equal(lwwWins({ updatedAt: '2026-01-02T00:00:00.000Z', deviceId: 'a' }, { updatedAt: '2026-01-01T00:00:00.000Z', deviceId: 'b' }), true);
  assert.equal(lwwWins({ updatedAt: '2026-01-01T00:00:00.000Z', deviceId: 'a' }, { updatedAt: '2026-01-02T00:00:00.000Z', deviceId: 'b' }), false);
});

test('lwwWins: en empate gana el deviceId lexicográficamente mayor', () => {
  const t = '2026-01-01T00:00:00.000Z';
  assert.equal(lwwWins({ updatedAt: t, deviceId: 'dev_b' }, { updatedAt: t, deviceId: 'dev_a' }), true);
  assert.equal(lwwWins({ updatedAt: t, deviceId: 'dev_a' }, { updatedAt: t, deviceId: 'dev_b' }), false);
});

test('lwwWins: sin registro existente, siempre gana el entrante', () => {
  assert.equal(lwwWins({ updatedAt: '2026-01-01T00:00:00.000Z', deviceId: 'a' }, null), true);
});

test('validarWorkspace acepta códigos de equipo válidos', () => {
  assert.equal(validarWorkspace('TAMALES1'), true);
  assert.equal(validarWorkspace('abc-123_x'), true);
  assert.equal(validarWorkspace(''), false);
  assert.equal(validarWorkspace('a b'), false);
  assert.equal(validarWorkspace('ab'), false);
});

test('checkSyncAuth exige la clave correcta', () => {
  assert.equal(checkSyncAuth(request('/sync/push', { clave: 'secreta' }), { SYNC_API_KEY: 'secreta' }), true);
  assert.equal(checkSyncAuth(request('/sync/push', { clave: 'mala' }), { SYNC_API_KEY: 'secreta' }), false);
  assert.equal(checkSyncAuth(request('/sync/push'), { SYNC_API_KEY: 'secreta' }), false);
  assert.equal(checkSyncAuth(request('/sync/push', { clave: 'x' }), {}), false);
});

// ══════════════════════════════════════════════════════════
// FLUJOS SOBRE D1
// ══════════════════════════════════════════════════════════

test('push aplica upsert y pull devuelve el delta con el cursor nuevo', async () => {
  const env = envConD1(new FakeD1());

  const resp = await worker.fetch(request('/sync/push', {
    metodo: 'POST',
    clave: 'secreta',
    cuerpo: {
      workspace: 'TAMALES1',
      records: [
        { store: 'productos', id: 'prod_1', operacion: 'put', payload: { id: 'prod_1', nombre: 'Verde' }, updatedAt: '2026-01-01T10:00:00.000Z', deviceId: 'dev_a' },
      ],
    },
  }), env);
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).applied, 1);

  const pull = await worker.fetch(request('/sync/pull?workspace=TAMALES1&cursor=&device=dev_a', { clave: 'secreta' }), env);
  assert.equal(pull.status, 200);
  const body = await pull.json();
  assert.equal(body.deltas.productos.length, 1);
  assert.equal(body.deltas.productos[0].data.nombre, 'Verde');
  assert.equal(body.cursor, '2026-01-01T10:00:00.000Z');
});

test('push con LWW: un updatedAt más viejo no pisa al más nuevo', async () => {
  const env = envConD1(new FakeD1());

  await worker.fetch(request('/sync/push', {
    metodo: 'POST', clave: 'secreta',
    cuerpo: { workspace: 'WS1', records: [{ store: 'productos', id: 'p', operacion: 'put', payload: { id: 'p', nombre: 'NUEVO' }, updatedAt: '2026-02-01T00:00:00.000Z', deviceId: 'a' }] },
  }), env);

  const resp = await worker.fetch(request('/sync/push', {
    metodo: 'POST', clave: 'secreta',
    cuerpo: { workspace: 'WS1', records: [{ store: 'productos', id: 'p', operacion: 'put', payload: { id: 'p', nombre: 'VIEJO' }, updatedAt: '2026-01-01T00:00:00.000Z', deviceId: 'b' }] },
  }), env);
  assert.equal((await resp.json()).applied, 0, 'el registro viejo no debe aplicarse');

  const pull = await worker.fetch(request('/sync/pull?workspace=WS1&cursor=&device=a', { clave: 'secreta' }), env);
  const body = await pull.json();
  assert.equal(body.deltas.productos[0].data.nombre, 'NUEVO');
});

test('push con tombstone: el borrado gana por updatedAt y pull lo reporta', async () => {
  const env = envConD1(new FakeD1());

  await worker.fetch(request('/sync/push', {
    metodo: 'POST', clave: 'secreta',
    cuerpo: { workspace: 'WS1', records: [{ store: 'productos', id: 'p', operacion: 'put', payload: { id: 'p', nombre: 'Verde' }, updatedAt: '2026-01-01T00:00:00.000Z', deviceId: 'a' }] },
  }), env);

  await worker.fetch(request('/sync/push', {
    metodo: 'POST', clave: 'secreta',
    cuerpo: { workspace: 'WS1', records: [{ store: 'productos', id: 'p', operacion: 'delete', payload: null, updatedAt: '2026-01-02T00:00:00.000Z', deviceId: 'a' }] },
  }), env);

  const pull = await worker.fetch(request('/sync/pull?workspace=WS1&cursor=&device=a', { clave: 'secreta' }), env);
  const body = await pull.json();
  assert.equal(body.deltas.productos.length, 1);
  assert.equal(body.deltas.productos[0].deleted, true);
  assert.equal(body.deltas.productos[0].data, null);
});

test('bootstrap sube todas las tablas con upsert', async () => {
  const env = envConD1(new FakeD1());

  const resp = await worker.fetch(request('/sync/bootstrap', {
    metodo: 'POST', clave: 'secreta',
    cuerpo: {
      workspace: 'WS1',
      tables: {
        productos: [{ id: 'prod_1', nombre: 'Verde', updatedAt: '2026-01-01T00:00:00.000Z' }],
        insumos: [{ id: 'ins_1', nombre: 'Maseca', updatedAt: '2026-01-01T00:00:00.000Z' }],
      },
    },
  }), env);
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).upserts, 2);

  const pull = await worker.fetch(request('/sync/pull?workspace=WS1&cursor=&device=a', { clave: 'secreta' }), env);
  const body = await pull.json();
  assert.equal(body.deltas.productos.length, 1);
  assert.equal(body.deltas.insumos.length, 1);
});

test('sin API key los endpoints quedan cerrados (401)', async () => {
  const env = envConD1(new FakeD1());

  const push = await worker.fetch(request('/sync/push', { metodo: 'POST', cuerpo: { workspace: 'WS1', records: [] } }), env);
  assert.equal(push.status, 401);

  const pull = await worker.fetch(request('/sync/pull?workspace=WS1&cursor=', { clave: 'mala' }), env);
  assert.equal(pull.status, 401);

  const boot = await worker.fetch(request('/sync/bootstrap', { metodo: 'POST', cuerpo: { workspace: 'WS1', tables: {} } }), env);
  assert.equal(boot.status, 401);
});

test('un workspace inválido responde 400', async () => {
  const env = envConD1(new FakeD1());
  const resp = await worker.fetch(request('/sync/push', { metodo: 'POST', clave: 'secreta', cuerpo: { workspace: 'a b', records: [] } }), env);
  assert.equal(resp.status, 400);
});
