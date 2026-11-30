import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

// Globals ANTES de importar db.js (usa indexedDB al abrir).
const fabrica = new IDBFactory();
globalThis.indexedDB = fabrica;
globalThis.IDBKeyRange = IDBKeyRange;

const db = await import('../Codigo/js/db.js');

test('put encola un evento put en el outbox', async () => {
  await db.openDB();
  await db.clearStore('syncOutbox');

  await db.put('productos', { id: 'prod_outbox', nombre: 'Verde', precio: 20, activo: true });

  const outbox = await db.getAll('syncOutbox');
  const entrada = outbox.find((e) => e.recordId === 'prod_outbox');
  assert.ok(entrada, 'debe existir una entrada de outbox para el producto');
  assert.equal(entrada.store, 'productos');
  assert.equal(entrada.operacion, 'put');
  assert.equal(entrada.payload.nombre, 'Verde');
  assert.ok(entrada.updatedAt, 'el evento debe llevar updatedAt');
  assert.ok(entrada.deviceId, 'el evento debe llevar deviceId');
});

test('remove encola un tombstone delete con payload null', async () => {
  await db.openDB();
  await db.put('productos', { id: 'prod_borrar', nombre: 'X', activo: true });
  await db.clearStore('syncOutbox');

  await db.remove('productos', 'prod_borrar');

  const outbox = await db.getAll('syncOutbox');
  const entrada = outbox.find((e) => e.recordId === 'prod_borrar');
  assert.ok(entrada);
  assert.equal(entrada.store, 'productos');
  assert.equal(entrada.operacion, 'delete');
  assert.equal(entrada.payload, null);
  assert.ok(entrada.updatedAt);
});

test('las transacciones atómicas también encolan sus eventos', async () => {
  await db.openDB();
  await db.clearStore('syncOutbox');
  await db.put('productos', { id: 'prod_tx', nombre: 'Verde', precio: 20, activo: true });
  await db.clearStore('syncOutbox');

  await db.guardarProduccion({ productoId: 'prod_tx', nombreProducto: 'Verde', cantidadProducida: 5 });

  const outbox = await db.getAll('syncOutbox');
  const produccion = outbox.find((e) => e.store === 'producciones');
  assert.ok(produccion, 'guardarProduccion debe encolar la producción');
  assert.equal(produccion.operacion, 'put');
  assert.equal(produccion.payload.productoId, 'prod_tx');
});
