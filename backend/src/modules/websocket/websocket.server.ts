import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocketHub } from './websocket.hub.js';
import type { WsConfig, WsDataAccess } from './websocket.types.js';
import { validateUpgradeRequest } from './websocket.validation.js';

export interface AttachedWebSocketServer {
  close(): Promise<void>;
}

const HTTP_STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  const statusText = HTTP_STATUS_TEXT[statusCode] ?? 'Error';
  const body = JSON.stringify({ error: message, code: `WS_${statusCode}` });
  if (!socket.destroyed && socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
        `Content-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
        `Connection: close\r\n\r\n` +
        body,
    );
  }
  socket.destroy();
}

/**
 * Attaches a native `ws` WebSocketServer (`noServer: true`, compression disabled) to the
 * existing Express HTTP server so REST and `/ws` share one public origin/port (Nginx-ready).
 * Validates path, origin, query params, connection limits, and match existence BEFORE upgrade.
 */
export function attachWebSocketServer(
  server: Server,
  hub: WebSocketHub,
  dataAccess: WsDataAccess,
  config: WsConfig,
): AttachedWebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: config.maxPayloadBytes,
  });

  let activeUpgrades = 0;

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // Guard against unhandled socket errors during malformed/aborted HTTP upgrades.
    socket.on('error', () => {
      socket.destroy();
    });

    if (hub.isClosing) {
      hub.recordRejectedUpgrade();
      rejectUpgrade(socket, 503, 'Server is shutting down');
      return;
    }

    const validation = validateUpgradeRequest(req, {
      allowedOrigins: config.allowedOrigins,
      maxUrlLength: config.maxUrlLength,
    });
    if (!validation.ok) {
      hub.recordRejectedUpgrade();
      rejectUpgrade(socket, validation.statusCode, validation.message);
      return;
    }

    if (!hub.canAcceptConnection()) {
      hub.recordRejectedUpgrade();
      rejectUpgrade(socket, 503, 'WebSocket connection limit reached');
      return;
    }

    if (activeUpgrades >= config.maxConcurrentUpgrades) {
      hub.recordRejectedUpgrade();
      rejectUpgrade(socket, 429, 'Too many concurrent WebSocket upgrades');
      return;
    }

    activeUpgrades += 1;
    const { matchId, since } = validation.params;
    const upgradeTimeoutMs = config.upgradeTimeoutMs ?? 5_000;

    void (async () => {
      let timeoutHandle: NodeJS.Timeout | null = null;
      try {
        const lookupWithTimeout = Promise.race([
          (async () => {
            const lastSeq = await dataAccess.getMatchLastSeq(matchId);
            if (lastSeq === null) return null;
            await hub.ensureCoordinator(matchId);
            return lastSeq;
          })(),
          new Promise<'TIMEOUT'>((resolve) => {
            timeoutHandle = setTimeout(() => resolve('TIMEOUT'), upgradeTimeoutMs);
            timeoutHandle.unref();
          }),
        ]);

        const lastSeq = await lookupWithTimeout;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (socket.destroyed || hub.isClosing) {
          socket.destroy();
          return;
        }
        if (lastSeq === 'TIMEOUT') {
          hub.recordRejectedUpgrade();
          rejectUpgrade(socket, 503, 'WebSocket upgrade timed out');
          return;
        }
        if (lastSeq === null) {
          hub.recordRejectedUpgrade();
          rejectUpgrade(socket, 404, `Match "${matchId}" not found`);
          return;
        }
        if (!hub.canAcceptConnection()) {
          hub.recordRejectedUpgrade();
          rejectUpgrade(socket, 503, 'Unable to accept WebSocket connection');
          return;
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
          hub.registerConnection(ws, matchId, since, lastSeq);
        });
      } catch (err) {
        console.error(
          '[ws] Upgrade failed:',
          err instanceof Error ? err.message : 'Unknown error',
        );
        hub.recordRejectedUpgrade();
        rejectUpgrade(socket, 500, 'WebSocket upgrade failed');
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        activeUpgrades = Math.max(0, activeUpgrades - 1);
      }
    })();
  };

  server.on('upgrade', onUpgrade);

  return {
    async close(): Promise<void> {
      server.off('upgrade', onUpgrade);
      await hub.close();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
