import { NextResponse, type NextRequest } from "next/server";
import { agentUnauthorised } from "@/lib/auth/agent-401";
import { takeVisitorRequest, visitorAddress } from "@/lib/visitor-limit";

// First gate in front of every request (Next.js "proxy").
//
// 1. Login: it only checks that a session cookie is present; pages and API
//    routes then verify the session against the database (lib/auth/session.ts).
//    Logged-out visitors get the sign-in page (pages) or 401 (API and files).
//    Agent routes (/api/agent/*) use an API token instead of the cookie: a
//    request with an `Authorization: Bearer` header passes this gate and the
//    route checks the token (lib/auth/agent.ts).
// 2. Content Security Policy on every page: only Next.js's own scripts (which
//    carry this request's nonce) may run. Books can contain JavaScript; the
//    reader shows them in blob: frames, which inherit this policy, so their
//    scripts are blocked (foliate-js requires this).
// 3. HTTPS only (M20): a browser that has seen this site over https once
//    uses https for it for a year, even when someone types plain http.
//    Railway already redirects http, but that first request would go out
//    unencrypted. Sent only on https (Railway says so in x-forwarded-proto);
//    browsers ignore it on http, and the local test servers are http.
// 4. The page's path, for the layouts (x-pathname): while a focus session
//    runs, every page but the focused book and Account sends the reader to the
//    book (M26 R4a), and a layout is not told its path any other way. Set
//    here, so a header the browser sends with that name is replaced.
export const HSTS = "max-age=31536000";
// M34: the open shelf (/browse, /browse/<id>, and /browse/<id>/read for a free book) and its visitor file links (/api/open/files/...) are open to
// anyone; those pages and that route show only what lib/library/open-shelf.ts allows.
const PUBLIC = [
  /^\/sign-in$/,
  /^\/setup$/,
  /^\/invite\/[^/]+$/,
  /^\/api\/health$/,
  /^\/sw\.js$/,
  /^\/kokoro-worker\.js$/,
  /^\/manifest\.webmanifest$/,
  /^\/browse$/,
  /^\/browse\/[^/]+$/,
  /^\/browse\/[^/]+\/read$/,
  /^\/api\/open\/files\/.+$/,
  // M34: three AI routes also answer a visitor, for a free book only; each checks that itself (lib/auth/asker.ts).
  /^\/api\/books\/[^/]+\/(rewritten|prerequisites|questions)$/,
];

export function contentSecurityPolicy(nonce: string, dev = process.env.NODE_ENV === "development") {
  return [
    "default-src 'self'",
    // 'wasm-unsafe-eval' lets pdf.js run its picture decoders (JPEG 2000 and JBIG2, in scanned books) and colour
    // profiles as WebAssembly; without it they fall back to much slower JavaScript. It allows compiling
    // WebAssembly only, never running a string as code ('unsafe-eval' does that, and only in development).
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline' blob:",
    // A scaled Commons thumbnail is served from thumb.wikimedia.org. A file
    // that needs no scaling stays on upload.wikimedia.org. Omit the first
    // host and See it draws a broken icon in an empty box (measured 2026-10-09).
    "img-src 'self' blob: data: https://upload.wikimedia.org https://thumb.wikimedia.org",
    "font-src 'self' blob: data:",
    "media-src 'self' blob:",
    "connect-src 'self' blob:",
    "frame-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** Narrow CSP for the browser-local Kokoro voice worker (/kokoro-worker.js).
 *  Keeps HTML pages strictly locked down (no external scripts or fetches on book pages),
 *  while allowing this dedicated worker to load kokoro-js, ONNX Runtime WASM, and the
 *  Kokoro-82M model weights from Hugging Face. */
export function kokoroWorkerCsp() {
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net",
    "connect-src 'self' blob: data: https://cdn.jsdelivr.net https://huggingface.co https://*.hf.co https://*.huggingface.co",
    "worker-src 'self' blob:",
  ].join("; ");
}

function withPolicy(req: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const csp = contentSecurityPolicy(nonce);
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  headers.set("x-pathname", req.nextUrl.pathname);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", csp);
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("referrer-policy", "same-origin");
  return res;
}

export function proxy(req: NextRequest) {
  const res = gate(req);
  if (req.headers.get("x-forwarded-proto") === "https") res.headers.set("strict-transport-security", HSTS);
  return res;
}

function gate(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  const isApi = pathname.startsWith("/api/");
  const hasBearer = /^Bearer\s/i.test(req.headers.get("authorization") ?? "");
  const agent = (pathname.startsWith("/api/agent/") || pathname === "/api/physical" || pathname.startsWith("/api/physical/")) && hasBearer;
  const allowed = PUBLIC.some((re) => re.test(pathname)) || req.cookies.has("nl_session") || agent;
  if (!allowed) {
    if (pathname.startsWith("/api/agent/")) return agentUnauthorised();
    if (isApi) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
    const url = req.nextUrl.clone();
    // M34: a visitor who opens the site lands on the open shelf; any other page still asks them to sign in.
    url.pathname = pathname === "/" ? "/browse" : "/sign-in";
    url.search = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
    return NextResponse.redirect(url);
  }
  // M34 S5: the open shelf's pages, for anyone, within a limit per address (lib/visitor-limit.ts). Counted for the
  // signed-in too: a cookie here proves nothing, and 120 pages a minute is far more than a person reads.
  if (/^\/browse(\/|$)/.test(pathname)) {
    const taken = takeVisitorRequest("page", visitorAddress(req.headers));
    if (!taken.ok) {
      return new NextResponse(`Too many pages for now. Try again in ${taken.retryAfterSeconds} seconds.`, {
        status: 429,
        headers: { "retry-after": String(taken.retryAfterSeconds), "content-type": "text/plain; charset=utf-8" },
      });
    }
  }
  if (pathname === "/kokoro-worker.js") {
    const res = NextResponse.next();
    res.headers.set("content-security-policy", kokoroWorkerCsp());
    res.headers.set("x-content-type-options", "nosniff");
    res.headers.set("referrer-policy", "same-origin");
    return res;
  }
  return isApi ? NextResponse.next() : withPolicy(req);
}

// Not run for the upload routes (POST /api/books, read-along, voice notes,
// and the library import): Next.js holds a request's whole body while this
// proxy runs, and passes on at most 10 MB of it. Books may be 200 MB, a
// voice note 10 MB, a library file 32 MB, and audio parts larger than the
// proxy's cut. Those routes check the session themselves before reading any
// of the body (currentUser() first), and they stop reading at their own
// limit (lib/http-body.ts), so a signed-out or oversized upload is refused
// without the rest of it being held.
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|icon.svg|icons/|favicon.ico|fonts/|api/books$|api/agent/books$|api/books/[^/]+/readalong|api/books/[^/]+/voice-notes|api/import$).*)",
  ],
};
