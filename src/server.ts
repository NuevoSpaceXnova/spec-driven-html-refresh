import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { handleApi, processScheduledGameEvents } from "./api/handle";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

// En Cloudflare, la base llega por el módulo "cloudflare:workers" cuando la petición
// pasa por el motor de la app y no trae el entorno. Si el módulo no existe, no se rompe.
async function getWorkerEnv(env: unknown): Promise<unknown> {
  if (env) return env;
  try {
    const mod = (await import("cloudflare:workers")) as { env?: unknown };
    return mod.env;
  } catch {
    return undefined;
  }
}

// Hosting compresses every response at the edge. Never compress a body (gzip, brotli,
// CompressionStream) or set content-encoding here or in a server route: the body gets encoded
// twice and renders garbled.
export default {
  async scheduled(_controller: unknown, env: unknown) {
    // EXPERIMENTO TEMPORAL: observa el entorno por dos caminos y deja rastro en logs y en D1 (queue_key 'probe').
    const PROBE_USER = "32b79516-008c-4e93-af2c-9ce19e4000da";
    console.log("PROBE start paramType=" + typeof env + " paramKeys=" + (env && typeof env === "object" ? JSON.stringify(Object.keys(env as object)) : "none"));
    let moduleEnv: any = undefined;
    try {
      moduleEnv = ((await import("cloudflare:workers")) as { env?: unknown }).env;
      console.log("PROBE module hasEnv=" + !!moduleEnv + " keys=" + (moduleEnv ? JSON.stringify(Object.keys(moduleEnv)) : "none") + " DB=" + typeof (moduleEnv as any)?.DB);
    } catch (error) {
      console.error("PROBE module import failed " + String(error));
    }
    const paramDb = (env as any)?.DB;
    const db = moduleEnv?.DB ?? paramDb;
    console.log("PROBE chosen paramDb=" + typeof paramDb + " moduleDb=" + typeof moduleEnv?.DB);
    if (db) {
      try {
        await db.prepare("INSERT INTO save_queue_checks(user_id,queue_key,started_at) VALUES(?,'probe',?) ON CONFLICT(user_id,queue_key) DO UPDATE SET started_at=excluded.started_at").bind(PROBE_USER, Date.now()).run();
        console.log("PROBE write ok");
      } catch (error) {
        console.error("PROBE write failed " + String(error));
      }
    }
    try {
      await processScheduledGameEvents((moduleEnv ?? env) as Parameters<typeof processScheduledGameEvents>[0]);
    } catch (error) {
      console.error("PROBE scheduled handler failed " + String(error));
    }
  },
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const api = await handleApi(request, (await getWorkerEnv(env)) as Parameters<typeof handleApi>[1]);
      if (api) return api;
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  },
};
