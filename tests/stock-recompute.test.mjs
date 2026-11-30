import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

// Globals ANTES de importar db.js.
const fabrica = new IDBFactory();
globalThis.indexedDB = fabrica;
globalThis.IDBKeyRange = IDBKeyRange;

const db = await import('../Codigo/js/db.js');

const HOY = '2026-01-01';

async function crearProducto(id, cantidad = 0) {
  await db.put('productos', { id, nombre: 'Verde', precio: 20, cantidad, activo: true, orden: 1 });
}

function ventaBase() {
  return {
    fecha: HOY,
    hora: '10:00:00',
    subtotal: 12,
    descuento: 0,
    total: 12,
    tipo: 'venta',
    estadoPago: 'pagada',
    estado: 'cobrada',
    perfilId: null,
    perfilNombre: '',
  };
}

test('el stock se recalcula desde producción y ventas', async () => {
  await db.openDB();
  await crearProducto('prod_stock');

  await db.guardarProduccion({ productoId: 'prod_stock', nombreProducto: 'Verde', cantidadProducida: 30 });
  const trasProduccion = await db.getById('productos', 'prod_stock');
  assert.equal(trasProduccion.cantidad, 30, '30 producidos');

  await db.guardarVentaCompleta(ventaBase(), [
    { productoId: 'prod_stock', nombreProducto: 'Verde', precioUnitario: 2, cantidad: 3, subtotalLinea: 6 },
    { productoId: 'prod_stock', nombreProducto: 'Verde', precioUnitario: 2, cantidad: 3, subtotalLinea: 6 },
  ]);
  const trasVenta = await db.getById('productos', 'prod_stock');
  assert.equal(trasVenta.cantidad, 24, '30 - 6 vendidos');
});

test('cancelar una venta restaura el stock recalculado', async () => {
  await db.openDB();
  await crearProducto('prod_cancel');
  await db.guardarProduccion({ productoId: 'prod_cancel', nombreProducto: 'Verde', cantidadProducida: 30 });

  const ventaId = await db.guardarVentaCompleta(ventaBase(), [
    { productoId: 'prod_cancel', nombreProducto: 'Verde', precioUnitario: 2, cantidad: 4, subtotalLinea: 8 },
  ]);
  assert.equal((await db.getById('productos', 'prod_cancel')).cantidad, 26);

  await db.cancelarVenta(ventaId, 'prueba');
  assert.equal((await db.getById('productos', 'prod_cancel')).cantidad, 30, 'la cancelación devuelve el stock');
});

test('las ventas canceladas no descuentan stock al recalcular', async () => {
  await db.openDB();
  await crearProducto('prod_no_resta');
  await db.guardarProduccion({ productoId: 'prod_no_resta', nombreProducto: 'Verde', cantidadProducida: 10 });

  const ventaId = await db.guardarVentaCompleta(ventaBase(), [
    { productoId: 'prod_no_resta', nombreProducto: 'Verde', precioUnitario: 2, cantidad: 5, subtotalLinea: 10 },
  ]);
  await db.cancelarVenta(ventaId, 'prueba');

  const stock = await db.getById('productos', 'prod_no_resta');
  assert.equal(stock.cantidad, 10, 'la venta cancelada no resta');
});
