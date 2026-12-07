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

## 🚫 Regla de Oro: Cero Ramas de Prueba (Todo en `main`)

**Regla inquebrantable:** Todo el trabajo se realiza directamente en la rama `main`. Prohibido crear ramas de prueba, ramas de características (`feature/*`), ramas de desarrollo (`dev`), ni cualquier otra rama paralela.

**Protocolo para trabajo con múltiples IAs (Claude + Copilot):**
1. **Turnos estrictos:** Solo una IA trabaja a la vez. No se permite que dos IAs modifiquen archivos simultáneamente.
2. **Tareas cerradas:** Cada IA recibe una tarea concreta y cerrada (ej. "Implementar el evento del meteorito"). No se permiten tareas ambiguas que puedan tocar archivos no relacionados.
3. **Commits atómicos:** Cada tarea termina con un commit en `main` y un push. El mensaje del commit debe describir la tarea completada.
4. **Verificación post-turno:** Antes de pasar el turno a la otra IA, se verifica que el build y los tests pasan, y que el despliegue en Cloudflare fue exitoso.
5. **Prompt de integración:** Al cambiar de IA, se le debe indicar explícitamente qué se hizo en el turno anterior y qué se espera de ella, leyendo este `README.md`.

**Prohibiciones explícitas:**
- ❌ No crear ramas `feature/*`, `dev`, `test`, ni ninguna otra.
- ❌ No usar `git checkout -b` ni `git switch -c`.
- ❌ No hacer `git push` a ramas que no sean `main`.
- ❌ No hacer `git merge` ni `git rebase`.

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

## Qué puede decidir la IA sola y qué necesita aprobación

| Hazlo sin preguntar | Pide aprobación |
|---|---|
| Corregir un fallo que rompe el juego | Cambiar precios, probabilidades, comisiones o cualquier regla de economía |
| Añadir validaciones de seguridad en el servidor | Añadir o quitar funciones del juego |
| Refactorizar sin cambiar comportamiento | Cambiar textos o mensajes que ve el jugador |
| Actualizar documentación para reflejar lo ya hecho | Cambiar el esquema de la base de datos |
| Corregir una contradicción entre docs y código, avisando en el resumen | Retiros, pagos, dinero real, términos y condiciones |

Si puedes avanzar con una suposición razonable, avanza y dilo en el resumen. No te detengas a preguntar por detalles que el código ya responde.

## Cómo debe responder la IA

- Una sola pregunta por turno, y solo si bloquea el trabajo.
- No repitas el plan antes de trabajar. Empieza.
- Al terminar: 3 a 5 líneas con qué cambió, qué probaste y el nombre del commit.
- Si un documento contradice el código, sigue el código y avísalo en el resumen.
- Lenguaje claro, sin jerga. Sin explicaciones largas.

---

## Datos del proyecto (no los redescubras)

- Despliegue: GitHub `main` → `npm run build` (Vite + Nitro + fix del nombre del Worker) → `npx wrangler deploy`. Se publica `.output/public`.
- `wrangler.jsonc` existe en la raíz (D1 `DB`, cron, `name`). Nitro genera `.output/server/wrangler.json` en cada build, y `scripts/fix-worker-name.mjs` (paso final de `npm run build`) fuerza el nombre `spec-driven-html-refresh`. Así `wrangler deploy` nunca crea ni actualiza otro Worker, como `nuevospacexnova-spec-driven-html-refresh`.
- Base de datos: D1 `xnova-evolution`, binding `DB`. Tablas: `users`, `wallets`, `wallet_moves`, `saves`, `sessions`, `assistant_permissions`, `vip`, `reserves`.
- API: `src/api/handle.ts`, rutas `/api/*` desde `src/server.ts`.
- Costes y tiempos de edificios, investigación y naves: fuente única en `src/shared/balance.ts` (usada por el servidor). `src/test/client-parity.test.ts` lee `public/forja-astral.html` y falla si el cliente tiene otra cifra. Si cambias un coste, cámbialo en el servidor y en el cliente a la vez; la prueba indicará cualquier diferencia.
- El juego también responde directo en `/forja-astral.html`; `/` es la app que lo enmarca.
- La copia del navegador (`localStorage`) es solo caché: la partida vive en `saves`.
- Local se usa `npm`; el despliegue usa `bun`. Los dos funcionan.

