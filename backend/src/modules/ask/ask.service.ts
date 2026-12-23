import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import { AiProviderError } from '../ai/index.js';
import { formatGroundedAnswer, REFUSAL_MESSAGE } from './ask.grounding.js';
import type { AskIntentClassifier } from './ask.intent.js';
import { loadAskSnapshot } from './ask.statistics.js';
import type { AskResponse } from './ask.types.js';
import { isPromptInjectionAttempt } from './ask.validation.js';

export interface AskService {
  answerQuestion(matchId: string, question: string): Promise<AskResponse>;
}

/**
 * Grounded "Ask the Match" orchestration service:
 * 1. Verifies match exists (`404` before spending AI quota).
 * 2. Refuses obvious prompt-injection / secret-exfiltration attempts deterministically.
 * 3. Classifies question via allowlisted LLM intent schema OUTSIDE any DB transaction.
 * 4. Opens a short `REPEATABLE READ READ ONLY` PostgreSQL snapshot transaction so all stats
 *    referenced in the answer belong to the exact same committed delivery state.
 * 5. Formats numbers deterministically from the snapshot (zero hallucinated stats).
 */
export function createAskService(
  prisma: PrismaClient,
  classifier: AskIntentClassifier,
): AskService {
  return {
    async answerQuestion(matchId: string, question: string): Promise<AskResponse> {
      const match = await prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true, lastSeq: true },
      });
      if (!match) {
        throw new AppError(404, `Match "${matchId}" was not found`, 'MATCH_NOT_FOUND');
      }

      if (isPromptInjectionAttempt(question)) {
        return {
          answer: REFUSAL_MESSAGE,
          grounded: false,
          intent: 'UNSUPPORTED',
          snapshot: {
            matchId,
            cycleNumber: 0,
            innings: null,
            lastSeq: Number(match.lastSeq),
            overs: null,
            score: null,
          },
        };
      }

      // Stage 1: Classify intent OUTSIDE any DB transaction or lock.
      let classified;
      try {
        classified = await classifier.classify(question);
      } catch (err) {
        if (err instanceof AiProviderError) {
          console.warn(
            `[ask] provider=${err.provider ?? 'unknown'} code=${err.code} status=${err.statusCode ?? 'none'} detail=${err.safeDetail ?? 'none'}`,
          );
          if (err.code === 'AI_RATE_LIMITED') {
            throw new AppError(
              429,
              'Ask the Match is temporarily busy. Please try again shortly.',
              'ASK_RATE_LIMITED',
            );
          }
        }
        throw new AppError(
          503,
          'Ask the Match is temporarily unavailable. Please try again shortly.',
          'ASK_UNAVAILABLE',
        );
      }

      // Stage 2: Read a single consistent REPEATABLE READ snapshot.
      const reader = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
          return loadAskSnapshot(tx, matchId, classified.inningsNumber);
        },
        { maxWait: 5_000, timeout: 5_000 },
      );

      if (!reader) {
        throw new AppError(404, `Match "${matchId}" was not found`, 'MATCH_NOT_FOUND');
      }

      const { answer, grounded } = formatGroundedAnswer(classified, reader);
      const score = reader.getMatchScore();

      return {
        answer,
        grounded,
        intent: classified.intent,
        snapshot: {
          matchId: reader.context.matchId,
          cycleNumber: reader.context.activeCycle.cycleNumber,
          innings: score?.inningsNumber ?? null,
          lastSeq: reader.context.lastSeq,
          overs: score?.overs ?? null,
          score: score ? `${score.runs}/${score.wickets}` : null,
        },
      };
    },
  };
}
