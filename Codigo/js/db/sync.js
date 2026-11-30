/**
 * sync.js — Motor de sincronización incremental (v5).
 *
 * Flujo:
 *   flushOutbox() → POST /sync/push (vacía el outbox) → GET /sync/pull
 *                  (deltas desde el cursor) → aplica deltas con LWW → avanza cursor.
 *
 * Offline-first: las lecturas siempre salen de IndexedDB; si no hay red o no hay
 * config, el outbox queda encolado y se reintenta en el próximo disparo.
 */
import { getAllOutbox, removeOutboxMany } from './outbox.js';
import { getById, putRaw, removeRaw } from './core.js';
import { exportarTodo } from './backup.js';
import { recalcularStockDeTodos } from './stock.js';
import { store, getDeviceId } from '../store.js';

const STORES_SYNC = [
  'productos', 'insumos', 'costos', 'ventas', 'detalleVenta', 'producciones',
  'recetas', 'perfiles', 'finanzas', 'movimientosFinanzas', 'clientes',
  'pedidos', 'comprasInsumos',
];

const CURSOR_PREFIX = 'tamalitos_sync_cursor_';

// ══════════════════════════════════════════════════════════
// CONFIG
// ══════════════════════════════════════════════════════════

function _config() {
  return store.getState().config || {};
}

function _workerUrl() {
  return String(_config().syncWorkerUrl || '').trim().replace(/\/+$/, '');
}

function _workspace() {
  return String(_config().syncWorkspaceCode || '').trim();
}

function _headers() {
  const headers = { 'Content-Type': 'application/json' };
  const apiKey = _config().syncApiKey;
  if (apiKey) headers['X-API-Key'] = apiKey;
  return headers;
}

/** ¿Está todo lo necesario para sincronizar? (workspace + URL + API key) */
export function syncConfigurado() {
  return Boolean(_workerUrl() && _workspace() && _config().syncApiKey);
}

function _cursorKey() {
  return CURSOR_PREFIX + _workspace();
}

function _getCursor() {
  try { return localStorage.getItem(_cursorKey()) || ''; } catch (e) { return ''; }
}

function _setCursor(cursor) {
  if (!cursor) return;
  try { localStorage.setItem(_cursorKey(), cursor); } catch (e) { /* sin storage */ }
}

// ══════════════════════════════════════════════════════════
// LWW (lado cliente)
// ══════════════════════════════════════════════════════════

/**
 * Decide si un delta remoto debe reemplazar el registro local.
 * Regla: gana el `updatedAt` más nuevo; en empate, el `deviceId` lexicográficamente
 * mayor (determinista). Coincide con el lwwWins del Worker.
 */
export function lwwGana(incoming, local) {
  if (!local) return true;
  const iu = String(incoming.updatedAt || '');
  const lu = String(local.updatedAt || local.actualizadoEn || local.creadoEn || '');
  if (iu > lu) return true;
  if (iu < lu) return false;
  return String(incoming.deviceId || '') >= String(local.deviceId || '');
}

// ══════════════════════════════════════════════════════════
// NÚCLEO: PUSH + PULL
// ══════════════════════════════════════════════════════════

/**
 * Vacía el outbox contra el Worker y, si hay deltas, los aplica.
 * @returns {Promise<{ok:boolean, pushed?:number, pulled?:number, error?:string}>}
 */
export async function flushOutbox() {
  if (!syncConfigurado()) {
    return { ok: false, error: 'sin_config', description: 'Falta configurar workspace, URL o API key.' };
  }

  const outbox = await getAllOutbox();

  let pushed = 0;
  if (outbox.length > 0) {
    const records = outbox.map((e) => ({
      store: e.store,
      id: e.recordId,
      operacion: e.operacion,
      payload: e.payload,
      updatedAt: e.updatedAt,
      deviceId: e.deviceId,
    }));

    const push = await _post('/sync/push', { workspace: _workspace(), records });
    if (!push.ok) return { ok: false, error: push.error, description: push.description };

    await removeOutboxMany(outbox.map((e) => e.id));
    pushed = records.length;
  }

  const pull = await _pullDeltas();
  if (!pull.ok) {
    return { ok: true, pushed, pulled: 0 };
  }

  await _aplicarDeltas(pull.deltas);
  _setCursor(pull.cursor);

  return { ok: true, pushed, pulled: _contarDeltas(pull.deltas) };
}

/**
 * Punto de entrada para el botón y los triggers: bootstrap inicial (si hace falta)
 * y después el ciclo normal push + pull.
 */
export async function syncNube() {
  if (!syncConfigurado()) {
    return { ok: false, error: 'sin_config', description: 'Falta configurar workspace, URL o API key.' };
  }

  if (!_getCursor()) {
    await _bootstrapPrimeraVez();
  }

  return flushOutbox();
}

