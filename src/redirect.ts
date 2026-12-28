export interface Redirect {
  host: string;
  target: string;
  status: number;
  keep_path: number;
  keep_query: number;
  enabled: number;
  hits: number;
  /** UTC, as SQLite writes it: "YYYY-MM-DD HH:MM:SS". */
  last_visit: string | null;
  created_at: string;
}

export type Settings = Pick<Redirect, "target" | "status" | "keep_path" | "keep_query" | "enabled">;

/** An error whose message is safe and useful to show on the admin page. */
export class UserError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function buildLocation(rule: Redirect, requestUrl: URL): string {
  const to = new URL(rule.target);
  if (rule.keep_path && requestUrl.pathname !== "/") {
    to.pathname = to.pathname.replace(/\/$/, "") + requestUrl.pathname;
  }
  if (rule.keep_query) {
    for (const [key, value] of requestUrl.searchParams) to.searchParams.append(key, value);
  }
  return to.href;
}

/** Schemes that run code or read local content, so they are never a sensible destination. */
const BLOCKED = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

export function parseHost(input: unknown): string {
  const host = String(input ?? "").trim().toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l))) {
    throw new UserError("That isn't a valid hostname. Use letters, numbers, dashes and dots.");
  }
  return host;
}

export function parseSettings(body: Record<string, unknown>, host: string): Settings {
  let target: URL;
  try {
    target = new URL(String(body.target ?? "").trim());
  } catch {
    throw new UserError("The destination must be a full address, such as https://example.com or mailto:me@example.com.");
  }
  if (BLOCKED.has(target.protocol)) {
    throw new UserError(`A redirect can't go to a ${target.protocol} address.`);
  }
  if (target.hostname === host) {
    throw new UserError("The destination is the same hostname, so it would redirect forever.");
  }
  const status = Number(body.status ?? 302);
  if (status !== 301 && status !== 302) throw new UserError("The type must be 301 or 302.");
  return {
    target: target.href,
    status,
    keep_path: body.keep_path ? 1 : 0,
    keep_query: body.keep_query ? 1 : 0,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
  };
}
