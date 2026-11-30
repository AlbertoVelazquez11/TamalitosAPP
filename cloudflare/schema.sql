-- TamalitosAPP — esquema D1 de sincronización en la nube
--
-- Una tabla por cada object store de IndexedDB. Cada fila:
--   - workspace_id + id  → clave de partición (código de equipo + id local)
--   - updatedAt          → reloj del evento (ISO con ms), base del LWW
--   - deleted            → tombstone (1 = borrado físico)
--   - deviceId           → desempate determinista cuando updatedAt coincide
--   - data               → registro completo serializado como JSON
--
-- El Worker valida el store contra una lista cerrada, así que los nombres de
-- tabla nunca se interpolan con entrada del cliente sin chequear.

CREATE TABLE IF NOT EXISTS productos (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS insumos (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS costos (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS ventas (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS detalleVenta (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS producciones (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS recetas (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS perfiles (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS finanzas (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS movimientosFinanzas (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS clientes (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS pedidos (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS comprasInsumos (
  workspace_id TEXT NOT NULL,
  id           TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deviceId     TEXT,
  data         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

-- Cursor de sincronización por dispositivo (para trazar y retomar pull).
CREATE TABLE IF NOT EXISTS sync_meta (
  workspace_id TEXT NOT NULL,
  device_id    TEXT NOT NULL,
  cursor       TEXT NOT NULL,
  updatedAt    TEXT NOT NULL,
  PRIMARY KEY (workspace_id, device_id)
);