## Reglas del juego ya decididas (no cambiar sin aprobación)

- Costos: edificios, almacenes, instalaciones e investigación ×10; naves y defensas ×5. El tiempo de construcción sigue el costo, salvo los edificios de `MINE_BUILD_L1_SECONDS` en `balance.ts`, que usan una curva por tramos (`mineBuildSecondsBase`): Mina de Metal, Mina de Cristal, Sintetizador de Deuterio, Planta Solar (Fase 1), Fábrica de Robots, Fábrica de Nanobots, Almacén de Metal, Almacén de Cristal y Tanque de Deuterio (Fase 2).
- Fase 2 (Instalaciones y Almacenes): Fábrica de Robots `40/12/20` base ×2 por nivel, tiempo nivel 1 de 864 s y divide el tiempo de construcción entre (1 + nivel). Fábrica de Nanobots `100000/50000/10000` base ×2, tiempo nivel 1 de 3600 s y divide entre 2^nivel. Almacenes `100` base de metal ×2 por nivel (sm, sc y tk cuestan 1000 de metal en el nivel 1), tiempo nivel 1 de 300 s. Capacidad de almacén (`storageCapacity` en `balance.ts`): 10.000 en el nivel 1 (y en el 0), 1.000.000.000 en el nivel 50, ×1,2634 por nivel. Al aplicar la capacidad, los recursos por encima del nuevo límite se recortan. El Hangar queda para una fase posterior.
- Fase 3 (Ciencia): Laboratorio `20/40/20` base ×2 por nivel, tiempo nivel 1 de 864 s. Universidad `50000/30000/10000` base ×2, tiempo nivel 1 de 3600 s. Ambos usan la curva por tramos. Tiempo de investigación: base del nivel 1 × 1,5 por nivel, dividido entre (1 + laboratorio / 2), multiplicado por (1 − 0,08 × universidad), con tope en el nivel 12 y mínimo de 1 s (`researchSecondsCore` en `balance.ts`). Red de Investigación (`ri`, requiere Hiperespacio 8 y Computación 8): si su nivel es mayor que 0, el laboratorio que cuenta es la suma de los laboratorios de todos los planetas; si no, el más alto. La universidad cuenta la más alta de los planetas. Las lunas no cuentan.
- Duración de investigación fijada al encolar: el cliente envía `total` y el servidor lo valida con su cálculo (`validateResearch`). Una investigación ya encolada no puede cambiar de duración; el motor temporal usa ese valor (`researchDuration`). Las colas antiguas sin `total` usan el contexto actual.
- Tecnologías de producción: `pm` (metal), `pc` (cristal) y `hp` (hidrógeno), +2 % por nivel sobre la producción de mina de su recurso. No afectan a la energía. Se aplican antes que las bonificaciones de alianza, clase, geólogo o VIP, que siguen sin aplicarse a las minas. Tecnología de Energía (`en`): +5 % por nivel a la Planta Solar; con nivel 10, una Planta Solar del mismo nivel que tres minas las sostiene.
- Valores provisionales (Fase 3): costes y tiempos de `pm`, `pc`, `hp` y `ri`, marcados en `balance.ts` y `forja-astral.html`. Pendientes de la fase de refinamiento.
- Minas y planta solar (Fase 1): producción `30`, `20` y `10` × nivel × 1,1^nivel por hora (metal, cristal y deuterio); energía de mina `10` × nivel × 1,1^nivel y de planta solar `20` × nivel × 1,1^nivel. No aplican ×3 ni bonificaciones de alianza, clase, geólogo ni VIP.
- Cola de construcción: 1 orden gratis, hasta 4 con VIP.
- VIP: 98.684 TOKEN por 30 días, +50 % producción, construcción, naves y cola.
- Comisión al publicar oferta: 15 % gratis, 5 % VIP, en TOKEN.
- USDT: 0,000152 por TOKEN hasta la fase de economía real.
- Materia oscura: seis cajas (1 a 100 USD). Mejoras desde nivel 6: 10 × (nivel − 5). Desbloqueo único: Nave de Batalla 5, Acorazado 12, Bombardero 7, Destructor 30, Estrella de la Muerte 150, Cañón Gauss 10, Cañón de Plasma 40, Cúpula Grande 25.
- Mercado: precio por unidad; mínimo la última oferta publicada de ese recurso, o 0,10 metal / 0,20 cristal / 0,50 deuterio. Sin máximo. Sin ofertas simuladas: el libro solo muestra ofertas de jugadores reales.
- Tiempo de cada nave o defensa: mínimo 15 minutos y máximo 1 hora por unidad, después del ajuste VIP. Se aplica igual en servidor y cliente (`serverShipBuildSeconds` y `shipBuildSeconds`); la prueba de paridad y la de límites lo verifican.
- Panel de premios: se conserva. Su configuración se revisará más adelante.
- Expediciones: TOKEN 3 % y materia oscura 1 % por expedición (+50 % con VIP), tirados en el servidor y pagados desde `reserves` (`token` y `dark`).
- El saldo de TOKEN es por cuenta, no por planeta. Toda cuenta nueva empieza en 0.
- Metal, cristal y deuterio son saldos locales por planeta; cada almacén limita solo su propio planeta. La producción de cada mina se acredita al planeta donde está construida. TOKEN sigue siendo saldo de cuenta.
- Las investigaciones son del imperio: se sincronizan entre planetas y colonias, pero las lunas no tienen niveles de investigación.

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

