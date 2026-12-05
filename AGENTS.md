 <!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

# Reglas de trabajo

- Todo se trabaja en `main`. Sin ramas de prueba.
- Cada tarea terminada: commit y push a `main`. Informa el nombre del commit.
- Al cerrar una fase, actualiza `README.md`, este archivo y los `docs/` afectados.
- Nunca reescribas historial ya publicado (nada de force push, rebase ni squash).
- Ningún secreto en el repo. `PANEL_PASSWORD` vive como secreto de Cloudflare.

## Regla no negociable: sincronización servidor–interfaz

El servidor es la única autoridad de la partida. La interfaz es una vista y un medio
para solicitar acciones; `localStorage` solo puede usarse como caché, nunca como
fuente definitiva ni como confirmación de una operación.

1. **Toda mutación debe pasar por el servidor.** Esto incluye recursos y saldos,
   niveles, edificios, almacenes, instalaciones, investigación, colas y sus relojes,
   naves, defensas, flotas, premios, aceleraciones, cancelaciones y cualquier función
   que se añada en el futuro. No aceptar como definitivo un cambio hecho solo en el
   navegador.
2. **Validar en servidor.** El endpoint debe comprobar identidad, permisos, requisitos,
   costes, saldo, límites, orden activa y tiempo transcurrido. Nunca confiar en que el
   cliente haya aplicado correctamente esas reglas.
   En particular, el servidor calcula las rondas y resultados de combate, bajas,
   supervivientes, botín, escombros, puntos y recompensas/eventos de expediciones.
   El cliente no puede enviar un ganador ni decidir cantidades aleatorias o premios.
3. **Persistir el cambio completo.** Actualizar de forma coherente el estado guardado y
   los registros autoritativos relacionados: movimientos de saldo, relojes de cola,
   progresión e historial. Una aceleración o cancelación también debe sincronizar sus
   relojes y validaciones; no basta con cambiar `end` en JavaScript.
4. **Confirmar antes de reflejar.** La interfaz debe mostrar el resultado confirmado
   por el servidor y utilizar los saldos/estado devueltos por este. Si falla la petición,
   revertir cualquier actualización optimista o recargar el estado autoritativo.
5. **Un solo comportamiento en todos los caminos.** No crear rutas alternativas que
   permitan modificar el mismo dato solo desde el cliente. Aplicar la regla a todos
   los planetas, colas, tipos de construcción, naves y defensas que compartan la función.
6. **Verificar el ciclo completo antes del commit.** Probar:
   acción de interfaz → endpoint → validación → persistencia → respuesta → interfaz.
   Comprobar además que al recargar la página el resultado sigue siendo el mismo.

Si existe discrepancia, prevalece el servidor. No dar por resuelto un fallo porque la
tarjeta, el botón o `localStorage` muestren el valor esperado. No declarar terminada
una función si el servidor no conserva y reconoce exactamente ese mismo resultado.

# Qué puedes decidir solo y qué necesita aprobación

| Hazlo sin preguntar | Pide aprobación |
|---|---|
| Corregir un fallo que rompe el juego | Cambiar precios, probabilidades, comisiones o cualquier regla de economía |
| Añadir validaciones de seguridad en el servidor | Añadir o quitar funciones del juego |
| Refactorizar sin cambiar comportamiento | Cambiar textos o mensajes que ve el jugador |
| Actualizar documentación para reflejar lo ya hecho | Cambiar el esquema de la base de datos |
| Corregir una contradicción entre docs y código, avisando en el resumen | Retiros, pagos, dinero real, términos y condiciones |

Si puedes avanzar con una suposición razonable, avanza y dilo en el resumen.
No te detengas a preguntar por detalles que el código ya responde.

# Cómo responder

- Una sola pregunta por turno, y solo si bloquea el trabajo.
- No repitas el plan antes de trabajar. Empieza.
- Al terminar: 3 a 5 líneas con qué cambió, qué probaste y el nombre del commit.
- Si un documento contradice el código, sigue el código y avísalo en el resumen.
- Lenguaje claro, sin jerga. Sin explicaciones largas.

