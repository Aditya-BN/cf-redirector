import { UserError } from "./redirect";

const API = "https://api.cloudflare.com/client/v4";

export interface Zone {
  id: string;
  name: string;
  account: { id: string };
}

interface Domain {
  id: string;
  hostname: string;
  service: string;
}

async function call<T>(token: string | undefined, method: string, path: string, body?: unknown): Promise<T> {
  if (!token) throw new UserError("The CF_API_TOKEN secret isn't set on this Worker yet.", 503);
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.ok && (res.status === 204 || res.headers.get("content-length") === "0")) return undefined as T;
  const data = (await res.json().catch(() => null)) as {
    success?: boolean;
    result: T;
    errors?: { code: number; message: string }[];
  } | null;
  if (!res.ok || !data?.success) {
    const why = data?.errors?.map((e) => `${e.message} (${e.code})`).join("; ") || `HTTP ${res.status}`;
    throw new UserError(`Cloudflare said no: ${why}`, 502);
  }
  return data.result;
}

export function listZones(token?: string): Promise<Zone[]> {
  return call(token, "GET", "/zones?status=active&per_page=50");
}

export function zoneFor(host: string, zones: Zone[]): Zone {
  const matches = zones.filter((z) => host === z.name || host.endsWith("." + z.name));
  if (!matches.length) throw new UserError(`${host} isn't on a domain this token can reach.`);
  return matches.reduce((a, b) => (b.name.length > a.name.length ? b : a));
}

async function findDomain(token: string | undefined, zone: Zone, host: string): Promise<Domain | undefined> {
  const query = new URLSearchParams({ hostname: host });
  const found = await call<Domain[]>(token, "GET", `/accounts/${zone.account.id}/workers/domains?${query}`);
  return found.find((d) => d.hostname === host);
}

/** Makes `host` a custom domain of this Worker. Cloudflare creates its DNS record and certificate. */
export async function attachDomain(token: string | undefined, zone: Zone, host: string, worker: string) {
  const existing = await findDomain(token, zone, host);
  if (existing && existing.service !== worker) {
    throw new UserError(`${host} already belongs to the Worker "${existing.service}".`, 409);
  }
  if (existing) return;
  await call(token, "PUT", `/accounts/${zone.account.id}/workers/domains`, {
    hostname: host,
    service: worker,
    zone_id: zone.id,
  });
}

/** Detaches `host`, but only when it is attached to this Worker. */
export async function detachDomain(token: string | undefined, zone: Zone, host: string, worker: string) {
  const existing = await findDomain(token, zone, host);
  if (existing?.service !== worker) return;
  await call(token, "DELETE", `/accounts/${zone.account.id}/workers/domains/${existing.id}`);
}
