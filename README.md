 # XnovaEvolution

Juego de estrategia espacial en el navegador: minas, edificios, investigación, naves, defensas, mercado, expediciones y pase VIP. Las ofertas y rivales simulados se retiraron para dar paso a jugadores reales.

## Cómo está hecho

| Parte | Dónde | Qué es |
|---|---|---|
| Juego | `public/forja-astral.html` | Un solo HTML con JavaScript simple. Toda la lógica del juego. |
| App contenedora | `src/routes/` | React + TanStack Start. `/` muestra el juego a pantalla completa. |
| Servidor | `src/api/handle.ts`, llamado desde `src/server.ts` para `/api/*` | Cuentas, sesiones, saldos, VIP, colas, flotas, cálculo de combates, resultados de expediciones y panel. |
| Base de datos | D1 `xnova-evolution`, binding `DB` | Esquema en `db/schema.sql`. |
| Panel | `public/admin.html` | 13 secciones. Requiere rol admin + contraseña del panel. |
| Imágenes | `public/assets/` | WebP, rutas locales `/assets/...`. |
| Economía | `docs/` | Niveles, VIP, token, swap, fases. |

## Ejecutar y desplegar

Local:

    npm install
    npm run dev

Producción (automático desde GitHub, rama `main`):

- Build: `npm run build` (Vite + Nitro + fix del nombre del Worker)
- Deploy: `npx wrangler deploy`
- Carpeta publicada: `.output/public` (Nitro copia ahí el contenido de `public/`)
- Worker: `spec-driven-html-refresh`
- URL: https://spec-driven-html-refresh.space-gamexnova.workers.dev

`wrangler.jsonc` existe en la raíz (D1 `DB`, cron, `name`). Nitro genera `.output/server/wrangler.json` en cada build, y `scripts/fix-worker-name.mjs` (paso final de `npm run build`) fuerza el nombre `spec-driven-html-refresh`. Así `wrangler deploy` nunca crea ni actualiza otro Worker, como `nuevospacexnova-spec-driven-html-refresh`.
Los bindings nuevos se declaran en `wrangler.jsonc`; Nitro los incorpora en el build.

---

## 🔒 Regla de Oro: Persistencia Total en el Servidor (Cero Local)

**Contrato de Arquitectura:** Ninguna mutación de estado del juego puede considerarse confirmada hasta que el servidor la haya validado y persistido en D1. El cliente (navegador) actúa exclusivamente como capa de presentación y emisor de solicitudes. `localStorage`, `sessionStorage`, IndexedDB, cookies no-HttpOnly y el `state` del cliente (React, TanStack, etc.) se consideran **caché volátil de solo lectura**, nunca fuente de verdad.

**Aplicabilidad:** Esta regla cubre la totalidad de mutaciones de estado, incluyendo sin limitarse a: recursos, niveles de edificios, investigaciones, colas de construcción, colas de investigación, colas de naves/defensas, flotas, misiones, ataques, reciclaje, transporte, despliegue, espionaje, expediciones, mercado, VIP, materia oscura, TOKEN, premios, aceleraciones, cancelaciones, eventos (meteorito, contratos) y cualquier funcionalidad futura.

### Protocolo Obligatorio para Toda Mutación de Estado

Toda acción del jugador que altere el estado debe implementar el siguiente flujo de 7 pasos. Una implementación que no cumpla los 7 pasos se considera **incompleta** y no puede declararse terminada.

1. **Endpoint Autoritativo Dedicado:** La acción se expone mediante una ruta específica en `src/api/handle.ts` (ej. `POST /api/build/upgrade`, `POST /api/meteor/resolve`). Prohibido el uso de endpoints genéricos que acepten payloads de estado completos provenientes del cliente.
2. **Validación Server-Side Estricta:** El endpoint verifica identidad (sesión), permisos (rol), precondiciones (requisitos, costes, saldo, orden activa, tiempos, límites) y versión del save. El servidor nunca confía en que el cliente haya aplicado correctamente las reglas de negocio.
3. **Persistencia Atómica en D1:** El endpoint ejecuta las escrituras en D1 (tabla `saves` y tablas relacionadas) dentro de una transacción o batch atómico, utilizando el patrón de control de concurrencia optimista existente (`UPDATE ... WHERE version = ?`). Si la versión no coincide, retorna `409 Conflict`.
4. **Respuesta Autoritativa:** El endpoint retorna el estado actualizado leído desde D1 (recursos, niveles, TOKEN, resultados), nunca valores calculados o inferidos por el cliente.
5. **Renderizado Reactivo en Cliente:** El cliente actualiza la interfaz exclusivamente con el payload de respuesta del servidor. En caso de error (4xx/5xx), el cliente revierte cualquier cambio optimista y ejecuta un `GET /api/save` para reconstruir el estado autoritativo.
6. **Reconstrucción en Recarga (F5):** Al recargar la página, el estado completo se reconstruye desde D1 mediante `GET /api/save` y los endpoints de estado específicos (`GET /api/meteor/status`, etc.). El cliente no hidrata estado desde `localStorage` como fuente de verdad.
7. **Prueba de Extremo a Extremo (E2E):** Se debe verificar el flujo completo: `acción UI → request → validación server → persistencia D1 → response → render UI → recarga (F5) → verificación de estado persistido`. El estado post-recarga debe ser idéntico al estado pre-recarga.