/**
 * Carga inicial completa (migración): sube todas las tablas locales al workspace.
 * Útil para el primer dispositivo con datos históricos.
 */
export async function bootstrapNube() {
  if (!syncConfigurado()) {
    return { ok: false, error: 'sin_config', description: 'Falta configurar workspace, URL o API key.' };
  }

  const tables = await exportarTodo();
  const resp = await _post('/sync/bootstrap', { workspace: _workspace(), tables, deviceId: getDeviceId() });
  if (resp.ok) {
    // Fijar el cursor con el estado actual de la nube para no re-aplicar todo.
    const pull = await _pullDeltas();
    if (pull.ok) _setCursor(pull.cursor);
  }
  return resp;
}

async function _bootstrapPrimeraVez() {
  const tables = await exportarTodo();
  if (_contarRegistros(tables) === 0) return { ok: true, bootstrapped: false };

  // Si la nube ya tiene datos (otro dispositivo), no bootstrap: el pull alcanza.
  const check = await _pullDeltas();
  if (check.ok && _contarDeltas(check.deltas) > 0) {
    return { ok: true, bootstrapped: false };
  }

  const resp = await _post('/sync/bootstrap', { workspace: _workspace(), tables, deviceId: getDeviceId() });
  return { ok: resp.ok, bootstrapped: resp.ok };
}

// ══════════════════════════════════════════════════════════
// RED
// ══════════════════════════════════════════════════════════

async function _post(ruta, body) {
  try {
    const resp = await fetch(`${_workerUrl()}${ruta}`, {
      method: 'POST',
      headers: _headers(),
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      return { ok: false, error: data.error || 'envio_fallido', description: data.description || '' };
    }
    return { ok: true, ...data };
  } catch (e) {
    return { ok: false, error: 'sin_conexion', description: e.message };
  }
}

async function _pullDeltas() {
  const cursor = _getCursor();
  const query = new URLSearchParams({
    workspace: _workspace(),
    cursor,
    device: getDeviceId(),
  }).toString();

  try {
    const resp = await fetch(`${_workerUrl()}/sync/pull?${query}`, {
      method: 'GET',
      headers: _headers(),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      return { ok: false, error: data.error || 'envio_fallido', description: data.description || '' };
    }
    return { ok: true, cursor: data.cursor || cursor, deltas: data.deltas || {} };
  } catch (e) {
    return { ok: false, error: 'sin_conexion', description: e.message };
  }
}

// ══════════════════════════════════════════════════════════
// APLICAR DELTAS
// ══════════════════════════════════════════════════════════

async function _aplicarDeltas(deltas) {
  for (const storeName of STORES_SYNC) {
    const filas = deltas[storeName] || [];
    for (const d of filas) {
      if (!d || !d.id) continue;
      const local = await getById(storeName, d.id);

      if (d.deleted) {
        if (lwwGana(d, local)) await removeRaw(storeName, d.id);
      } else if (lwwGana(d, local)) {
        await putRaw(storeName, {
          ...(d.data || {}),
          updatedAt: d.updatedAt,
          deviceId: d.deviceId || d.data?.deviceId || '',
        });
      }
    }
  }

  // El stock es una vista derivada: recalcúlalo tras aplicar eventos.
  await recalcularStockDeTodos();
}

// ══════════════════════════════════════════════════════════
// TRIGGERS
// ══════════════════════════════════════════════════════════

let _debounceTimer = null;

function _programarFlushDebounced() {
  if (typeof window === 'undefined') return;
  if (_debounceTimer) clearTimeout(_debounceTimer);
  _debounceTimer = setTimeout(() => {
    syncNube().catch(() => {});
  }, 800);
}

/**
 * Registra los disparos automáticos: evento 'online', visibilidad de la app,
 * y después de cada escritura (debounced). También hace un pull inicial.
 */
export function initSync() {
  if (typeof window === 'undefined') return;

  window.addEventListener('online', () => syncNube().catch(() => {}));
  window.addEventListener('tamalitos:escritura', _programarFlushDebounced);

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) syncNube().catch(() => {});
    });
  }

  // Pull al arrancar (si ya está configurado).
  syncNube().catch(() => {});
}

// ══════════════════════════════════════════════════════════
// HELPERS
// ══════════════════════════════════════════════════════════

function _contarDeltas(deltas) {
  return STORES_SYNC.reduce((sum, nombre) => sum + ((deltas[nombre] || []).length), 0);
}

function _contarRegistros(tables) {
  return STORES_SYNC.reduce((sum, nombre) => sum + ((tables[nombre] || []).length), 0);
}
