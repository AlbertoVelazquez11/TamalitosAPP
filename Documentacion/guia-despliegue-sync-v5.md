# Guía de despliegue — Sincronización en la nube (v5)

> Dueño de TamalitosAPP: esta guía te lleva paso a paso para publicar el
> backend de sincronización en Cloudflare y conectar la app desde una
> preview de Vercel. Todos los nombres y comandos están copiados tal cual
> de los archivos del proyecto, para que puedas copiar y pegar sin errores.

---

## 1. Prerrequisitos

Antes de empezar necesitás:

- Una **cuenta de Cloudflare** (el plan gratuito alcanza).
- **Node.js** y **npm** instalados en tu computadora.
- La herramienta de línea de comandos de Cloudflare instalada globalmente:

```sh
npm install -g wrangler
```

- Iniciar sesión en Cloudflare desde la terminal (abre el navegador para
  autorizar):

```sh
wrangler login
```

Verificá que quedó instalado:

```sh
wrangler --version
```

---

## 2. Backend en Cloudflare (el Worker + la base D1)

El backend vive en la carpeta `cloudflare/` del repositorio. Abrí una
terminal y entrá a esa carpeta:

```sh
cd cloudflare/
```

### 2.1 Crear la base de datos D1

Creá la base con el nombre que ya está configurado en el proyecto
(`tamalitos-sync`):

```sh
wrangler d1 create tamalitos-sync
```

Wrangler imprime un bloque parecido a este. **Copiá el valor de
`database_id`** (el `database_name` ya es `tamalitos-sync`):

```json
{
  "database_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "database_name": "tamalitos-sync"
}
```

Abrí `cloudflare/wrangler.toml` y pegá ese `database_id` en lugar del
marcador `REPLACE_WITH_D1_DATABASE_ID`, dentro del bloque de la base:

```toml
[[d1_databases]]
binding = "DB"
database_name = "tamalitos-sync"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

> El nombre del binding es **`DB`**. Es el que el Worker usa internamente
> (`env.DB`) y no se cambia.

### 2.2 Aplicar el esquema de la base

Ejecutá el archivo `schema.sql` contra la base remota (crea todas las
tablas de sincronización):

```sh
wrangler d1 execute tamalitos-sync --remote --file schema.sql
```

### 2.3 Configurar la API key (secreto)

El Worker exige una clave compartida entre la app y el backend. Se guarda
como secreto y nunca viaja en el código:

```sh
wrangler secret put SYNC_API_KEY
```

Cuando lo pida, pegá una clave larga y difícil de adivinar (por ejemplo un
texto generado al azar). **Guardala aparte**: la vas a necesitar en el
paso 3 para configurar cada dispositivo.

> Opcional: podés restringir qué códigos de equipo acepta el Worker con un
> segundo secreto (lista separada por comas):
>
> ```sh
> wrangler secret put ALLOWED_WORKSPACES
> ```
>
> Si no lo configurás, el Worker acepta cualquier código de equipo válido
> mientras la API key sea correcta.

### 2.4 Desplegar el Worker

```sh
wrangler deploy
```

Al terminar, Wrangler imprime la URL pública del Worker, parecida a:

```
https://tamalitos-sync.<tu-subcuenta>.workers.dev
```

**Anotá esa URL completa**: es la que vas a pegar en la app.

### 2.5 Verificar que responde

Abrí en el navegador (o con `curl`) la ruta de salud:

```
https://tamalitos-sync.<tu-subcuenta>.workers.dev/health
```

Debe responder:

```json
{"ok":true}
```

Las rutas que expone el Worker son:

| Método | Ruta              | Uso                                   |
|--------|-------------------|---------------------------------------|
| POST   | `/sync/push`      | Enviar cambios (outbox) al servidor   |
| GET    | `/sync/pull`      | Traer cambios nuevos desde el servidor |
| POST   | `/sync/bootstrap` | Carga inicial completa (migración)    |
| GET    | `/health`         | Chequeo de vida                       |

---

## 3. Frontend en Vercel (la app)

La app es una PWA que se publica con Vercel desde GitHub
(`AlbertoVelazquez11/TamalitosAPP`).

### 3.1 Subir la rama a GitHub

Subí la rama del feature:

```sh
git push origin feature/sync-cloud-v5
```

Vercel detecta el push y genera automáticamente una **URL de preview**
(algo como `https://tamalitos-app-xxxx.vercel.app`).

