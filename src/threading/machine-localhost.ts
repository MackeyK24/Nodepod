/**
 * Requests from a process inside the pod to a localhost port that no pod server owns.
 *
 * `localhost` means two machines here. A port a pod process listens on is always the pod's. Any other
 * port is most likely a server on the user's own computer: a Vite `server.proxy` that targets a local
 * asset server, an exporter, an API. Only the browser can reach that computer, so the request is made
 * with the page's `fetch`.
 *
 * The browser's rules still apply. The server must send CORS headers, and Chrome may ask the user for
 * local network access. When nothing usable answers, the caller falls back to the pod's own "no server
 * on this port" response.
 */

/** A request a pod process sent to a localhost port. */
export interface MachineRequest {
  port: number;
  /** True for `https:`. */
  secure?: boolean;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string | null;
}

/** The answer of a server on the user's computer. */
export interface MachineResponse {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  body: ArrayBuffer;
}

/**
 * Request headers that are not forwarded. They describe the hop to the pod server, are owned by the
 * browser, or would turn a plain GET into a CORS preflight that a static file server rarely answers.
 * Cookies are left out because they belong to the preview's origin, not to the other server.
 */
const DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "upgrade-insecure-requests",
  "content-length",
  "accept-encoding",
  "user-agent",
  "referer",
  "origin",
  "cookie",
  "cache-control",
  "pragma",
  "if-none-match",
  "if-modified-since",
  "dnt",
  "priority",
]);
const DROPPED_REQUEST_HEADER_PREFIXES: readonly string[] = ["sec-", "proxy-", "x-forwarded-"];

/** `fetch` has already decoded the body, so these would describe bytes the client never receives. */
const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

function forwardedRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lowerName)) continue;
    if (DROPPED_REQUEST_HEADER_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) continue;
    forwarded[lowerName] = value;
  }
  return forwarded;
}

/**
 * Whether this runtime may reach the user's computer. Only a browser page qualifies: when Nodepod is
 * hosted by Node or Bun, `localhost` is the hosting server, which pod code must not be pointed at.
 */
export function canReachMachineLocalhost(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined" && typeof fetch === "function";
}

/**
 * Sends a request to a server on the user's computer.
 * @param request - The request as the pod process made it.
 * @param timeoutMs - How long the server may take, in milliseconds.
 * @returns The response, or `undefined` when nothing answered or the browser refused the request.
 */
export async function fetchFromMachineLocalhost(
  request: MachineRequest,
  timeoutMs: number,
): Promise<MachineResponse | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const path = request.path.startsWith("/") ? request.path : `/${request.path}`;
    const hasBody = request.body != null && request.method !== "GET" && request.method !== "HEAD";
    const response = await fetch(`${request.secure ? "https" : "http"}://localhost:${request.port}${path}`, {
      method: request.method,
      headers: forwardedRequestHeaders(request.headers),
      body: hasBody ? request.body : undefined,
      credentials: "omit",
      signal: abort.signal,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers[name] = value;
    });
    return {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers,
      body: await response.arrayBuffer(),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
