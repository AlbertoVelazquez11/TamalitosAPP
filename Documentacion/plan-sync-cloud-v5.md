# Plan de implementación — Sincronización en la nube (v5.0.0)

> Versión de este documento: 1.1 · Estado: decisiones del dueño incorporadas — lista para implementación.
> Rama objetivo: rama de prueba (feature branch). `main` queda intacto hasta validar.

---

## 1. Alcance y objetivos

Requerimientos del dueño (verbatim):

> Usar Cloudflare (free tier) como backend + base de datos en la nube.
> Los datos se actualizan automáticamente en cada petición, pero la app debe
> seguir funcionando 100% offline como hoy. Dos o más dispositivos mantienen
> sus datos sincronizados. Versión a 5.0.0, y el trabajo se queda en una rama
> de prueba hasta validar antes de producción.

Traducido a metas técnicas:

- **Backend en Cloudflare** (plan Free) para persistir los datos compartidos.
- **Sync automático** en cada operación (request), sin botón manual obligatorio.
- **Offline-first**: las lecturas siempre salen de IndexedDB local; la nube
  es réplica, no dependencia.
- **Multi-dispositivo**: dos o más iPhones/iPads convergen al mismo estado.
- **Versión 5.0.0** en rama de prueba; producción intacta hasta aprobación.

No-objetivos: no se migra el hosting de la PWA (sigue en Vercel), no se cambia
el modelo de datos visible para el usuario, no se reemplaza el respaldo JSON ni
la exportación a Sheets/Telegram existentes.

---

## 2. Estado actual (lectura del código)

### 2.1 Capa de datos — IndexedDB

- **Base**: `TamalitosAPP`, versión de esquema `9`. Definida en
  `Codigo/js/db/schema.js` (función `openDB()`).
- **13 object stores** (todos con `keyPath: 'id'`):
  `productos`, `insumos`, `costos`, `ventas`, `detalleVenta`, `producciones`,
  `recetas`, `perfiles`, `finanzas`, `movimientosFinanzas`, `clientes`,
  `pedidos`, `comprasInsumos`.
- **IDs**: strings, no UUIDs. Se generan como `prefijo_<Date.now>_<random>`:
  - `venta_…` (`transacciones.js` → `guardarVentaCompleta`)
  - `det_<ventaId>_<idx>` (detalles, `transacciones.js`)
  - `produccion_…` (`transacciones.js`)
  - `mov_…` (`finanzas.js` → `aplicarMovimiento` / `ajustarCaja`)
  - `put()` genérico en `core.js` genera `{store.slice(0,4)}_<ts>_<rand>` si no hay id.
  - IDs fijos: `perfil_general` (perfil por defecto), `actual` (saldo de finanzas).
- **Timestamps**: la mayoría de los registros tienen `creadoEn` (ISO) y varios
  `actualizadoEn` (ISO); además `fecha` (YYYY-MM-DD) y `hora` en ventas/costos.
  Ver `core.js` (`getVentasPorFecha`, `getCostosPorFecha`) y `transacciones.js`.
- **Soft-delete**: NO hay tombstones generales. Ventas se cancelan con
  `estado: 'cancelada'` (+ `motivoCancelacion`); productos se desactivan con
  `activo: false`. El borrado físico (`remove()` en `core.js`) se usa en
  catálogos (swipe-to-delete). Esto importa: la sync debe replicar `estado`
  y `activo`, y para borrados físicos se necesita un registro de "tombstone".

### 2.2 Cómo leen/escriben las vistas

- **API pública**: `Codigo/js/db.js` reexporta `db/core.js` (`getAll`,
  `getById`, `put`, `remove`, `count`, consultas por fecha),
  `db/finanzas.js`, `db/transacciones.js`, `db/backup.js`.
- **Estado reactivo**: `Codigo/js/store.js` (patrón Observer). Las vistas
  (`Codigo/js/views/*.js`) se suscriben al store y vuelven a renderizar.
