/**
 * outbox.js — Cola local de cambios para la sincronización en la nube.
 *
 * Cada escritura local (put/remove) encola una entrada en el store `syncOutbox`
 * de IndexedDB. El motor de sync (sync.js) las vacía en lote contra el Worker
 * y las descarta cuando el push fue confirmado. Si no hay red, quedan encoladas
 * y se reintentan en el próximo disparo.
 *
 * La implementación es autocontenida (no importa core.js) para evitar ciclos:
 * core.js importa enqueueOutbox, y el motor sync importa todo lo demás.
 */
import { openDB } from './schema.js';
import { getDeviceId } from '../store.js';

export const OUTBOX_STORE = 'syncOutbox';

function _promisify(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

async function _writeStore(storeName) {
  const db = await openDB();
  return db.transaction(storeName, 'readwrite').objectStore(storeName);
}

/**
 * Deriva la marca LWW de un registro usando el campo canónico y los heredados.
 */
export function updatedAtDe(record, fallbackIso = null) {
  if (!record) return fallbackIso || new Date().toISOString();
  return record.updatedAt
    || record.actualizadoEn
    || record.creadoEn
    || fallbackIso
    || new Date().toISOString();
}

/**
 * Encola una operación en el outbox.
 *
 * @param {Object} params
 * @param {string} params.store      — nombre del object store
 * @param {string} params.recordId   — id del registro afectado
 * @param {'put'|'delete'} params.operacion
 * @param {Object|null} params.payload — registro completo (null en delete)
 * @param {string} [params.updatedAt]  — reloj del evento (ISO con ms)
 * @returns {Promise<Object>} la entrada encolada
 */
export async function enqueueOutbox({ store, recordId, operacion, payload, updatedAt }) {
  const esBorrado = operacion === 'delete';
  const entrada = {
    id:        `outbox_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    store,
    recordId,
    operacion: esBorrado ? 'delete' : 'put',
    payload:   esBorrado ? null : payload,
    updatedAt: updatedAt || updatedAtDe(payload),
    deviceId:  getDeviceId(),
    creadoEn:  new Date().toISOString(),
  };

  const storeObj = await _writeStore(OUTBOX_STORE);
  await _promisify(storeObj.put(entrada));
  _avisarEscritura();
  return entrada;
}

/**
 * Avisa a los oyentes (el motor de sync) que hay cambios por vaciar.
 * No importa sync.js para evitar ciclos: usa un evento del DOM.
 */
function _avisarEscritura() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent('tamalitos:escritura'));
  } catch (e) {
    // En algunos entornos el evento no existe; la sync se reintenta en el próximo disparo.
  }
}

/** Devuelve todas las entradas del outbox (orden de inserción no garantizado). */
export async function getAllOutbox() {
  const db = await openDB();
  const store = db.transaction(OUTBOX_STORE, 'readonly').objectStore(OUTBOX_STORE);
  return _promisify(store.getAll());
}

/** Elimina una entrada del outbox por su id. */
export async function removeOutbox(id) {
  const store = await _writeStore(OUTBOX_STORE);
  return _promisify(store.delete(id));
}

/** Elimina varias entradas del outbox en una sola transacción. */
export async function removeOutboxMany(ids) {
  if (!ids || ids.length === 0) return;
  const store = await _writeStore(OUTBOX_STORE);
  await Promise.all(ids.map((id) => _promisify(store.delete(id))));
}