# Datos del proyecto (no los redescubras)

- Despliegue: GitHub `main` → `npm run build` (Vite + Nitro + fix del nombre del Worker) → `npx wrangler deploy`. Se publica `.output/public`.
- `wrangler.jsonc` existe en la raíz (D1 `DB`, cron, `name`). Nitro genera `.output/server/wrangler.json` en cada build, y `scripts/fix-worker-name.mjs` (paso final de `npm run build`) fuerza el nombre `spec-driven-html-refresh`. Así `wrangler deploy` nunca crea ni actualiza otro Worker, como `nuevospacexnova-spec-driven-html-refresh`.
- Base de datos: D1 `xnova-evolution`, binding `DB`. Tablas: `users`, `wallets`,
  `wallet_moves`, `saves`, `sessions`, `assistant_permissions`, `vip`, `reserves`.
- API: `src/api/handle.ts`, rutas `/api/*` desde `src/server.ts`.
- Costes y tiempos de edificios, investigación y naves: fuente única en `src/shared/balance.ts` (usada por el servidor).
  `src/test/client-parity.test.ts` lee `public/forja-astral.html` y falla si el cliente tiene otra cifra. Si cambias un coste,
  cámbialo en el servidor y en el cliente a la vez; la prueba indicará cualquier diferencia.
- El juego también responde directo en `/forja-astral.html`; `/` es la app que lo enmarca.
- La copia del navegador (`localStorage`) es solo caché: la partida vive en `saves`.
- Local se usa `npm`; el despliegue usa `bun`. Los dos funcionan.

# Reglas del juego ya decididas (no cambiar sin aprobación)

- Costos: edificios, almacenes, instalaciones e investigación ×10; naves y defensas ×5.
  El tiempo de construcción sigue el costo.
- Cola de construcción: 1 orden gratis, hasta 4 con VIP.
- VIP: 98.684 TOKEN por 30 días, +50 % producción, construcción, naves y cola.
- Comisión al publicar oferta: 15 % gratis, 5 % VIP, en TOKEN.
- USDT: 0,000152 por TOKEN hasta la fase de economía real.
- Materia oscura: seis cajas (1 a 100 USD). Mejoras desde nivel 6: 10 × (nivel − 5).
  Desbloqueo único: Nave de Batalla 5, Acorazado 12, Bombardero 7, Destructor 30,
  Estrella de la Muerte 150, Cañón Gauss 10, Cañón de Plasma 40, Cúpula Grande 25.
- Mercado P2P: retirado en el reinicio de producción (todo lo simulado fue eliminado
  para dar paso a jugadores reales). Se reconstruirá con jugadores reales; las reglas
  de comisión y precio mínimo de los documentos de `docs/` siguen siendo el objetivo.
- Tiempo de cada nave o defensa: mínimo 15 minutos y máximo 1 hora por unidad, después
  del ajuste VIP. Se aplica igual en servidor y cliente (`serverShipBuildSeconds` y
  `shipBuildSeconds`); la prueba de paridad y la de límites lo verifican.
- Panel de premios: se conserva. Su configuración se revisará más adelante.
- Expediciones: TOKEN 3 % y materia oscura 1 % por expedición (+50 % con VIP),
  tirados en el servidor y pagados desde `reserves` (`token` y `dark`).
- El saldo de TOKEN es por cuenta, no por planeta. Toda cuenta nueva empieza en 0.
- Metal, cristal y deuterio son saldos locales por planeta; cada almacén limita solo su propio planeta. La producción de cada mina se acredita al planeta donde está construida. TOKEN sigue siendo saldo de cuenta.
- Las investigaciones son del imperio: se sincronizan entre planetas y colonias, pero las lunas no tienen niveles de investigación.

# Integridad de materia oscura y colas (obligatorio)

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

# Problemas de seguridad conocidos (no los "descubras" de nuevo)

- `/api/save` ya valida estructura, progresión, tiempos, gasto y crecimiento de flota.
  Limitación conocida hasta B2: el máximo histórico de naves nunca baja; por tanto,
  un jugador puede recuperar gratis una flota destruida en combate. Se cierra en B2,
  cuando las flotas vivan en el servidor.
