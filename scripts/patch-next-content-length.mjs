// Next.js 16.4.5/16.4.6 strips Content-Length from every App Router Route Handler
// response in send-response.js (vercel/next.js#101112 / #101854). Without
// Content-Length on byte-range media responses, Safari/WebKit cannot seek into
// long audiobooks (200 OK arrives with "no length given") and large book
// downloads lose their total size.
//
// This keeps FORBIDDEN_HEADERS active for all other responses (preserving the
// upstream framing fix for forwarded fetch responses) while allowing
// content-length on uncompressed accept-ranges file/audio responses served by
// lib/serve-file.ts. A second run does nothing.
//
//   node scripts/patch-next-content-length.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targets = [
  join(root, "node_modules/next/dist/server/send-response.js"),
  join(root, "node_modules/next/dist/esm/server/send-response.js"),
];

const from = `            if (FORBIDDEN_HEADERS.includes(name)) {
                return;
            }`;
const to = `            if (FORBIDDEN_HEADERS.includes(name)) {
                if (!(name === 'content-length' && response.headers.has('accept-ranges') && !response.headers.has('content-encoding'))) {
                    return;
                }
            }`;

const already = (src) => src.includes("response.headers.has('accept-ranges') && !response.headers.has('content-encoding')");

for (const file of targets) {
  if (!existsSync(file)) continue;
  const src = readFileSync(file, "utf8");
  if (already(src)) {
    console.log(`next send-response.js already preserves content-length for accept-ranges (${file.endsWith("esm/server/send-response.js") ? "esm" : "cjs"})`);
    continue;
  }
  if (!src.includes(from)) {
    throw new Error(
      `next send-response.js (${file}) does not match expected Next.js 16.4.6 shape, so the accept-ranges content-length patch was not applied. Update or remove scripts/patch-next-content-length.mjs if Next.js fixed #101112.`,
    );
  }
  const next = src.replace(from, to);
  if (!already(next)) {
    throw new Error(`next send-response.js patch did not apply cleanly to ${file}.`);
  }
  writeFileSync(file, next);
  console.log(`next send-response.js now preserves content-length for accept-ranges (${file.endsWith("esm/server/send-response.js") ? "esm" : "cjs"})`);
}
