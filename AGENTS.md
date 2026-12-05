 # AGENTS.md — Instrucciones para Agentes de IA

Este archivo es solo un **puente**. El documento maestro con todas las reglas de trabajo, persistencia, blindaje, arquitectura y reglas del juego es el **`README.md`** de la raíz del repositorio.

## Lectura obligatoria antes de tocar código

Todo agente de IA (Claude, Copilot, Cursor, etc.) debe leer el `README.md` completo antes de realizar cualquier modificación. Contiene:

1. **Regla de Oro de Persistencia Total en el Servidor (Cero Local):** el protocolo obligatorio de 7 pasos para toda mutación de estado.
2. **Regla de Oro de Cero Ramas de Prueba:** todo se trabaja directamente en `main`, con protocolo de turnos entre IAs.
3. **Blindaje contra Daños Colaterales:** archivos protegidos y patrones obligatorios para nuevas funcionalidades.
4. **Reglas del juego ya decididas:** costes, VIP, materia oscura, expediciones, investigación, premios, etc.
5. **Problemas de seguridad conocidos:** no los "descubras" de nuevo.
6. **Publicación obligatoria en Cloudflare Workers:** verificación directa de versión activa.
7. **Motor de tiempo autoritativo:** arquitectura y reglas de implementación.

## Resumen ejecutivo de las reglas más importantes

- **Todo se trabaja en `main`.** Prohibido crear ramas `feature/*`, `dev`, `test` o usar `git checkout -b`, `git switch -c`, `git merge` o `git rebase`.
- **El servidor es la única autoridad.** Ninguna mutación de estado se considera confirmada hasta que el servidor la valide y persista en D1. El cliente (`localStorage`, `state`, IndexedDB) es solo caché de lectura.
- **Al terminar una tarea:** commit y push a `main`, informa el nombre del commit, y verifica el despliegue en Cloudflare directamente.
- **Antes de commit:** `npm run build` sin errores, `npm test` pasando, y prueba E2E con recarga (F5).
- **Lenguaje claro, sin jerga.** Una sola pregunta por turno, solo si bloquea el trabajo.

**Para cualquier duda, consulta el `README.md`. Es la fuente única de verdad.**