## Problemas de seguridad conocidos (no los "descubras" de nuevo)

- `/api/save` ya valida estructura, progresión, tiempos, gasto y crecimiento de flota. Limitación conocida hasta B2: el máximo histórico de naves nunca baja; por tanto, un jugador puede recuperar gratis una flota destruida en combate. Se cierra en B2, cuando las flotas vivan en el servidor.
- `/api/expedition/roll`: revisado y corregido. Exige una expedición abierta por cuenta, descuenta las naves en el servidor y protege el reclamo con `rolled_at`. Sin enfriamiento por decisión del proyecto.
- `/api/wallet/spend` deja que el cliente fije el importe. Pendiente: precios en el servidor.
- El bloqueo temporal de `/api/login` por correo permite que alguien bloquee durante 15 minutos la cuenta de otra persona provocando 10 fallos consecutivos. Limitación aceptada mientras no haya jugadores; revisar antes de abrir el juego a jugadores reales.
- Investigación (aprobado): los niveles son del imperio (iguales en todos los planetas, no lunas). Tiempo en nivel 1: en 10 min, cm 10, bl 15, es 10, cp 12, ap 60, lz 15, io 25, pl 60, im 30, hd 45, hy 90, gv 120; cada nivel nuevo tarda ×1,5. Cola: 1 sin VIP, 4 con VIP. Se paga al entrar en la cola y el nivel sube al terminar el reloj del servidor (clave `r:<id>:<nivel>` en save_queue_checks). Materia oscura por nivel se gasta al encolar y se valida al terminar. El juego sube todos los planetas al nivel máximo al cargar.
- Duración de las expediciones (aprobado): el jugador escribe el destino como `galaxia:sistema:16`. La flota sale al lanzar y regresa tras ida y vuelta. Cada tramo dura al menos 1 hora; las distancias mayores usan la fórmula clásica de OGame con la velocidad de la nave más lenta (velocidades de prueba en `SHIP_SPEED_TEST`, pendientes de reemplazar por los valores de diseño). Distancia: otra galaxia = diferencia × 20.000; otro sistema = diferencia × 95 + 2.700; mismo sistema = diferencia × 5 + 1.000. Galaxias 1 a 9, sistemas 1 a 499. El resultado se reclama en el servidor al regresar la flota (`/api/expedition/roll` con acción `start` o `claim`). Una expedición abierta por cuenta. Pendiente: la fórmula de tiempo no tiene fuente verificada; límite diario de TOKEN; valores de diseño de velocidad.
- Requisitos de naves por investigación (aprobado): nc Combustión 1; ng Combustión 3; cz Armas 1; ch Armas 2 y Blindaje 1; cr Armas 3 y Blindaje 2; bt Armas 5 y Blindaje 3; ac Armas 6, Blindaje 5 y Energía 5; bm Impulso 3; de Hiperespacial 2 y Energía 9; dr Hiperespacio 3 y Gravitón 1; rc Combustión 2; sp Espionaje 1; sat Energía 1. Los requisitos de astillero no cambian. Pendiente: cola de investigación y tiempos (aprobados como tiempos fijos por investigación, con 1,5 veces por nivel) — todavía sin implementar.
- Premios del panel (aprobado): TOKEN, materia oscura y VIP son saldos de la cuenta. Metal, cristal y deuterio se dan al planeta principal (pendiente: saldo general de la cuenta). Un premio de metal, cristal o deuterio no puede pasar la capacidad del almacén del planeta principal; el administrador puede subir ese almacén desde el panel antes de dar el premio. El ayudante con el permiso "premios" puede dar a cualquier cuenta, incluida la suya. Cada premio queda en la tabla `prizes`. Los premios se pueden apagar con el interruptor `prizes_enabled` (tabla `app_flags`). Los premios de prueba se reinician en el lanzamiento. El jugador debe recargar la página (F5) para ver el premio.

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