### 3.2 Abrir la preview

Abrí esa URL de preview en el navegador (o en el celular).

### 3.3 Configurar la sincronización en la app

Dentro de la app, entrá a **Configuración → Sincronizar en la nube** y
tocá **☁️ Configurar sincronización**. Completá los tres campos:

| Campo en la app      | Qué pegar                                                       |
|----------------------|-----------------------------------------------------------------|
| **URL del Worker**   | La URL que imprimió `wrangler deploy` (`https://tamalitos-sync.<tu-subcuenta>.workers.dev`) |
| **Código de equipo** | Un código corto que elijas y uses en todos los dispositivos (p. ej. `TAMALES1`). Solo letras, números, `-` y `_`, de 3 a 64 caracteres. |
| **API key**          | La misma clave que pusiste en `wrangler secret put SYNC_API_KEY` |

Tocá **Guardar**. Después usá **☁️ Sincronizar ahora** para hacer la
primera sincronización.

> Internamente la app guarda estos tres valores en su configuración local
> (`syncWorkerUrl`, `syncApiKey` y `syncWorkspaceCode`) y la API key viaja
> en el encabezado `X-API-Key` de cada pedido al Worker.

---

## 4. Validación con 2 dispositivos

1. **Mismo código de equipo**: en los dos dispositivos (por ejemplo dos
   celulares, o un celular y la compu) entrá a Configuración →
   Sincronizar en la nube y asegurate de que ambos usen **exactamente el
   mismo código de equipo** y la **misma API key**.

2. **Cambio en un dispositivo**: en el dispositivo A, creá o modificá un
   dato (por ejemplo un producto). Tocá **☁️ Sincronizar ahora**.

3. **Ver en el otro**: en el dispositivo B, tocá **☁️ Sincronizar ahora**.
   El cambio hecho en A debe aparecer en B.

4. **Prueba sin conexión (offline)**:
   - En el dispositivo A, poné el modo avión.
   - Hacé un cambio y tocá **Sincronizar ahora** (la app guarda el cambio
     localmente aunque no haya conexión).
   - Volvé a conectar y tocá **Sincronizar ahora** de nuevo: el cambio
     pendiente se envía al servidor.
   - En el dispositivo B, tocá **Sincronizar ahora** y confirmá que el
     cambio aparece.

> Si querés arrancar un dispositivo nuevo con los datos que ya están en la
> nube, usá **📥 Restaurar desde nube** en Configuración → Sincronizar en
> la nube.

---

## 5. Seguridad: respaldo antes de probar con datos reales

Antes de probar la sincronización con datos reales, hacé un respaldo de la
app:

1. Entrá a **Configuración → Datos**.
2. Tocá **Exportar Respaldo Completo**.
3. Elegí **📤 Compartir/Descargar** y guardá el archivo JSON en un lugar
   seguro (Google Drive, correo, etc.).

Ese archivo te permite restaurar todo si algo sale mal: en Configuración →
Datos tocás **Importar Respaldo** y seleccionás el JSON guardado.

---

## Resumen rápido de nombres y valores

| Concepto                | Valor exacto en el proyecto            |
|-------------------------|----------------------------------------|
| Nombre del Worker       | `tamalitos-sync`                       |
| Binding D1              | `DB`                                   |
| Nombre de la base D1    | `tamalitos-sync`                       |
| Marcador de `database_id` | `REPLACE_WITH_D1_DATABASE_ID`        |
| Secreto de API key      | `SYNC_API_KEY`                         |
| Secreto opcional        | `ALLOWED_WORKSPACES`                   |
| Encabezado de la API key | `X-API-Key`                           |
| Rutas                   | `/sync/push`, `/sync/pull`, `/sync/bootstrap`, `/health` |
| Campo de config (URL)   | `syncWorkerUrl`                        |
| Campo de config (key)   | `syncApiKey`                           |
| Campo de config (código) | `syncWorkspaceCode`                   |
| Repositorio GitHub      | `AlbertoVelazquez11/TamalitosAPP`      |
