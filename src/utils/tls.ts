import { readFileSync } from "node:fs";
import type { ProtonRuntimeConfig } from "../types/index.js";

// Bridge presents a self-signed certificate made for localhost, so a connection to 127.0.0.1, localhost or ::1 skips
// verification unless a certificate is pinned. A Bridge reached by another name (another container, another machine on a private network) needs the
// user to say so: either trust specific host names, or pin Bridge's exported certificate.

export function isLocalBridgeHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function parseHostList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

type TlsRuntime = Pick<ProtonRuntimeConfig, "tlsCaFile" | "tlsInsecureHosts">;

export type TlsMode = "verified-pinned" | "unverified-loopback" | "unverified-listed" | "system";

/** How the certificate of `host` is checked, for status output. Same order as tlsOptionsFor. */
export function tlsModeFor(host: string, runtime: TlsRuntime | undefined): TlsMode {
  if (runtime?.tlsInsecureHosts?.includes(host.trim().toLowerCase())) return "unverified-listed";
  if (runtime?.tlsCaFile) return "verified-pinned";
  return isLocalBridgeHost(host) ? "unverified-loopback" : "system";
}

export const CERTIFICATE_HINT =
  "Bridge's certificate is not trusted. Bridge presents a self-signed certificate made for localhost, which is accepted without verification for 127.0.0.1, localhost and ::1 only while PROTONMAIL_TLS_CA_FILE is unset. With it set, every host has to present exactly that certificate: export Bridge's certificate again if it changed, and check that no other program listens on Bridge's port. For another host name (another container, another machine) set PROTONMAIL_TLS_CA_FILE to Bridge's exported certificate, or list the host in PROTONMAIL_TLS_INSECURE_HOSTS.";

/** TLS options for a connection to `host`, or undefined to use Node's defaults (full verification). */
export function tlsOptionsFor(host: string, runtime: TlsRuntime | undefined): Record<string, unknown> | undefined {
  const normalized = host.trim().toLowerCase();
  if (runtime?.tlsInsecureHosts?.includes(normalized)) {
    return { rejectUnauthorized: false };
  }
  if (runtime?.tlsCaFile) {
    // Trust exactly this certificate. Bridge's is made for localhost, so the name check is skipped: the pinned
    // certificate is the identity.
    return { ca: readFileSync(runtime.tlsCaFile), checkServerIdentity: () => undefined };
  }
  // After the pin: on loopback too, a pinned certificate stops another program on Bridge's port from getting the password.
  if (isLocalBridgeHost(normalized)) {
    return { rejectUnauthorized: false };
  }
  return undefined;
}
