import type { BallDto } from '../matches/matches.types.js';
import type {
  ConnectedMessage,
  PublishedBallEnvelope,
  WsErrorMessage,
} from './websocket.types.js';

/**
 * Serializes a committed canonical BallDto ONCE into JSON so broadcasting to C clients
 * performs C cheap string sends instead of C JSON.stringify() passes.
 * Guards against non-safe integer sequence values or accidental type drift.
 */
export function serializeBallEnvelope(ball: BallDto): PublishedBallEnvelope {
  if (ball.type !== 'ball') {
    throw new Error(`Expected canonical ball event type="ball", received "${String(ball.type)}"`);
  }
  if (!Number.isSafeInteger(ball.seq) || ball.seq < 1) {
    throw new Error(`Ball delivery seq (${String(ball.seq)}) must be a positive safe integer`);
  }
  return {
    seq: ball.seq,
    ball,
    payload: JSON.stringify(ball),
  };
}

export function serializeConnectedMessage(msg: ConnectedMessage): string {
  return JSON.stringify(msg);
}

export function serializeErrorMessage(code: string, message: string): string {
  const payload: WsErrorMessage = { type: 'error', code, message };
  return JSON.stringify(payload);
}