### Prohibiciones Explícitas (Anti-Patrones)

- ❌ **Cálculo de reglas de negocio en cliente:** recompensas, penalizaciones, niveles, resultados de combate, tiradas de probabilidad o tiempos de finalización.
- ❌ **Uso de `Date.now()` del cliente** para determinar expiración de eventos o finalización de colas. La autoridad temporal es el servidor (Cron + D1).
- ❌ **Persistencia de identificadores de estado** (eventId, queueId, level) en `localStorage` como fuente de verdad.
- ❌ **Actualizaciones optimistas sin confirmación server-side** ni mecanismo de rollback.
- ❌ **Mutaciones permanentes en JavaScript, `state` del cliente o llamadas genéricas de guardado** que confíen en valores enviados por el cliente.
- ❌ **Hidratación de estado desde caché local** al recargar. La fuente de verdad en F5 es `GET /api/save` contra D1.

### Patrón de Referencia (Aplicable a Toda Nueva Acción)

- `POST /api/meteor/resolve` → valida decisión, persiste en D1, retorna estado autoritativo.
- `GET /api/meteor/status` → retorna evento activo y tiempo restante calculado por el servidor.
- `POST /api/build/upgrade` → valida coste, descuenta recursos, actualiza nivel en D1, retorna nuevo estado.
- `GET /api/save` → retorna la partida completa desde D1 (fuente de verdad en recarga).

---

## 🛡️ Blindaje contra Daños Colaterales (Reglas Quirúrgicas para IA)

Para garantizar que las nuevas integraciones no rompan lo que ya funciona, todo agente de IA debe respetar estas reglas antes de tocar código:

### Archivos protegidos (NO MODIFICAR sin autorización explícita):
1. **`src/shared/balance.ts`**: Fuente única de verdad de costes, tiempos y producción. Las nuevas constantes se añaden **al final** del archivo con un comentario `// ===== NOMBRE DEL SISTEMA =====`. Prohibido sobrescribir, reordenar o eliminar constantes existentes. La prueba `src/test/client-parity.test.ts` debe seguir pasando.
2. **`src/api/handle.ts` (funciones existentes)**: Las funciones `savePutCore`, `validateGrowth`, `validateDarkProgression`, `releaseDarkSpends` y `darkReceipt` son críticas. Prohibido refactorizar o cambiar sus firmas sin análisis de impacto documentado. Las nuevas rutas se registran **al final** del router, sin alterar las existentes.
3. **`src/server.ts` (`processScheduledGameEvents`)**: Núcleo del motor temporal. Las nuevas lógicas de Cron se añaden como llamadas `await` independientes dentro del bucle existente, envueltas en `try/catch`, sin reemplazar la lógica actual.
4. **`db/schema.sql` y migraciones existentes**: Inmutables. Las nuevas tablas se crean con `CREATE TABLE IF NOT EXISTS` en un archivo nuevo dentro de `db/migrations/`, incluyendo índice sobre `user_id`.

### Patrón obligatorio para nuevas funcionalidades:
- **Nuevas rutas API:** Declaradas como funciones `Route` al final de `handle.ts` y registradas en el router existente.
- **Nuevas tablas D1:** Migración SQL explícita con `CREATE TABLE IF NOT EXISTS` e índice sobre `user_id`.
- **Nuevos eventos Cron:** Llamadas `await` dentro de `processScheduledGameEvents`, con `try/catch` para aislar fallos.
- **Nuevas constantes de juego:** Añadidas al final de `balance.ts` con comentario de sección.

### Verificación obligatoria antes de commit:
- `npm run build` sin errores de TypeScript.
- `npm test` con todas las pruebas pasando.
- `src/test/client-parity.test.ts` pasando (si se modificó `balance.ts`).
- Verificación de que la nueva funcionalidad no altera el flujo de `savePutCore` ni de `processScheduledGameEvents`.
- Prueba manual E2E con recarga (F5) para confirmar persistencia en D1.

---

## Estado de las fases

