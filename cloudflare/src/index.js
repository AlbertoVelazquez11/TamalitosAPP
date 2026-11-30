/**
 * Cloudflare Worker — Sincronización incremental sobre D1 (TamalitosAPP v5)
 * =========================================================================
 *
 * Endpoints:
 *   POST /sync/push       → aplica el outbox (upsert + tombstones) con LWW
 *   GET  /sync/pull       → devuelve deltas con updatedAt > cursor
 *   POST /sync/bootstrap  → carga inicial completa (migración)
 *   GET  /health          → {"ok":true}
 *
 * Identidad: código de equipo compartido (`workspace`) + API key.
 *   - La API key viaja en el header `X-API-Key` y se valida contra SYNC_API_KEY.
 *   - El `workspace` particiona las tablas D1 (columna `workspace_id`).
 *   - Opcionalmente ALLOWED_WORKSPACES (lista separada por comas) restringe
 *     qué códigos de equipo puede leer/escribir el Worker.
 *
 * Conflicto: Last-Write-Wins por `updatedAt`; en empate exacto gana el
 * `deviceId` lexicográficamente mayor (determinista). Ver lwwWins().
 *
 * Sin framework: sólo Web APIs de Workers + bindings D1 (env.DB).
 */

const JSON_HEADERS = { 'Content-Type': 'application/json' };

// Lista cerrada de stores: coincide 1:1 con los object stores de IndexedDB.
// Nunca se interpola en SQL un nombre que no esté en esta lista.
export const TABLES = [
  'productos', 'insumos', 'costos', 'ventas', 'detalleVenta', 'producciones',
  'recetas', 'perfiles', 'finanzas', 'movimientosFinanzas', 'clientes',
  'pedidos', 'comprasInsumos',
];

const WORKSPACE_RE = /^[A-Za-z0-9_-]{3,64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const cors = _corsHeaders(env, request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === '/health') {
      return json({ ok: true }, 200, cors);
    }

    if (url.pathname === '/sync/push' || url.pathname === '/sync/pull' || url.pathname === '/sync/bootstrap') {
      return handleSync(request, env, cors, url);
    }

    return json({ ok: false, error: 'not_found' }, 404, cors);
  },
};

function _corsHeaders(env, request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const allowOrigin = allowed.length === 0 ? origin : (allowed.includes(origin) ? origin : 'null');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    'Access-Control-Max-Age': '86400',
  };
}

async function handleSync(request, env, cors, url) {
  // ── Autenticación: API key obligatoria ──────────────────────
  if (!checkSyncAuth(request, env)) {
    return json({ ok: false, error: 'unauthorized' }, 401, cors);
  }

  // ── Workspace: del query (pull) o del body (push/bootstrap) ─
  let workspace;
  if (url.pathname === '/sync/pull') {
    workspace = url.searchParams.get('workspace') || '';
  } else {
    const body = await request.clone().json().catch(() => null);
    workspace = body && typeof body.workspace === 'string' ? body.workspace : '';
  }

  if (!validarWorkspace(workspace)) {
    return json({ ok: false, error: 'workspace_invalido' }, 400, cors);
  }
  if (!_workspacePermitido(workspace, env)) {
    return json({ ok: false, error: 'workspace_no_autorizado' }, 403, cors);
  }

  if (!env.DB) {
    return json({ ok: false, error: 'd1_no_configurado' }, 500, cors);
  }

  if (url.pathname === '/sync/push') return handlePush(request, env, cors, workspace);
  if (url.pathname === '/sync/pull') return handlePull(request, env, cors, workspace, url);
  if (url.pathname === '/sync/bootstrap') return handleBootstrap(request, env, cors, workspace);
  return json({ ok: false, error: 'method_not_allowed' }, 405, cors);
}

// ══════════════════════════════════════════════════════════
// AUTH
// ══════════════════════════════════════════════════════════

/** La API key es obligatoria: sin SYNC_API_KEY configurada el endpoint queda cerrado. */
export function checkSyncAuth(request, env) {
  const apiKey = env.SYNC_API_KEY;
  if (!apiKey) return false;
  const provided = request.headers.get('X-API-Key') || '';
  return provided === apiKey;
}

/** Código de equipo: cadena corta sin espacios ni caracteres raros. */
export function validarWorkspace(code) {
  return typeof code === 'string' && WORKSPACE_RE.test(code.trim());
}

