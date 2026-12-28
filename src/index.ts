import { attachDomain, detachDomain, listZones, zoneFor } from "./cloudflare";
import page from "./admin.html";
import { buildLocation, parseHost, parseSettings, UserError, type Redirect } from "./redirect";

export interface Env {
  DB: D1Database;
  WORKER_NAME: string;
  /** The hostname that serves the admin page. Every other hostname is treated as a redirect. */
  ADMIN_HOST: string;
  /** Secret. See the README for the permissions it needs. */
  CF_API_TOKEN?: string;
}

/** Set by Cloudflare Access after it has authenticated the request. */
interface Access {
  getIdentity(): Promise<{ email?: string } | undefined>;
}
type Ctx = ExecutionContext & { access?: Access };

const isAdminHost = (host: string, env: Env) => host === env.ADMIN_HOST || host === "localhost" || host === "127.0.0.1";

export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(request.url);
    return isAdminHost(url.hostname, env) ? admin(request, url, env, ctx) : redirect(request, url, env, ctx);
  },
};

async function redirect(request: Request, url: URL, env: Env, ctx: Ctx): Promise<Response> {
  const rule = await env.DB.prepare("SELECT * FROM redirects WHERE host = ? AND enabled = 1")
    .bind(url.hostname)
    .first<Redirect>();
  if (!rule) return new Response("Nothing here.\n", { status: 404 });
  if (request.method === "GET") {
    ctx.waitUntil(
      env.DB.prepare("UPDATE redirects SET hits = hits + 1, last_visit = CURRENT_TIMESTAMP WHERE host = ?").bind(rule.host).run(),
    );
  }
  return new Response(null, { status: rule.status, headers: { Location: buildLocation(rule, url) } });
}

async function admin(request: Request, url: URL, env: Env, ctx: Ctx): Promise<Response> {
  // Fails closed: with no Access application in front of this hostname, nobody gets in.
  if (!ctx.access) {
    return new Response("Protect this hostname with Cloudflare Access to use the admin page.\n", { status: 403 });
  }
  if (url.pathname === "/" && request.method === "GET") return adminPage();
  if (!url.pathname.startsWith("/api/")) return new Response("Not found\n", { status: 404 });

  try {
    return await api(request, url, env, ctx.access);
  } catch (error) {
    if (error instanceof UserError) return Response.json({ error: error.message }, { status: error.status });
    console.error(error);
    return Response.json({ error: "Something broke. Check the Worker's logs." }, { status: 500 });
  }
}

async function api(request: Request, url: URL, env: Env, access: Access): Promise<Response> {
  const { method } = request;
  if (method !== "GET" && request.headers.get("Origin") !== url.origin) {
    throw new UserError("Cross-site request refused.", 403);
  }

  if (url.pathname === "/api/state" && method === "GET") {
    const [{ results }, zones, identity] = await Promise.all([
      env.DB.prepare("SELECT * FROM redirects ORDER BY host").all<Redirect>(),
      listZones(env.CF_API_TOKEN).then(
        (list) => ({ names: list.map((z) => z.name), problem: null }),
        (e: Error) => ({ names: [], problem: e instanceof UserError ? e.message : "Couldn't reach Cloudflare's API." }),
      ),
      access.getIdentity(),
    ]);
    return Response.json({
      redirects: results,
      zones: zones.names,
      problem: zones.problem,
      email: identity?.email ?? null,
    });
  }

  if (url.pathname === "/api/redirects" && method === "POST") {
    const body = await readJson(request);
    const host = parseHost(body.host);
    if (host === env.ADMIN_HOST) throw new UserError("That hostname is this page, so it can't be a redirect.");
    const s = parseSettings(body, host);
    const zone = zoneFor(host, await listZones(env.CF_API_TOKEN));
    const added = await env.DB.prepare(
      "INSERT INTO redirects (host, target, status, keep_path, keep_query, enabled) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    )
      .bind(host, s.target, s.status, s.keep_path, s.keep_query, s.enabled)
      .run();
    if (!added.meta.changes) throw new UserError(`${host} already has a redirect. Edit that one instead.`, 409);
    try {
      await attachDomain(env.CF_API_TOKEN, zone, host, env.WORKER_NAME);
    } catch (error) {
      await env.DB.prepare("DELETE FROM redirects WHERE host = ?").bind(host).run();
      throw error;
    }
    return Response.json({ host }, { status: 201 });
  }

  const match = url.pathname.match(/^\/api\/redirects\/([^/]+)$/);
  if (match && (method === "PUT" || method === "DELETE")) {
    const host = parseHost(match[1]);
    if (method === "PUT") {
      const s = parseSettings(await readJson(request), host);
      const updated = await env.DB.prepare(
        "UPDATE redirects SET target = ?, status = ?, keep_path = ?, keep_query = ?, enabled = ? WHERE host = ?",
      )
        .bind(s.target, s.status, s.keep_path, s.keep_query, s.enabled, host)
        .run();
      if (!updated.meta.changes) throw new UserError(`${host} has no redirect.`, 404);
      return Response.json({ host });
    }
    const row = await env.DB.prepare("SELECT host FROM redirects WHERE host = ?").bind(host).first();
    if (!row) throw new UserError(`${host} has no redirect.`, 404);
    const zone = zoneFor(host, await listZones(env.CF_API_TOKEN));
    await detachDomain(env.CF_API_TOKEN, zone, host, env.WORKER_NAME);
    await env.DB.prepare("DELETE FROM redirects WHERE host = ?").bind(host).run();
    return Response.json({ host });
  }

  throw new UserError("Not found", 404);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new UserError("Expected a JSON body.");
  return body as Record<string, unknown>;
}

function adminPage(): Response {
  const nonce = crypto.randomUUID();
  return new Response(page.replaceAll("__NONCE__", nonce), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
        "font-src https://fonts.gstatic.com",
        "connect-src 'self'",
        "img-src data:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}