- `/api/expedition/roll`: revisado y corregido. Exige una expedición abierta por cuenta, descuenta las naves en el servidor y protege el reclamo con `rolled_at`. Sin enfriamiento por decisión del proyecto.
- `/api/wallet/spend` deja que el cliente fije el importe. Pendiente: precios en el servidor.
- El bloqueo temporal de `/api/login` por correo permite que alguien bloquee durante 15 minutos la cuenta de otra persona provocando 10 fallos consecutivos. Limitación aceptada mientras no haya jugadores; revisar antes de abrir el juego a jugadores reales.
- Investigación (aprobado): los niveles son del imperio (iguales en todos los planetas, no lunas). Tiempo en nivel 1: en 10 min, cm 10, bl 15, es 10, cp 12, ap 60, lz 15, io 25, pl 60, im 30, hd 45, hy 90, gv 120; cada nivel nuevo tarda ×1,5. Cola: 1 sin VIP, 4 con VIP. Se paga al entrar en la cola y el nivel sube al terminar el reloj del servidor (clave `r:<id>:<nivel>` en save_queue_checks). Materia oscura por nivel se gasta al encolar y se valida al terminar. El juego sube todos los planetas al nivel máximo al cargar.
- Duración de las expediciones (aprobado): el jugador escribe el destino como `galaxia:sistema:16`. La flota sale al lanzar y regresa tras ida y vuelta. Cada tramo dura al menos 1 hora; las distancias mayores usan la fórmula clásica de OGame con la velocidad de la nave más lenta (velocidades de prueba en `SHIP_SPEED_TEST`, pendientes de reemplazar por los valores de diseño). Distancia: otra galaxia = diferencia × 20.000; otro sistema = diferencia × 95 + 2.700; mismo sistema = diferencia × 5 + 1.000. Galaxias 1 a 9, sistemas 1 a 499. El resultado se reclama en el servidor al regresar la flota (`/api/expedition/roll` con acción `start` o `claim`). Una expedición abierta por cuenta. Pendiente: la fórmula de tiempo no tiene fuente verificada; límite diario de TOKEN; valores de diseño de velocidad.
- Requisitos de naves por investigación (aprobado): nc Combustión 1; ng Combustión 3; cz Armas 1; ch Armas 2 y Blindaje 1; cr Armas 3 y Blindaje 2; bt Armas 5 y Blindaje 3; ac Armas 6, Blindaje 5 y Energía 5; bm Impulso 3; de Hiperespacial 2 y Energía 9; dr Hiperespacio 3 y Gravitón 1; rc Combustión 2; sp Espionaje 1; sat Energía 1. Los requisitos de astillero no cambian. Pendiente: cola de investigación y tiempos (aprobados como tiempos fijos por investigación, con 1,5 veces por nivel) — todavía sin implementar.
- Premios del panel (aprobado): TOKEN, materia oscura y VIP son saldos de la cuenta. Metal, cristal y deuterio se dan al planeta principal (pendiente: saldo general de la cuenta). Un premio de metal, cristal o deuterio no puede pasar la capacidad del almacén del planeta principal; el administrador puede subir ese almacén desde el panel antes de dar el premio. El ayudante con el permiso "premios" puede dar a cualquier cuenta, incluida la suya. Cada premio queda en la tabla `prizes`. Los premios se pueden apagar con el interruptor `prizes_enabled` (tabla `app_flags`). Los premios de prueba se reinician en el lanzamiento. El jugador debe recargar la página (F5) para ver el premio.


## Regla obligatoria: publicar y verificar cada implementación en Cloudflare

**No existe implementación terminada sin despliegue exitoso y verificación en producción en Cloudflare Workers.** Guardar archivos, crear un commit o hacer push a `main` no basta.

Para cada cambio, sin excepción:

1. Trabaja en `main`; ejecuta las pruebas y el build disponibles y corrige los errores antes de publicar.
2. Integra el commit en `main` para activar el despliegue Cloudflare conectado al repositorio.
3. Comprueba el resultado real del despliegue en Cloudflare: estado exitoso, Worker correcto y versión/commit correspondiente.
4. Abre y prueba la aplicación publicada en la URL de producción. Verifica la interfaz visible y ejecuta el flujo afectado de extremo a extremo (cliente → API → validación → D1/persistencia → respuesta → interfaz), incluida una recarga cuando aplique.
5. Solo entonces declara la tarea terminada. En el resumen incluye commit, build, despliegue y prueba de producción.

Si no tienes acceso a Cloudflare o no puedes confirmar el despliegue y la versión publicada, no afirmes que se publicó ni que la tarea está terminada: deja el estado explícitamente como **bloqueado/pendiente de publicación**, indica qué acceso o acción falta y conserva el trabajo en `main`. Nunca simules un resultado de despliegue ni confundas el push con la publicación.


## Fuente de verdad para publicación: conexión directa de Cloudflare

La verificación de publicación se realiza **directamente mediante la conexión de Cloudflare configurada para el proyecto**. Esta conexión es la fuente de verdad para determinar qué versión está activa en producción.

- No considerar suficiente que el cambio esté guardado, commiteado o enviado a GitHub, ni que GitHub muestre checks verdes o una integración automática.
- Después de cada implementación, consultar Cloudflare directamente y verificar el Worker correcto, su última versión/despliegue, el estado exitoso y que el 100 % del tráfico esté asignado a la versión esperada cuando corresponda.
- Verificar el contenido/versión publicada en Cloudflare contra el cambio realizado y probar la URL de producción y el flujo funcional afectado.
- El cierre de cada tarea debe basarse en la evidencia de Cloudflare y de la prueba en producción. GitHub sirve para gestionar el código y el historial, no como confirmación final de publicación.
- Si la conexión de Cloudflare no está disponible o la verificación falla, dejar la tarea como **pendiente de publicación/verificación**. Nunca afirmar que se publicó basándose solo en GitHub.

**Regla permanente:** utilizar la conexión de Cloudflare para verificar directamente todas las publicaciones. Un cambio no está terminado hasta que Cloudflare confirme la versión activa y se haya comprobado el comportamiento en producción.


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


## Motor de tiempo autoritativo (obligatorio)

Todo proceso que tenga duración debe continuar aunque el jugador cierre el navegador. El reloj y la finalización son responsabilidad del servidor (Cloudflare Workers + D1); JavaScript solo presenta el estado recibido y solicita acciones.

- Mantener relojes persistentes en D1 para construcción de edificios, investigaciones y colas de naves/defensas. Nunca depender de temporizadores del navegador, performance.now(), simSec del navegador o una pestaña abierta para completar una orden.
- El Cron de Cloudflare * * * * * debe permanecer habilitado y su handler scheduled debe ejecutar processScheduledGameEvents. Verificarlo directamente en Cloudflare después de cada publicación.
- El procesador debe reparar relojes ausentes de partidas antiguas sin reiniciar órdenes existentes, completar colas vencidas cronológicamente y procesar expediciones, ataques, misiones y retornos pendientes.
- Toda operación de acelerar debe tener endpoint de servidor. El servidor valida usuario, orden activa, saldo y tipo de misión; descuenta exactamente 1 materia oscura una sola vez; guarda el resultado en D1 y devuelve el estado actualizado. Ante conflicto o fallo, debe reembolsar sin duplicar recompensas.
- La interfaz no puede adjudicar niveles, naves, defensas, botín, resultados de combate, recompensas de expedición ni saldos. No confiar en fechas, duración o resultados enviados por el navegador.
- Los relojes se expresan con unidades explícitas (segundos Unix en servidor y milisegundos Unix para movimientos que así estén definidos). No mezclar simSec con epoch. Los temporizadores visibles deben usar HH:MM:SS y, si corresponde, días.
- Toda modificación del motor temporal debe incluir pruebas/build, publicación completa en Cloudflare y verificación directa de versión activa, Cron y flujo real en producción. GitHub por sí solo no confirma la publicación.
