/**
 * transacciones.js — Ventas completas, producción y cancelaciones.
 *
 * Parte del módulo db (ver db.js, que reexporta la API pública).
 *
 * v5: el stock ya no se ajusta a mano dentro de cada transacción; se recalcula
 * desde los eventos de producción/venta (ver stock.js). Cada escritura también
 * se encola en el outbox para la sincronización en la nube.
 */
import { openDB } from './schema.js';
import { enqueueOutbox } from './outbox.js';
import { recalcularStock } from './stock.js';
import { aplicarMovimiento } from './finanzas.js';
import { hoy } from '../utils.js';

/**
 * Guarda una venta completa (cabecera + detalles) en una
 * transacción atómica para garantizar consistencia.
 *
 * @param {Object} venta       — Objeto de cabecera sin 'id'
 * @param {Array}  detalles    — Array de líneas sin 'id' ni 'ventaId'
 */
export async function guardarVentaCompleta(venta, detalles) {
  const db = await openDB();

  const ahora   = new Date();
  const iso     = ahora.toISOString();
  const ventaId = `venta_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;

  const ventaRecord = {
    ...venta,
    id:        ventaId,
    creadoEn:  iso,
    updatedAt: iso,
  };

  const detRecords = detalles.map((det, idx) => ({
    ...det,
    id:        `det_${ventaId}_${idx}`,
    ventaId:   ventaId,
    creadoEn:  iso,
    updatedAt: iso,
  }));

  await new Promise((resolve, reject) => {
    const tx = db.transaction(['ventas', 'detalleVenta'], 'readwrite');
    tx.onerror = () => reject(tx.error);

    tx.objectStore('ventas').put(ventaRecord);
    for (const detRecord of detRecords) {
      tx.objectStore('detalleVenta').put(detRecord);
    }

    tx.oncomplete = () => resolve();
  });

  // Encadenar los eventos para sync y recalcular stock (tras el commit).
  await enqueueOutbox({ store: 'ventas', recordId: ventaId, operacion: 'put', payload: ventaRecord, updatedAt: iso });
  for (const detRecord of detRecords) {
    await enqueueOutbox({ store: 'detalleVenta', recordId: detRecord.id, operacion: 'put', payload: detRecord, updatedAt: iso });
  }

  const afectados = [...new Set(detalles.map((d) => d.productoId))];
  for (const productoId of afectados) {
    await recalcularStock(productoId);
  }

  return ventaId;
}

/**
 * Guarda una producción en una transacción atómica:
 *   - Guarda el histórico en 'producciones'.
 *   - El stock del producto se recalcula desde los eventos (no se suma a mano).
 *
 * @param {Object} produccion
 * @param {string} produccion.productoId
 * @param {string} produccion.nombreProducto
 * @param {number} produccion.cantidadProducida
 * @param {number} [produccion.costoTotal] — costo total manual de esta producción
 * @returns {Promise<string>} — id de la producción creada
 */
export async function guardarProduccion({ productoId, nombreProducto, cantidadProducida, costoTotal = 0 }) {
  const db = await openDB();

  const ahora = new Date();
  const iso   = ahora.toISOString();
  const id    = `produccion_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;

  const produccion = {
    id,
    productoId,
    nombreProducto,
    cantidadProducida,
    insumosUsados: [],
    costoTotal: Number(costoTotal) > 0 ? Number(costoTotal) : 0,
    fecha:     hoy(),
    creadoEn:  iso,
    updatedAt: iso,
  };

  await new Promise((resolve, reject) => {
    const tx = db.transaction(['producciones'], 'readwrite');
    tx.onerror = () => reject(tx.error);
    tx.objectStore('producciones').put(produccion);
    tx.oncomplete = () => resolve();
  });

  await enqueueOutbox({ store: 'producciones', recordId: id, operacion: 'put', payload: produccion, updatedAt: iso });
  await recalcularStock(productoId);

  return id;
}

/**
 * Cancela una venta (soft-delete) y restaura el stock de los productos vendidos.
 * @param {string} ventaId
 * @param {string} motivo
 * @returns {Promise<void>}
 */
export async function cancelarVenta(ventaId, motivo) {
  const db = await openDB();

  let restarCaja = 0;
  let ventaActualizada = null;
  let productoIds = [];

  await new Promise((resolve, reject) => {
    const tx = db.transaction(['ventas', 'detalleVenta'], 'readwrite');
    tx.onerror = () => reject(tx.error);

    // Marcar venta como cancelada
    const storeVentas = tx.objectStore('ventas');
    const reqVenta = storeVentas.get(ventaId);
    reqVenta.onsuccess = () => {
      const venta = reqVenta.result;
      if (!venta) return;

      // Si era una venta realmente cobrada (no fiada, no sin-ingreso),
      // el dinero ya se sumó a Caja y hay que restarlo.
      if (venta.tipo !== 'noIngreso' && venta.estadoPago === 'pagada') {
        restarCaja = venta.total || 0;
      }

      const ahora = new Date().toISOString();
      venta.estado            = 'cancelada';
      venta.motivoCancelacion = motivo;
      venta.actualizadoEn     = ahora;
      venta.updatedAt         = ahora;
      ventaActualizada = venta;
      storeVentas.put(venta);
    };

    // Capturar los productos afectados para recalcular stock después del commit.
    const storeDetalles = tx.objectStore('detalleVenta');
    const reqDetalles   = storeDetalles.index('ventaId').getAll(ventaId);
    reqDetalles.onsuccess = () => {
      productoIds = (reqDetalles.result || []).map((d) => d.productoId);
    };

    tx.oncomplete = () => resolve();
  });

  if (!ventaActualizada) return;

  await enqueueOutbox({ store: 'ventas', recordId: ventaId, operacion: 'put', payload: ventaActualizada, updatedAt: ventaActualizada.updatedAt });
  for (const productoId of new Set(productoIds)) {
    await recalcularStock(productoId);
  }

  // Descontar de Caja si la venta cancelada había sumado dinero
  if (restarCaja > 0) {
    await aplicarMovimiento({
      tipo:     'cancelacionVenta',
      monto:    restarCaja,
      origen:   'caja',
      concepto: 'Cancelación de venta',
      refId:    ventaId,
    });
  }
}
