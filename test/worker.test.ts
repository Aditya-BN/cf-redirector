import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import worker, { type Env } from "../src/index";

const ADMIN = "https://redirector.example.com";
const zone = { id: "z1", name: "example.com", account: { id: "a1" } };

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
let domains: { id: string; hostname: string; service: string }[];
let attachError: string | null;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ persist: false });
  env = { DB: proxy.env.DB, WORKER_NAME: "cf-redirector", ADMIN_HOST: "redirector.example.com", CF_API_TOKEN: "test" };
  for (const file of readdirSync("migrations").sort()) {
    await env.DB.prepare(readFileSync(`migrations/${file}`, "utf8").replace(/;\s*$/, "")).run();
  }
});
afterAll(() => proxy.dispose());

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM redirects").run();
  domains = [{ id: "d0", hostname: "taken.example.com", service: "other-worker" }];
  attachError = null;
  // A stand-in for the parts of Cloudflare's API that the Worker calls.
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (url.pathname.endsWith("/zones")) return ok([zone]);
    if (init.method === "GET") return ok(domains.filter((d) => d.hostname === url.searchParams.get("hostname")));
    if (init.method === "PUT") {
      if (attachError) return Response.json({ success: false, errors: [{ code: 1, message: attachError }] }, { status: 409 });
      const body = JSON.parse(String(init.body));
      domains.push({ id: "d" + domains.length, hostname: body.hostname, service: body.service });
      return ok(body);
    }
    domains = domains.filter((d) => !url.pathname.endsWith("/" + d.id));
    return new Response(null, { status: 204 });
  });
});

async function send(url: string, init: RequestInit = {}, signedIn = true) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException() {},
    access: signedIn ? { getIdentity: async () => ({ email: "me@example.com" }) } : undefined,
  };
  const res = await worker.fetch(new Request(url, init), env, ctx as never);
  await Promise.all(pending);
  return res;
}
const api = (method: string, path: string, body?: unknown, origin = ADMIN) =>
  send(`${ADMIN}/api/${path}`, { method, headers: { Origin: origin }, body: body ? JSON.stringify(body) : undefined });
const add = (body: object) => api("POST", "redirects", { host: "go.example.com", target: "https://dest.test/x", ...body });

test("adds a hostname, redirects it and counts visits", async () => {
  expect((await add({})).status).toBe(201);
  expect(domains.at(-1)).toMatchObject({ hostname: "go.example.com", service: "cf-redirector" });

  const res = await send("https://go.example.com/a?b=1", {}, false);
  expect(res.status).toBe(302);
  expect(res.headers.get("Location")).toBe("https://dest.test/x");

  const state = (await (await api("GET", "state")).json()) as any;
  expect(state.redirects[0].hits).toBe(1);
  expect(state.redirects[0].last_visit).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  expect(state.zones).toEqual(["example.com"]);
});

test("can keep the path and query", async () => {
  await add({ status: 301, keep_path: true, keep_query: true, target: "https://dest.test/x/?k=0" });
  const res = await send("https://go.example.com/a/b?c=1");
  expect(res.status).toBe(301);
  expect(res.headers.get("Location")).toBe("https://dest.test/x/a/b?k=0&c=1");
});

test("can redirect to other kinds of address", async () => {
  await add({ target: "mailto:me@example.com", keep_path: true });
  expect((await send("https://go.example.com/a")).headers.get("Location")).toBe("mailto:me@example.com");
});

test("pausing stops the redirect, and removing detaches the hostname", async () => {
  await add({});
  await api("PUT", "redirects/go.example.com", { target: "https://dest.test", enabled: false });
  expect((await send("https://go.example.com/")).status).toBe(404);
  expect((await api("DELETE", "redirects/go.example.com")).status).toBe(200);
  expect(domains.map((d) => d.hostname)).toEqual(["taken.example.com"]);
});

test("never takes a hostname from another Worker", async () => {
  expect((await add({ host: "taken.example.com" })).status).toBe(409);
  expect(domains[0].service).toBe("other-worker");
  expect((await api("DELETE", "redirects/taken.example.com")).status).toBe(404);
});

test("leaves nothing behind when Cloudflare refuses the hostname", async () => {
  attachError = "DNS record exists";
  const res = await add({});
  expect(res.status).toBe(502);
  expect(((await res.json()) as any).error).toContain("DNS record exists");
  expect(((await (await api("GET", "state")).json()) as any).redirects).toEqual([]);
});

test.each([
  [{ target: "javascript:alert(1)" }],
  [{ target: "data:text/html,hi" }],
  [{ target: "dest.test" }],
  [{ target: "https://go.example.com/loop" }],
  [{ host: "go.elsewhere.com" }],
  [{ host: "bad host.example.com" }],
  [{ status: 200 }],
  [{ host: "redirector.example.com" }],
])("rejects %o", async (body) => {
  expect((await add(body)).status).toBe(400);
});

test("rejects a duplicate and keeps the original", async () => {
  await add({});
  expect((await add({ target: "https://other.test" })).status).toBe(409);
  expect((await send("https://go.example.com/")).headers.get("Location")).toBe("https://dest.test/x");
});

test("the admin page is only on its own hostname", async () => {
  expect((await send(ADMIN + "/")).status).toBe(200);
  expect((await send("https://cf-redirector.example.workers.dev/")).status).toBe(404);
  expect((await send("https://go.example.com/api/state")).status).toBe(404);
});

test("the admin side is closed without Access, and to other sites", async () => {
  expect((await send(ADMIN + "/", {}, false)).status).toBe(403);
  expect((await send(ADMIN + "/api/state", {}, false)).status).toBe(403);
  expect((await api("POST", "redirects", {}, "https://evil.test")).status).toBe(403);
});