- **Escrituras**: las vistas llaman funciones de `db.js` (p. ej. `pos.js` →
  `guardarVentaCompleta` + `aplicarMovimiento`). **Punto de intercepción
  ideal para la sync**: envolver la API de `db.js` con un "hook" que encole
  cambios en el outbox (ver §4), sin tocar cada vista.

### 2.3 Offline (Service Worker)

- `Codigo/sw.js`: **Cache-First** para el app shell + **Stale-While-Revalidate**.
  Precachea toda la SPA (`ASSETS_TO_CACHE`). Solo intercepta `GET` y peticiones
  del mismo origen; las llamadas a un Worker de Cloudflare (otro origen) pasan
  directo a la red, que es lo que queremos para sync.
- La app ya funciona 100% offline: IndexedDB es la fuente de verdad local y el
  SW sirve todo el shell desde caché.

### 2.4 Sync previa (importante)

Ya existe un **andamiaje de sync por snapshot**, no por delta:
- `Codigo/js/store.js`: config guarda `syncWorkerUrl` y `syncApiKey`.
- `Codigo/js/export.js`: `sincronizarNube()` (PUT `/sync`, sube el respaldo
  completo a R2 vía Worker) y `restaurarDeNube()` (GET `/sync`).
- `telegram-worker/` (Worker proxy para respaldo a Telegram) y
  `Codigo/js/sheets.js` (sync a Google Sheets vía Apps Script).

**Conclusión**: el patrón actual es "volcar todo el JSON a un bucket". v5 lo
evoluciona a **sync incremental por registro sobre D1**, manteniendo la misma
capa de config (`syncWorkerUrl`/`syncApiKey`) para no romper la UI de Config.

---

## 3. Arquitectura objetivo (Cloudflare)

### 3.1 Componentes elegidos

| Servicio | ¿Se usa? | Por qué |
|---|---|---|
| **Workers** | Sí (núcleo) | API de sync (push/pull/bootstrap). Ya hay 2 Workers de precedente (Telegram, sheets). |
| **D1** (SQLite) | Sí (núcleo) | Base relacional serverless, consistente con el modelo tabular de IndexedDB. |
| **KV** | No (inicial) | No hace falta: el outbox vive en IndexedDB del cliente, no en KV. |
| **R2** | Opcional | Solo si se quiere un respaldo automático en la nube además del JSON manual. D1 ya trae Time Travel. |
| **Queues** | No | Un solo workspace con pocos dispositivos; el outbox client-side alcanza. |
| **Access** | Opcional | Proteger el Worker si se expone fuera del dueño. En Free alcanza para ≤50 usuarios. |
| **Pages** | No (hosting actual es Vercel) | La PWA sigue en Vercel; Workers/D1 son solo backend. |

**Recomendación**: `Workers + D1` como núcleo. R2/KV/Queues se dejan fuera de
la v1 de sync; se agregan solo si surge necesidad (p. ej. respaldo automático
o colas cuando haya muchos dispositivos).

### 3.2 Diagrama

```
 iPhone/iPad A ── IndexedDB (fuente local, lectura siempre aquí)
 iPhone/iPad B ── IndexedDB (fuente local)
        │
        │  outbox (cola de cambios) + pull de deltas
        ▼
 Worker de sync  (Cloudflare Workers, plan Free)
   ├── POST /sync/push      ── aplica outbox → D1 (upsert + tombstones)
   ├── GET  /sync/pull      ── devuelve deltas desde `updatedAt > cursor`
   └── POST /sync/bootstrap ── carga inicial completa (migración)
        │
        ▼
      D1 (SQLite) — tabla por store + metadatos de sync
```

---

## 4. Diseño de la sincronización

### 4.1 Offline-first

- **Lecturas**: siguen saliendo de IndexedDB. La nube nunca bloquea un render.
- **Escrituras**: se persisten primero en IndexedDB (como hoy) y, además, se
  encolan en el **outbox** local (store nuevo `syncOutbox` en IndexedDB).
- **Push**: un proceso de fondo intenta vaciar el outbox cuando hay red;
  si falla, los cambios quedan encolados y se reintentan luego. La app sigue
  funcionando igual sin conexión.
