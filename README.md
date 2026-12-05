 # XnovaEvolution

Juego de estrategia espacial en el navegador: minas, edificios, investigación,
naves, defensas, mercado, expediciones y pase VIP. Las ofertas y rivales simulados
se retiraron para dar paso a jugadores reales.

## Cómo está hecho

| Parte | Dónde | Qué es |
|---|---|---|
| Juego | `public/forja-astral.html` | Un solo HTML con JavaScript simple. Toda la lógica del juego. |
| App contenedora | `src/routes/` | React + TanStack Start. `/` muestra el juego a pantalla completa. |
| Servidor | `src/api/handle.ts`, llamado desde `src/server.ts` para `/api/*` | Cuentas, sesiones, saldos, VIP, colas, flotas, cálculo de combates, resultados de expediciones y panel. |
| Base de datos | D1 `xnova-evolution`, binding `DB` | Esquema en `db/schema.sql`. |
| Panel | `public/admin.html` | 13 secciones. Requiere rol admin + contraseña del panel. |
| Swap (demo) | `public/swap.html` | Precios ficticios. No mueve dinero real. |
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

## Regla obligatoria: servidor e interfaz siempre sincronizados

El servidor es la única autoridad sobre el estado y las reglas de la partida. La interfaz
solo muestra ese estado y permite solicitar acciones; `localStorage` es una caché,
nunca la fuente definitiva.

- Todo cambio que afecte a la partida debe validarse y confirmarse en el servidor antes
  de considerarse realizado: recursos y saldos, niveles, edificios, almacenes,
  instalaciones, investigaciones, colas y tiempos, naves, defensas, flotas, premios,
  aceleraciones, cancelaciones y cualquier otra acción futura.
- No implementar cambios permanentes únicamente en JavaScript, `localStorage`,
  `state` del navegador ni mediante una llamada genérica de guardado que confíe
  en valores enviados por el cliente. El servidor debe comprobar permisos, requisitos,
  costes, saldo, orden activa, tiempos y límites, y aplicar el cambio de forma segura.
- Las operaciones deben actualizar en el servidor tanto el dato como sus controles
  asociados: saldos y movimientos de auditoría, niveles, relojes de cola,
  progresión e historial que correspondan. Evitar que la interfaz muestre un nivel
  completado si el servidor todavía lo considera pendiente.
- Los resultados aleatorios y competitivos nunca se calculan en el navegador:
  el servidor determina las bajas y supervivientes de cada combate, el botín,
  los escombros, los puntos, los eventos y las recompensas de expediciones.
  El navegador solo representa el resultado devuelto por el servidor.
- La respuesta del servidor debe devolver el estado o los datos autoritativos necesarios
  para actualizar la interfaz. La interfaz debe reflejar el resultado confirmado; si la
  operación falla, no debe conservar cambios optimistas y debe restaurar o volver a
  consultar el estado del servidor.
- Las acciones relacionadas deben mantener la misma regla en todos los puntos de entrada
  y en todos los planetas. No crear excepciones de cliente para acelerar, cancelar,
  completar o modificar colas.
- Antes de dar una tarea por terminada, comprobar el flujo completo: acción en la
  interfaz → validación y actualización del servidor → persistencia → respuesta →
  interfaz sincronizada. Añadir o actualizar pruebas para los casos afectados.

Esta regla es obligatoria para toda función nueva y toda modificación futura. Si la
interfaz y el servidor discrepan, prevalece el servidor y se corrige la causa; nunca se
soluciona ocultando el error solo en pantalla.

## Estado de las fases

| Fase | Estado |
|---|---|
| 0. Limpieza del swap | Completada (texto de términos provisional) |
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


## Publicación obligatoria en Cloudflare Workers

**Ninguna implementación está terminada por el solo hecho de estar guardada o integrada en `main`.** Todo cambio de código, interfaz, API, configuración o documentación que forme parte de una implementación debe completar el ciclo de publicación en Cloudflare Workers.

Flujo obligatorio para cada implementación:

1. Trabajar directamente en `main`, validar el cambio y ejecutar las comprobaciones/build disponibles.
2. Confirmar el commit en `main` para activar la integración de despliegue de Cloudflare configurada para el repositorio.
3. Verificar en Cloudflare que el despliegue correspondiente al commit quedó en estado exitoso y que el Worker publicado corresponde a ese código.
4. Comprobar la versión publicada en la URL de producción y probar el flujo afectado en ejecución, incluyendo API y persistencia cuando corresponda.
5. Informar el commit, el resultado del build, el estado del despliegue y la verificación en producción. Si no se puede verificar cualquiera de estos puntos, declarar la implementación **pendiente**, explicar el bloqueo y no presentarla como terminada.

No asumir que un push, un commit, una integración automática o la ausencia de errores equivale a un despliegue exitoso. No dejar implementaciones a medias ni pedir al usuario que descubra por su cuenta si la versión llegó a producción. No cambiar ni inventar credenciales de Cloudflare; usar la integración y los secretos de despliegue ya configurados.


## Fuente de verdad para publicación: conexión directa de Cloudflare

La verificación de publicación se realiza **directamente mediante la conexión de Cloudflare configurada para el proyecto**. Esta conexión es la fuente de verdad para determinar qué versión está activa en producción.

