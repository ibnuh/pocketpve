import { Agent as HttpsAgent } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { buildConnector } from "undici";
import type { ClientOptions } from "ws";
import type { HostConfig } from "./config.ts";

export interface PveTls {
  /** `connect` option for the undici dispatcher. */
  undici: buildConnector.BuildOptions | buildConnector.connector;
  /** TLS-related options for `ws` clients. */
  ws: ClientOptions;
}

function fingerprintError(socket: TLSSocket, expected: string): Error | null {
  const actual = socket.getPeerCertificate().fingerprint256?.replaceAll(":", "").toUpperCase();
  return actual === expected ? null : new Error("PVE certificate does not match PVE_FINGERPRINT");
}

/**
 * How PVE's certificate is trusted, in order of preference: a pinned certificate
 * fingerprint, a pinned CA, the system trust store, or (PVE_INSECURE) nothing.
 */
/** How long a websocket may take to connect and finish its handshake. */
export const WS_HANDSHAKE_TIMEOUT_MS = 10_000;

export function pveTls(config: Pick<HostConfig, "ca" | "fingerprint" | "insecure">, connectTimeoutMs?: number, wsTimeoutMs = WS_HANDSHAKE_TIMEOUT_MS): PveTls {
  const { ca } = config;
  // undici's connect timeout covers TCP and the TLS handshake (its default is 10 s).
  const timeout = connectTimeoutMs === undefined ? {} : { timeout: connectTimeoutMs };

  if (config.fingerprint) {
    const fingerprint: string = config.fingerprint;
    // Chain validation is off in this mode (the certificate is usually self-signed), so the
    // fingerprint is checked on the connected socket before any request bytes are written.
    // Session resumption is off: a resumed TLS 1.3 session has no peer certificate to check.
    const plain = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0, ...timeout });
    const undici: buildConnector.connector = (options, callback) =>
      plain(options, (err, socket) => {
        if (err || !socket) return callback(err ?? new Error("connect failed"), null);
        const mismatch = fingerprintError(socket as TLSSocket, fingerprint);
        if (!mismatch) return callback(null, socket);
        socket.destroy();
        callback(mismatch, null);
      });

    class PinnedAgent extends HttpsAgent {
      override createConnection(
        options: ConnectionOptions,
        callback?: (err: Error | null, stream: Duplex) => void,
      ): Duplex | null | undefined {
        const host = options.host ?? "localhost";
        const socket = tlsConnect({
          host,
          port: options.port,
          servername: isIP(host) ? undefined : host,
          rejectUnauthorized: false,
        });
        // ws starts its own handshake timeout only once it is handed a socket.
        const deadline = setTimeout(() => fail(new Error("TLS connection to PVE timed out")), wsTimeoutMs);
        const fail = (err: Error) => {
          clearTimeout(deadline);
          socket.destroy();
          callback?.(err, socket);
        };
        socket.once("error", fail);
        socket.once("secureConnect", () => {
          clearTimeout(deadline);
          socket.off("error", fail);
          const mismatch = fingerprintError(socket, fingerprint);
          if (mismatch) fail(mismatch);
          else callback?.(null, socket);
        });
        return undefined;
      }
    }
    return { undici, ws: { agent: new PinnedAgent({ keepAlive: false }) } };
  }

  if (ca) return { undici: { ca, ...timeout }, ws: { ca } };
  if (config.insecure) return { undici: { rejectUnauthorized: false, ...timeout }, ws: { rejectUnauthorized: false } };
  return { undici: { ...timeout }, ws: {} };
}