- **Pull**: al reconectar (y en cada arranque), se pide el delta desde el
  último cursor sincronizado y se aplica a IndexedDB.

### 4.2 Outbox / cola de cambios

- Cada `put`/`remove` en `db.js` genera una entrada de outbox:
  `{ id, store, recordId, operacion: 'put'|'delete', payload, updatedAt, deviceId }`.
- El `updatedAt` es el reloj local del dispositivo (ISO con ms). Para LWW se
  usa el timestamp del evento, no el de envío.
- Se introduce **tombstones**: un borrado físico se encola como `delete` con
  `updatedAt`; así otro dispositivo sabe que debe borrar, no solo omitir.

### 4.3 Trigger automático "en cada petición"

- Punto de disparo: en el **hook de `db.js`** y en los eventos de red
  (`online`) y visibilidad de la app. No se hace un botón manual obligatorio;
  el botón "Sincronizar ahora" que ya insinúa Config se mantiene como disparador
  opcional y como estado visible.
- Flujo: escritura local → encolar → `flushOutbox()` → si hay red, `POST /sync/push`;
  respuesta → `GET /sync/pull` con el cursor → aplicar deltas → avanzar cursor.

### 4.4 Resolución de conflictos

- **Decidido: Last-Write-Wins (LWW) por `updatedAt`**. Justificación: es un
  negocio de un solo dueño con pocos dispositivos y operaciones cortas
  (venta, costo, producción); los conflictos reales son raros y un merge
  semántico por campo sería sobre-ingeniería para esta escala.
- Regla: gana el registro con `updatedAt` más nuevo. En empate exacto,
  desempata `deviceId` (orden lexicográfico) para ser determinista.
- **Alternativa (nota)**: CRDTs por campo (p. ej. para `productos.stock`, que
  es un contador) o "server-authoritative" por store. Se documenta como
  mejora futura; el stock en particular conviene repensarlo (§9), porque es
  un contador y LWW puede pisar una producción/venta concurrente.

---

## 5. Identidad multi-dispositivo

- Ya existe `getDeviceId()` en `store.js` (UUID por dispositivo en
  `localStorage.tamalitos_device_id`). Eso identifica el dispositivo, no el negocio.
- **Propuesta más simple (free tier)**: un **código de workspace** (p. ej. un
  código de 6–8 caracteres que el dueño copia en cada dispositivo, tipo
  "código de equipo"). El Worker usa ese código como clave de partición en D1
  (columna `workspace_id` en cada tabla). No requiere Cloudflare Access ni
  OAuth.
- **Decidido por el dueño: código de equipo compartido** (sin cuentas ni
  contraseñas). El Worker usa ese código como clave de partición en D1
  (columna `workspace_id`).

---

## 6. Migración de datos existentes (sin pérdida)

1. **Mantener IDs**: no se re-generan los `id` existentes; son únicos de facto
   y ya existen en respaldos/Sheets. Se agrega un campo `uuid` solo si un
   futuro merge lo exige; la v1 usa el `id` actual como clave.
2. **Backfill de `updatedAt`**: en una migración de esquema (bump `DB_VERSION`
   a 10), recorrer cada store y, si un registro no tiene `actualizadoEn`,
   copiar `creadoEn` (o el ISO actual) a un campo canónico `updatedAt`.
   Mismo criterio que las migraciones existentes en `schema.js` (`_migrarV8`,
   `_migrarV9`).
3. **Carga inicial (bootstrap)**: el primer dispositivo con datos hace
   `POST /sync/bootstrap` con todas las tablas; D1 hace upsert. Los demás
   dispositivos, al unirse al workspace, hacen `GET /sync/pull` desde cursor 0
   y reciben todo. Antes del bootstrap se ofrece un **respaldo JSON automático**
   (ya implementado en `export.js`) como red de seguridad.
4. **No destructivo**: el bootstrap usa upsert por `(workspace_id, id)`, nunca
   borra la nube; la importación en el cliente aplica deltas sin vaciar el
   IndexedDB local salvo que el usuario elija "reemplazar desde la nube".