## Motor de tiempo autoritativo (obligatorio)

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
- Las duraciones se muestran en años, días, horas, minutos y segundos, sin dos puntos. Ejemplos: `1m 48s`, `2h 15m`, `2d 18h 30m`, `25a 89d`.
- Toda operación de acelerar debe tener endpoint de servidor. El servidor valida usuario, orden activa, saldo y tipo de misión; descuenta exactamente 1 materia oscura una sola vez; guarda el resultado en D1 y devuelve el estado actualizado. Ante conflicto o fallo, debe reembolsar sin duplicar recompensas.
- La interfaz **no puede adjudicar** niveles, naves, defensas, botín, resultados de combate, recompensas de expedición ni saldos. No confiar en fechas, duración o resultados enviados por el navegador.

### Verificación:
- Antes de cambiar el motor, probar el cierre del navegador y la reentrada, finalización offline, aceleración con/sin saldo, recarga, concurrencia y manipulación del reloj del cliente.
- Si se modifica el esquema D1, entregar la migración SQL exacta y verificarla. La implementación del motor actual usa las tablas D1 existentes y no requiere una migración adicional.
- Toda modificación del motor temporal debe incluir pruebas/build, publicación completa en Cloudflare y verificación directa de versión activa, Cron y flujo real en producción. GitHub por sí solo no confirma la publicación.

## Pendientes

- **Fase 1 (Minas y Planta Solar): cerrada.** Números y guardado verificados; el 409 de la cuenta de administración quedó resuelto (`f95bb81`).
- **Revisión visual de la ventana de niveles** (mm, mc, ds, sol y, después, las instalaciones de la Fase 2). Se hará al final, cuando estén implementadas todas las fases.
- **Limpieza futura:** `validateGrowth` sigue usando la cota antigua de producción; está protegida y se revisará en una tarea de limpieza.
- **Redondeo aceptado:** mm nivel 10 tarda 805 s (objetivo 806 s); energía de mina nivel 50 da 58.695 (tabla 58.696).
