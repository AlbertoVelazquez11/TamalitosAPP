/**
 * stock.js — Stock derivado de eventos de producción/venta (v5).
 *
 * El stock de un producto ya no se almacena como número absoluto que se
 * incrementa/decrementa: se recalcula a partir de los eventos:
 *
 *   stock = Σ producciones.cantidadProducida − Σ detalleVenta.cantidad (ventas no canceladas)
 *
 * Así dos dispositivos offline no se pisan el contador con LWW; cada evento se
 * sincroniza por separado y el stock converge al aplicar los deltas.
 */
import { openDB } from './schema.js';
import { getAll, getById } from './core.js';

/**
 * Recalcula y persiste el stock de un producto.
 * Escribe `cantidad` como campo derivado, sin tocar `updatedAt` ni encolar
 * outbox (el stock no es un evento, es una vista sobre los eventos).
 *
 * @param {string} productoId
 * @returns {Promise<number>} el stock recalculado
 */
export async function recalcularStock(productoId) {
  const [producciones, detalles] = await Promise.all([
    getAll('producciones'),
    getAll('detalleVenta', 'productoId', IDBKeyRange.only(productoId)),
  ]);

  const producido = producciones
    .filter((p) => p.productoId === productoId)
    .reduce((sum, p) => sum + (Number(p.cantidadProducida) || 0), 0);

  let vendido = 0;
  for (const d of detalles) {
    const venta = await getById('ventas', d.ventaId);
    if (venta && venta.estado === 'cancelada') continue;
    vendido += Number(d.cantidad) || 0;
  }

  const stock = producido - vendido;

  await _persistirCantidad(productoId, stock);
  return stock;
}

/** Recalcula el stock de todos los productos (útil tras aplicar un pull). */
export async function recalcularStockDeTodos() {
  const productos = await getAll('productos');
  for (const p of productos) {
    await recalcularStock(p.id);
  }
}

function _persistirCantidad(productoId, stock) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('productos', 'readwrite');
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transacción de stock abortada'));

    const req = tx.objectStore('productos').get(productoId);
    req.onsuccess = () => {
      const prod = req.result;
      if (prod) {
        prod.cantidad = stock;
        tx.objectStore('productos').put(prod);
      }
    };
    tx.oncomplete = () => resolve(stock);
  }));
}