---

## 7. Versionado y flujo git

- **Versión**: `Codigo/js/version.js` (`APP_VERSION = '4.0.1'`) → `5.0.0`.
  El `CACHE_NAME` del SW se deriva de `BUILD`/commit (`scripts/sync-sw.js`),
  así que un bump de versión invalida caché correctamente.
- **Rama**: crear `feature/sync-cloud-v5` desde `main`. **`main` no se toca**
  hasta validar en la rama de prueba.
- **Flujo**: trabajo en la rama de prueba → prueba con 2 dispositivos →
  validación del dueño → solo entonces merge a `main` y deploy a producción.
- Los Workers/D1 viven en un proyecto `wrangler` aparte (`cloudflare/`), con su
  propio `wrangler.toml`, y se despliegan con `wrangler deploy` en entorno
  `dev`/`staging` antes de producción.

---

## 8. Checklist "lo que necesitas" (plan Free)

- [ ] Cuenta Cloudflare (gratis) + zona/dominio opcional.
- [ ] Proyecto Workers + un Worker de sync (`wrangler`).
- [ ] Base **D1** creada y bindeada al Worker (con `wrangler d1 create`).
- [ ] Token/API key de la app (`syncApiKey`) para que el Worker valide peticiones.
- [ ] `wrangler` (CLI) instalado en la máquina de desarrollo.
- [ ] Repositorio git en la rama `feature/sync-cloud-v5`.
- [ ] Un segundo dispositivo (o un perfil de navegador) para probar la sync.
- [ ] (Opcional) Cloudflare **Access** si se quiere proteger el endpoint con login.
- [ ] (Opcional) Bucket **R2** si se desea respaldo automático en nube.

---

## 9. Riesgos y decisiones abiertas

**Riesgos (top):**

1. **Migración de datos** — el mayor riesgo operativo. Un bootstrap mal hecho
   puede duplicar o pisar ventas. Mitigación: respaldo JSON automático previo,
   upsert idempotente, y prueba en un workspace de prueba antes de tocar datos reales.
2. **Autenticación/autorización** — el "código de equipo" es simple pero débil:
   quien conoce el código lee/escribe el workspace. Mitigación: `syncApiKey`
   + (opcional) Cloudflare Access. Decidido: código de equipo + `syncApiKey`.
3. **Stock como contador** — `productos.cantidad` se incrementa/decrementa en
   `transacciones.js`. Con LWW, dos dispositivos offline pueden pisarse el stock.
   Decidido: recalcular el stock desde eventos de producción/venta.

**Decisiones tomadas por el dueño:**

1. Identidad: **código de equipo compartido** (sin cuentas ni contraseñas).
2. Conflictos: **LWW por `updatedAt`** (gana el más reciente).
3. Stock: **recalcular desde eventos** de producción/ventas (no como número absoluto).

**Límites del plan Free (a la fecha de este documento, para dimensionar):**

- **Workers Free**: 100 000 requests/día (todas las Workers, UTC+0), 10 ms de
  CPU por request, 128 MB de memoria, 50 subrequests/request.
- **D1 Free**: 5 000 000 filas leídas/día, 100 000 filas escritas/día, 5 GB de
  almacenamiento total (500 MB por base), Time Travel 7 días. Desde sep-2026
  Cloudflare **impone** estos límites diarios (se recibe error hasta reset a
  medianoche UTC; los datos no se borran).
- **KV Free**: 100 000 lecturas/día, 1 000 escrituras/borrados/lists por día, 1 GB.
- **R2 Free**: 10 GB-mes de almacenamiento, 1 M de operaciones Clase A/mes,
  10 M Clase B/mes, sin tarifa de egress.
- **Access**: disponible en plan Free (hasta ~50 usuarios), útil si se quiere login.

Con el volumen de un negocio de tamales (miles de ventas/mes, no millones),
D1 Free alcanza con holgura. El límite relevante a vigilar es
**100 000 requests/día de Workers** si el pull se dispara en cada cambio;
por eso el diseño usa delta por cursor y flush en lote, no un request por registro.