- No considerar suficiente que el cambio esté guardado, commiteado o enviado a GitHub, ni que GitHub muestre checks verdes o una integración automática.
- Después de cada implementación, consultar Cloudflare directamente y verificar el Worker correcto, su última versión/despliegue, el estado exitoso y que el 100 % del tráfico esté asignado a la versión esperada cuando corresponda.
- Verificar el contenido/versión publicada en Cloudflare contra el cambio realizado y probar la URL de producción y el flujo funcional afectado.
- El cierre de cada tarea debe basarse en la evidencia de Cloudflare y de la prueba en producción. GitHub sirve para gestionar el código y el historial, no como confirmación final de publicación.
- Si la conexión de Cloudflare no está disponible o la verificación falla, dejar la tarea como **pendiente de publicación/verificación**. Nunca afirmar que se publicó basándose solo en GitHub.

**Regla permanente:** utilizar la conexión de Cloudflare para verificar directamente todas las publicaciones. Un cambio no está terminado hasta que Cloudflare confirme la versión activa y se haya comprobado el comportamiento en producción.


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

## Motor de tiempo autoritativo (servidor)

Todas las actividades con duración deben seguir el reloj real del servidor y continuar mientras el navegador esté cerrado. La interfaz solo muestra contadores y consulta el estado confirmado; no puede completar colas, resolver combates ni reclamar expediciones por su cuenta.

- El Worker ejecuta `processScheduledGameEvents` mediante el evento `scheduled` cada minuto (`triggers.crons` en `wrangler.jsonc`).
- D1 es la fuente de verdad para los relojes y resultados. La tabla existente `save_queue_checks` conserva los relojes de cola y los checkpoints internos `clock` y `sched`; no borrar ni reutilizar esas claves para otra función.
- `simSec` y la producción offline se avanzan en el servidor. La producción se calcula por segmentos cronológicos cuando una construcción, investigación o unidad termina durante el intervalo.
- Edificios, investigaciones, naves y defensas se completan en el servidor. Las duraciones de naves/defensas, vuelos, combustible, capacidad y carga se validan con fórmulas del servidor.
- Llegadas y regresos de ataques, reciclaje, transporte, despliegue, espionaje y expediciones se procesan en el servidor. Los resultados de combate y expedición no dependen de `tick()`, `processQueues()` ni de que el jugador esté conectado.
- Acelerar una actividad cuesta exactamente 1 materia oscura y el servidor debe completar/resolver y persistir la actividad en la misma operación lógica. No basta con cambiar un contador o una fecha en el navegador.
- Los cambios temporales deben ser idempotentes, protegidos contra concurrencia y contra reenvíos. Nunca aceptar duraciones, resultados, combustible o costes calculados únicamente por el cliente.
- Antes de cambiar el motor, probar el cierre del navegador y la reentrada, finalización offline, aceleración con/sin saldo, recarga, concurrencia y manipulación del reloj del cliente.
- Si se modifica el esquema D1, entregar la migración SQL exacta y verificarla. La implementación del motor actual usa las tablas D1 existentes y no requiere una migración adicional.


### Reglas de implementación temporal adicionales

- Los segundos de construcción, investigación, fabricación y vuelo son segundos reales. No aplicar multiplicadores de x3 ni mezclar `simSec`, Unix seconds y milisegundos.
- El reloj de D1 para cada cola es autoritativo; los campos `start`/`end` que viajan en el JSON solo sirven para presentar contadores y deben normalizarse desde el ledger de servidor.
- Los ataques iniciados desde la galaxia deben abrir el formulario de flota y crear una misión con duración validada. No debe existir una ruta de combate instantáneo que evite el tiempo de vuelo o la materia oscura.
- La aceleración de una misión que ya venció no debe cobrar materia oscura; el servidor resuelve primero el evento vencido.
- Los contadores deben mostrar `HH:MM:SS` y, para duraciones superiores a 24 horas, días más `HH:MM:SS`.


Ejemplos de contador obligatorio: `66 minutos → 01:06:00`; `25 horas → 1 día 01:00:00`.


## Motor de tiempo autoritativo (obligatorio)

Todo proceso que tenga duración debe continuar aunque el jugador cierre el navegador. El reloj y la finalización son responsabilidad del servidor (Cloudflare Workers + D1); JavaScript solo presenta el estado recibido y solicita acciones.

- Mantener relojes persistentes en D1 para construcción de edificios, investigaciones y colas de naves/defensas. Nunca depender de temporizadores del navegador, performance.now(), simSec del navegador o una pestaña abierta para completar una orden.
- El Cron de Cloudflare * * * * * debe permanecer habilitado y su handler scheduled debe ejecutar processScheduledGameEvents. Verificarlo directamente en Cloudflare después de cada publicación.
- El procesador debe reparar relojes ausentes de partidas antiguas sin reiniciar órdenes existentes, completar colas vencidas cronológicamente y procesar expediciones, ataques, misiones y retornos pendientes.
- Toda operación de acelerar debe tener endpoint de servidor. El servidor valida usuario, orden activa, saldo y tipo de misión; descuenta exactamente 1 materia oscura una sola vez; guarda el resultado en D1 y devuelve el estado actualizado. Ante conflicto o fallo, debe reembolsar sin duplicar recompensas.
- La interfaz no puede adjudicar niveles, naves, defensas, botín, resultados de combate, recompensas de expedición ni saldos. No confiar en fechas, duración o resultados enviados por el navegador.
- Los relojes se expresan con unidades explícitas (segundos Unix en servidor y milisegundos Unix para movimientos que así estén definidos). No mezclar simSec con epoch. Los temporizadores visibles deben usar HH:MM:SS y, si corresponde, días.
- Toda modificación del motor temporal debe incluir pruebas/build, publicación completa en Cloudflare y verificación directa de versión activa, Cron y flujo real en producción. GitHub por sí solo no confirma la publicación.