| Fase | Estado |
|---|---|
| 0. Swap | Retirado por completo. Se configurará dentro de la billetera como paso siguiente |
| 1. Modo prueba | Aplicada; el botón se quita antes del lanzamiento |
| 2. Niveles de cuenta | Aplicada |
| 3. Puntos, batallas y VIP | Parcial (ver `docs/`) |
| 4. Verificación de cuentas | Al final, cuando exista la base real |
| 5. Base de datos y servidor | Parte 1 aplicada (etapa B1). Pendiente etapa B2 |
| 6. Economía real y pagos | Pendiente |
| 7. Pruebas y lanzamiento | Pendiente |
| 8. Tiempos de producción | Pendiente |

Detalle de lo aplicado y lo pendiente de cada fase: `docs/`.

## Documentos

- `AGENTS.md` — reglas de trabajo (leer antes de tocar código).
- `docs/economia-niveles-puntos.md`
- `docs/progresion-lenta-y-vip.md`
- `docs/flujo-token-mercado-retiros.md`
- `docs/reglas-swap-y-staking.md`
- `docs/fases-jugabilidad.md`

---

## Publicación obligatoria en Cloudflare Workers

**Ninguna implementación está terminada por el solo hecho de estar guardada o integrada en `main`.** Todo cambio de código, interfaz, API, configuración o documentación que forme parte de una implementación debe completar el ciclo de publicación en Cloudflare Workers.

Flujo obligatorio para cada implementación:

1. Trabajar directamente en `main`, validar el cambio y ejecutar las comprobaciones/build disponibles.
2. Confirmar el commit en `main` para activar la integración de despliegue de Cloudflare configurada para el repositorio.
3. Verificar en Cloudflare que el despliegue correspondiente al commit quedó en estado exitoso y que el Worker publicado corresponde a ese código.
4. Comprobar la versión publicada en la URL de producción y probar el flujo afectado en ejecución, incluyendo API y persistencia cuando corresponda.
5. Informar el commit, el resultado del build, el estado del despliegue y la verificación en producción. Si no se puede verificar cualquiera de estos puntos, declarar la implementación **pendiente**, explicar el bloqueo y no presentarla como terminada.

No asumir que un push, un commit, una integración automática o la ausencia de errores equivale a un despliegue exitoso. No dejar implementaciones a medias ni pedir al usuario que descubra por su cuenta si la versión llegó a producción. No cambiar ni inventar credenciales de Cloudflare; usar la integración y los secretos de despliegue ya configurados.

### Fuente de verdad para publicación: conexión directa de Cloudflare

La verificación de publicación se realiza **directamente mediante la conexión de Cloudflare configurada para el proyecto**. Esta conexión es la fuente de verdad para determinar qué versión está activa en producción.

- No considerar suficiente que el cambio esté guardado, commiteado o enviado a GitHub, ni que GitHub muestre checks verdes o una integración automática.
- Después de cada implementación, consultar Cloudflare directamente y verificar el Worker correcto, su última versión/despliegue, el estado exitoso y que el 100 % del tráfico esté asignado a la versión esperada cuando corresponda.
- Verificar el contenido/versión publicada en Cloudflare contra el cambio realizado y probar la URL de producción y el flujo funcional afectado.
- El cierre de cada tarea debe basarse en la evidencia de Cloudflare y de la prueba en producción. GitHub sirve para gestionar el código y el historial, no como confirmación final de publicación.
- Si la conexión de Cloudflare no está disponible o la verificación falla, dejar la tarea como **pendiente de publicación/verificación**. Nunca afirmar que se publicó basándose solo en GitHub.

**Regla permanente:** utilizar la conexión de Cloudflare para verificar directamente todas las publicaciones. Un cambio no está terminado hasta que Cloudflare confirme la versión activa y se haya comprobado el comportamiento en producción.

---

## Integridad de materia oscura y colas (obligatorio)

- Cada gasto de materia oscura en una mejora de edificio o investigación se registra como recibo en `dark_moves`. Razón de edificio: `Mejora · <id> nivel <N> · planeta <índice>`. Razón de investigación: `Mejora · <id> nivel <N>` (sin planeta).
- El importe debe ser exactamente `10 × (nivel − 5)` desde el nivel 6; niveles 1 a 5 son gratis. El servidor valida el recibo contra id, nivel, planeta e importe.
- Un recibo se reembolsa una sola vez: `dark_moves.refund_of` es UNIQUE. Los reembolsos los decide solo el servidor, de forma atómica con el guardado (versión y datos protegidos en el mismo batch D1).
- `/api/wallet/dark/refund` solo reembolsa un recibo que ya no está en cola ni fue consumido. Nunca reembolsa una construcción en cola ni una ya completada.
- El cron elimina de la cola, antes de avanzar, cualquier elemento sin recibo válido (`purgeInvalidDarkQueue`). Nunca completa un elemento sin recibo.
- Acelerar cuesta exactamente 1 materia oscura y exige un recibo válido de un elemento en cola.
- Nunca devolver materia oscura automáticamente sin demostrar que corresponde.
- Auditoría: `GET /api/admin/dark-audit` (solo lectura; requiere admin y panel). Clasifica cobros sin reembolso como `normal_en_cola`, `normal_completado`, `revisar_sin_cola` o `revisar_recibo_invalido`. Solo los `revisar_*` necesitan decisión manual.
- Una migración SQL no se ejecuta en producción sin autorización explícita; se entrega el SQL exacto con su finalidad.
- Toda implementación de esta sección incluye pruebas (`src/test/dark-integrity.test.ts`), `tsc` sin errores nuevos, build, publicación en Cloudflare y verificación en producción.

