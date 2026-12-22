import {
  validateAndNormalizeDelivery,
  type DeliveryInput,
  type InningsState,
  type WicketInput,
} from '../scoring/index.js';
import { DELIVERY_WEIGHTS } from './simulator.config.js';
import { selectBowlerId, selectIncomingBatterId } from './simulator.selection.js';

export interface GeneratedDelivery {
  input: DeliveryInput;
  completedRuns: number;
  incomingBatterId: string | null;
}

/**
 * Generates a realistic, rule-valid DeliveryInput for the Phase 3 scoring engine.
 * Supports injectable `random()` for deterministic automated tests.
 * Validates the generated input through the scoring engine itself — never bypasses rules.
 */
export function generateNextDelivery(
  state: InningsState,
  random: () => number = Math.random,
): GeneratedDelivery {
  const bowlerId = selectBowlerId(state, random);
  const runsNeeded =
    state.inningsNumber === 2 && state.targetRuns !== null
      ? Math.max(1, state.targetRuns - state.totalRuns)
      : Number.POSITIVE_INFINITY;
  const oneRunWins = runsNeeded === 1;

  const r = random();
  let acc = 0;
  const pick = (w: number) => {
    acc += w;
    return r < acc;
  };

  let input: DeliveryInput;

  if (pick(DELIVERY_WEIGHTS.dot)) {
    input = { extraType: 'NONE', bowlerId, battingRuns: 0 };
  } else if (pick(DELIVERY_WEIGHTS.single)) {
    input = { extraType: 'NONE', bowlerId, battingRuns: 1 };
  } else if (pick(DELIVERY_WEIGHTS.double)) {
    input = { extraType: 'NONE', bowlerId, battingRuns: 2 };
  } else if (pick(DELIVERY_WEIGHTS.triple)) {
    input = { extraType: 'NONE', bowlerId, battingRuns: 3 };
  } else if (pick(DELIVERY_WEIGHTS.four)) {
    input = { extraType: 'NONE', bowlerId, battingRuns: 4, isBoundary: true };
  } else if (pick(DELIVERY_WEIGHTS.six)) {
    input = { extraType: 'NONE', bowlerId, battingRuns: 6, isBoundary: true };
  } else if (pick(DELIVERY_WEIGHTS.wide)) {
    // MCC Law 16.6: when 1 run wins, emit only the automatic wide penalty (0 additionalRuns).
    const additionalRuns = oneRunWins ? 0 : random() < 0.15 ? 1 : 0;
    input = { extraType: 'WIDE', bowlerId, additionalRuns };
  } else if (pick(DELIVERY_WEIGHTS.noBall)) {
    if (oneRunWins) {
      input = { extraType: 'NO_BALL', bowlerId };
    } else {
      const nbRoll = random();
      if (nbRoll < 0.15) {
        input = { extraType: 'NO_BALL', bowlerId, byeRuns: 1 };
      } else if (nbRoll < 0.30) {
        input = { extraType: 'NO_BALL', bowlerId, legByeRuns: 1 };
      } else if (nbRoll < 0.55) {
        input = { extraType: 'NO_BALL', bowlerId, battingRuns: 4, isBoundary: true };
      } else if (nbRoll < 0.80) {
        input = { extraType: 'NO_BALL', bowlerId, battingRuns: 1 };
      } else {
        input = { extraType: 'NO_BALL', bowlerId };
      }
    }
  } else if (pick(DELIVERY_WEIGHTS.bye)) {
    input = { extraType: 'BYE', bowlerId, extraRuns: oneRunWins ? 1 : random() < 0.25 ? 2 : 1 };
  } else if (pick(DELIVERY_WEIGHTS.legBye)) {
    input = { extraType: 'LEG_BYE', bowlerId, extraRuns: oneRunWins ? 1 : random() < 0.25 ? 2 : 1 };
  } else {
    // Wicket branch (respects free-hit restrictions and avoids wickets when 1 run wins on extras).
    const incomingBatterId =
      state.wickets + 1 < state.config.maxWickets ? selectIncomingBatterId(state) : null;

    if (state.freeHit) {
      // On a free hit, only RUN_OUT is legal; keep it simple with 0 batting runs (never winning run).
      const wicket: WicketInput = {
        type: 'RUN_OUT',
        dismissedRole: random() < 0.5 ? 'STRIKER' : 'NON_STRIKER',
      };
      input = {
        extraType: 'NONE',
        bowlerId,
        battingRuns: 0,
        wicket,
        incomingBatterId: incomingBatterId ?? undefined,
      };
    } else {
      const wRoll = random();
      let wicket: WicketInput;
      if (wRoll < 0.35) {
        wicket = { type: 'CAUGHT', dismissedRole: 'STRIKER' };
      } else if (wRoll < 0.60) {
        wicket = { type: 'BOWLED', dismissedRole: 'STRIKER' };
      } else if (wRoll < 0.75) {
        wicket = { type: 'LBW', dismissedRole: 'STRIKER' };
      } else if (wRoll < 0.85) {
        wicket = { type: 'STUMPED', dismissedRole: 'STRIKER' };
      } else if (wRoll < 0.90) {
        wicket = { type: 'HIT_WICKET', dismissedRole: 'STRIKER' };
      } else {
        wicket = {
          type: 'RUN_OUT',
          dismissedRole: random() < 0.6 ? 'STRIKER' : 'NON_STRIKER',
        };
      }
      input = {
        extraType: 'NONE',
        bowlerId,
        battingRuns: 0,
        wicket,
        incomingBatterId: incomingBatterId ?? undefined,
      };
    }
  }

  // Validate using the authoritative Phase 3 scoring engine before returning.
  const normalized = validateAndNormalizeDelivery(state, input);
  const incomingBatterId =
    input.wicket &&
    state.wickets + 1 < state.config.maxWickets &&
    !(state.inningsNumber === 2 && state.targetRuns !== null && state.totalRuns + normalized.totalRuns >= state.targetRuns)
      ? (input.incomingBatterId ?? null)
      : null;

  return {
    input,
    completedRuns: normalized.completedRuns,
    incomingBatterId,
  };
}