function _workspacePermitido(workspace, env) {
  const lista = String(env.ALLOWED_WORKSPACES || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (lista.length === 0) return true;
  return lista.includes(workspace);
}

// ══════════════════════════════════════════════════════════
// LWW
// ══════════════════════════════════════════════════════════

/**
 * Decide si el registro entrante debe reemplazar al existente.
 * Regla: gana el `updatedAt` más nuevo; en empate exacto, el `deviceId`
 * lexicográficamente mayor (determinista).
 *
 * @param {{updatedAt?: string, deviceId?: string}} incoming
 * @param {{updatedAt?: string, deviceId?: string}|null|undefined} existing
 */
export function lwwWins(incoming, existing) {
  if (!existing) return true;
  const iu = String(incoming?.updatedAt || '');
  const eu = String(existing?.updatedAt || '');
  if (iu > eu) return true;
  if (iu < eu) return false;
  return String(incoming?.deviceId || '') >= String(existing?.deviceId || '');
}

// ══════════════════════════════════════════════════════════
// PUSH
// ══════════════════════════════════════════════════════════

async function handlePush(request, env, cors, workspace) {
  if (request.method !== 'POST') {
    return json({ ok: false, error: 'method_not_allowed' }, 405, cors);
  }

  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.records)) {
    return json({ ok: false, error: 'invalid_body' }, 400, cors);
  }

  let applied = 0;
  try {
    for (const rec of body.records) {
      if (!rec || !TABLES.includes(rec.store) || !rec.id) continue;
      const esBorrado = rec.operacion === 'delete';
      const updatedAt = String(rec.updatedAt || new Date().toISOString());
      const deviceId = String(rec.deviceId || '');
      const data = esBorrado ? null : JSON.stringify(rec.payload ?? {});
      const deleted = esBorrado ? 1 : 0;

      const existente = await _leerFila(env, rec.store, workspace, rec.id);
      if (existente && !lwwWins({ updatedAt, deviceId }, existente)) continue;

      await _upsertFila(env, rec.store, { workspace, id: rec.id, updatedAt, deleted, deviceId, data });
      applied += 1;
    }
  } catch (e) {
    return json({ ok: false, error: 'd1_error', description: e.message }, 502, cors);
  }

  return json({ ok: true, applied }, 200, cors);
}

// ══════════════════════════════════════════════════════════
// PULL
// ══════════════════════════════════════════════════════════

async function handlePull(request, env, cors, workspace, url) {
  if (request.method !== 'GET') {
    return json({ ok: false, error: 'method_not_allowed' }, 405, cors);
  }

  const cursor = url.searchParams.get('cursor') || '';
  const device = url.searchParams.get('device') || 'unknown';

  const deltas = {};
  let nuevoCursor = cursor;

  try {
    for (const tabla of TABLES) {
      const res = await env.DB
        .prepare(`SELECT id, updatedAt, deleted, deviceId, data FROM ${tabla} WHERE workspace_id = ? AND updatedAt > ? ORDER BY updatedAt ASC`)
        .bind(workspace, cursor)
        .all();
      const filas = (res.results || []).map((r) => ({
        id: r.id,
        updatedAt: r.updatedAt,
        deleted: Number(r.deleted) === 1,
        deviceId: r.deviceId || '',
        data: _parseData(r.data),
      }));
      deltas[tabla] = filas;
      for (const f of filas) {
        if (f.updatedAt > nuevoCursor) nuevoCursor = f.updatedAt;
      }
    }

    // Guardar el cursor del dispositivo (best-effort, para trazabilidad).
    if (nuevoCursor !== cursor) {
      await env.DB
        .prepare(
          `INSERT INTO sync_meta (workspace_id, device_id, cursor, updatedAt) VALUES (?, ?, ?, ?)
           ON CONFLICT(workspace_id, device_id) DO UPDATE SET cursor = excluded.cursor, updatedAt = excluded.updatedAt`
        )
        .bind(workspace, device, nuevoCursor, new Date().toISOString())
        .run()
        .catch(() => {});
    }
  } catch (e) {
    return json({ ok: false, error: 'd1_error', description: e.message }, 502, cors);
  }

  return json({ ok: true, cursor: nuevoCursor, deltas }, 200, cors);
}

// ══════════════════════════════════════════════════════════
// BOOTSTRAP
// ══════════════════════════════════════════════════════════

async function handleBootstrap(request, env, cors, workspace) {
  if (request.method !== 'POST') {
    return json({ ok: false, error: 'method_not_allowed' }, 405, cors);
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body.tables !== 'object' || body.tables === null || Array.isArray(body.tables)) {
    return json({ ok: false, error: 'invalid_body' }, 400, cors);
  }

  let upserts = 0;
  try {
    for (const tabla of TABLES) {
      const filas = body.tables[tabla];
      if (!Array.isArray(filas)) continue;
      for (const record of filas) {
        if (!record || !record.id) continue;
        const updatedAt = String(record.updatedAt || record.actualizadoEn || record.creadoEn || new Date().toISOString());
        const deviceId = String(record.deviceId || '');
        const data = JSON.stringify(record);
        const deleted = 0;

        const existente = await _leerFila(env, tabla, workspace, record.id);
        if (existente && !lwwWins({ updatedAt, deviceId }, existente)) continue;

        await _upsertFila(env, tabla, { workspace, id: record.id, updatedAt, deleted, deviceId, data });
        upserts += 1;
      }
    }
  } catch (e) {
    return json({ ok: false, error: 'd1_error', description: e.message }, 502, cors);
  }

  return json({ ok: true, upserts }, 200, cors);
}

// ══════════════════════════════════════════════════════════
// HELPERS D1
// ══════════════════════════════════════════════════════════

async function _leerFila(env, tabla, workspace, id) {
  const res = await env.DB
    .prepare(`SELECT updatedAt, deviceId FROM ${tabla} WHERE workspace_id = ? AND id = ?`)
    .bind(workspace, id)
    .first();
  return res || null;
}

async function _upsertFila(env, tabla, { workspace, id, updatedAt, deleted, deviceId, data }) {
  await env.DB
    .prepare(
      `INSERT INTO ${tabla} (workspace_id, id, updatedAt, deleted, deviceId, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, id) DO UPDATE SET
         updatedAt = excluded.updatedAt,
         deleted   = excluded.deleted,
         deviceId  = excluded.deviceId,
         data      = excluded.data`
    )
    .bind(workspace, id, updatedAt, deleted, deviceId, data)
    .run();
}

function _parseData(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return raw;
  }
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, ...JSON_HEADERS },
  });
}