---

## Motor de tiempo autoritativo (obligatorio y unificado)

Todo proceso que tenga duración debe continuar aunque el jugador cierre el navegador. El reloj y la finalización son responsabilidad del servidor (Cloudflare Workers + D1); JavaScript solo presenta el estado recibido y solicita acciones.

### Arquitectura:
- El Worker ejecuta `processScheduledGameEvents` mediante el evento `scheduled` cada minuto (`triggers.crons` en `wrangler.jsonc`).
- D1 es la fuente de verdad para los relojes y resultados. La tabla existente `save_queue_checks` conserva los relojes de cola y los checkpoints internos `clock` y `sched`; **no borrar ni reutilizar esas claves** para otra función.
- `simSec` y la producción offline se avanzan en el servidor. La producción se calcula por segmentos cronológicos cuando una construcción, investigación o unidad termina durante el intervalo.

### Reglas de implementación:
- Mantener relojes persistentes en D1 para construcción de edificios, investigaciones y colas de naves/defensas. **Nunca depender de temporizadores del navegador**, `performance.now()`, `simSec` del navegador o una pestaña abierta para completar una orden.
- Edificios, investigaciones, naves y defensas se completan en el servidor. Las duraciones de naves/defensas, vuelos, combustible, capacidad y carga se validan con fórmulas del servidor.
- Llegadas y regresos de ataques, reciclaje, transporte, despliegue, espionaje y expediciones se procesan en el servidor. Los resultados de combate y expedición no dependen de `tick()`, `processQueues()` ni de que el jugador esté conectado.
- Los ataques iniciados desde la galaxia deben abrir el formulario de flota y crear una misión con duración validada. **No debe existir una ruta de combate instantáneo** que evite el tiempo de vuelo o la materia oscura.
- Acelerar una actividad cuesta exactamente 1 materia oscura y el servidor debe completar/resolver y persistir la actividad en la misma operación lógica. No basta con cambiar un contador o una fecha en el navegador.
- La aceleración de una misión que ya venció **no debe cobrar materia oscura**; el servidor resuelve primero el evento vencido.
- Los cambios temporales deben ser idempotentes, protegidos contra concurrencia y contra reenvíos. **Nunca aceptar duraciones, resultados, combustible o costes calculados únicamente por el cliente.**
- Los segundos de construcción, investigación, fabricación y vuelo son **segundos reales**. No aplicar multiplicadores de x3 ni mezclar `simSec`, Unix seconds y milisegundos.
- El reloj de D1 para cada cola es autoritativo; los campos `start`/`end` que viajan en el JSON solo sirven para presentar contadores y deben normalizarse desde el ledger de servidor.
- Los contadores deben mostrar `HH:MM:SS` y, para duraciones superiores a 24 horas, días más `HH:MM:SS`. Ejemplos: `66 minutos → 01:06:00`; `25 horas → 1 día 01:00:00`.
- Toda operación de acelerar debe tener endpoint de servidor. El servidor valida usuario, orden activa, saldo y tipo de misión; descuenta exactamente 1 materia oscura una sola vez; guarda el resultado en D1 y devuelve el estado actualizado. Ante conflicto o fallo, debe reembolsar sin duplicar recompensas.
- La interfaz **no puede adjudicar** niveles, naves, defensas, botín, resultados de combate, recompensas de expedición ni saldos. No confiar en fechas, duración o resultados enviados por el navegador.

### Verificación:
- Antes de cambiar el motor, probar el cierre del navegador y la reentrada, finalización offline, aceleración con/sin saldo, recarga, concurrencia y manipulación del reloj del cliente.
- Si se modifica el esquema D1, entregar la migración SQL exacta y verificarla. La implementación del motor actual usa las tablas D1 existentes y no requiere una migración adicional.
- Toda modificación del motor temporal debe incluir pruebas/build, publicación completa en Cloudflare y verificación directa de versión activa, Cron y flujo real en producción. GitHub por sí solo no confirma la publicación.
