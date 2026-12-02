import { getDb } from "@/lib/db";
import type { PublicUser } from "./service";
import { currentUser } from "./session";
import { bearerToken, userForApiToken } from "./tokens";

/**
 * Authenticates `/api/physical*` routes using either a signed-in browser session cookie
 * or a Bearer API token (used by the USB-C RFID bridge, Home Raspberry Pi station, and iPhone Shortcuts).
 */
export async function physicalAuthUser(req: Request): Promise<PublicUser | null> {
  const token = bearerToken(req.headers.get("authorization"));
  if (token) {
    const found = await userForApiToken(await getDb(), token);
    return found?.user ?? null;
  }
  return currentUser();
}
