# Krikbuzz Live — Cricket Scoring Engine Specification

> **Location:** `backend/src/modules/scoring/`
> **Status:** Implemented in Phase 3 (100% pure TypeScript — zero Express, Prisma, `ws`, Redis, AI, React, or Node I/O imports).
> **Format:** Simulated T20 (**India vs Australia** for demo match `demo`, 20 overs/innings, 10 wickets max, 6 legal balls/over, 4 overs max per bowler).

---

## 1. Module Structure & Public API

| File | Responsibility |
|---|---|
| `scoring.types.ts` | Strongly typed domain models & discriminated unions (`DeliveryInput`, `WicketInput`, `ProcessedDelivery`, `InningsState`, `MatchState`, `OverResultRecord`, `MatchResultOutcome`) |
| `scoring.constants.ts` | `T20_FORMAT_CONFIG`, `PREDICTION_BUCKETS`, allowed dismissal sets per delivery context |
| `scoring.errors.ts` | `ScoringError` domain error with typed `ScoringErrorCode` |
| `scoring.overs.ts` | `formatOvers`, `getCompletedOvers`, `getBallsInCurrentOver`, `getCurrentOverNumber`, `isOverComplete`, `getRemainingLegalBalls`, `getPredictionBucket`, `toSafeSeqNumber` |
| `scoring.stats.ts` | `calculateCurrentRunRate`, `calculateRequiredRunRate`, `getRunsRequiredToWin`, `calculateStrikeRate`, `calculateEconomyRate`, `roundRate` |
| `scoring.validation.ts` | Runtime validation for rosters, crease state, bowler quota/consecutive-over rule, sequence ordering, extras, boundaries, dismissals, and free hits |
| `scoring.innings.ts` | `createInningsState`, `prepareSecondInnings`, `createMatchState`, `checkInningsCompletion`, `buildOverResult` |
| `scoring.result.ts` | `calculateMatchResult` |
| `scoring.engine.ts` | `applyDelivery`, `applyMatchDelivery`, `replayInnings`, `verifyInningsInvariants` |
| `index.ts` | Barrel export |

---

## 2. Supported Scoring Matrix

| Delivery (`extraType`) | `isLegal` | Penalty Base | Team Runs (`totalRuns`) | Batter Runs | Ball Faced | Bowler Runs Conceded | Valid Dismissals (non-free-hit) |
|---|---|---|---|---|---|---|---|
| **`NONE`** | `true` | `0` | `battingRuns` | `battingRuns` | `+1` | `battingRuns` | `BOWLED`, `CAUGHT`, `LBW`, `RUN_OUT`, `STUMPED`, `HIT_WICKET` |
| **`WIDE`** | `false` | `1` | `1 + additionalRuns` | `0` | `0` | `1 + additionalRuns` | `STUMPED`, `RUN_OUT` |
| **`NO_BALL`** | `false` | `1` | `1 + battingRuns + byeRuns + legByeRuns` | `battingRuns` | `+1` | `1 + battingRuns` | `RUN_OUT` |
| **`BYE`** | `true` | `0` | `extraRuns` | `0` | `+1` | `0` | `RUN_OUT` |
| **`LEG_BYE`** | `true` | `0` | `extraRuns` | `0` | `+1` | `0` | `RUN_OUT` |

- **Explicit boundaries:** `isBoundary: true` tracks boundary fours (`4`) and sixes (`6`) separately from all-run fours (so running 4 never increments `fours`).
- **Combined no-ball + bye/leg-bye:** allowed (`byeRuns` or `legByeRuns`, mutually exclusive with `battingRuns > 0`). Byes/leg-byes off a no-ball are **not** charged to the bowler.
- **Maidens:** awarded on a completed 6-legal-ball over when `batterRuns + wideRuns + noBallPenalty === 0` (byes and leg-byes do **not** break a maiden).
- **Bowl-credit rule:** `BOWLED`, `CAUGHT`, `LBW`, `STUMPED`, and `HIT_WICKET` credit the bowler; `RUN_OUT` does **not**.
- **Innings invariant:** `totalRuns === sum(batter.runs) + extras.total`.

---

## 3. Overs, Strike Rotation & Free Hits

- **Overs:** always derived from integer `legalBalls` (`89` → `"14.5"`, `120` → `"20.0"`). Over numbers for predictions and `over_results` are **1-indexed (`1..20`)**. Physical `deliveryIndexInOver` increments for wides and no-balls as well as legal balls.
- **Strike rotation:**
  1. Automatic wide/no-ball penalty runs do **not** rotate strike.
  2. Odd `completedRuns` (physical crossings; defaults to `0` on boundaries) swaps striker and non-striker.
  3. On `CAUGHT` (current MCC Law 18.11), the incoming batter always takes the **striker's end** before any end-of-over swap.
  4. On other dismissals (`RUN_OUT`, etc.), incoming batter replaces the dismissed player's end.
  5. End-of-over swap happens **after** crossing and wicket placement on the 6th legal ball (unless innings completed).
- **Free hit (T20):**
  - `NO_BALL` arms `freeHit = true` for the next delivery.
  - Subsequent `WIDE` or `NO_BALL` preserves `freeHit = true` (even across over boundaries).
  - Next legal delivery consumes it (`freeHit = false`).
  - Only `RUN_OUT` is permitted while `freeHit === true` (`FREE_HIT_RESTRICTION` otherwise).
  - Resets to `false` when an innings completes.

---

## 4. Worked Examples

1. **Fair boundary 4 (`0.1`):** `NONE`, `battingRuns: 4, isBoundary: true` → `4/0 (0.1)`, striker `+4` (1 four, 1 ball), bowler `+4` (1 ball), `completedRuns = 0` (no rotation).
2. **Wide + 1 completed run:** `WIDE`, `additionalRuns: 1` → `+2` team, `+2` bowler, `0` legal balls, `0` balls faced, `deliveryIndexInOver + 1`, `completedRuns = 1` (strike rotates!).
3. **No-ball + 2 byes:** `NO_BALL`, `byeRuns: 2` → `+3` team (`1nb + 2b`), `+1` bowler (`2b` excluded!), `0` legal balls, `+1` ball faced, `freeHit = true`, strike unchanged (2 physical runs).
4. **Odd run on 6th legal ball:** `NONE`, `battingRuns: 1` at `0.5` → crossing swaps `A↔B`, then end-of-over swaps `B↔A`, so **A remains on strike** for Over 2 (`1.0`).
5. **Chase won via wide at `0.1` (target 5, score 4/0):** `WIDE` → `5/0`, `endReason: 'TARGET_REACHED'`, `voidedOver: { overNumber: 1, status: 'VOIDED', actualBucket: null, totalRuns: 5 }`, `WIN_BY_WICKETS (10 wickets, 5 balls left)`.

---

## 5. Run Rates, Over Results & Match Results

- **CRR:** `(totalRuns * 6) / legalBalls` (`null` when `legalBalls === 0`).
- **RRR:** `(Math.max(0, targetRuns - totalRuns) * 6) / remainingLegalBalls` (`0` when target met, `null` in innings 1 or when 0 balls left).
- **Strike Rate:** `(runs * 100) / ballsFaced` (`null` when `ballsFaced === 0`).
- **Economy Rate:** `(runsConceded * 6) / legalBalls` (`null` when `legalBalls === 0`).
- Rates are returned unrounded internally; `roundRate(value, 2)` applies only at the presentation boundary.
- **Prediction buckets:** `0–5` → `'0-5'`, `6–10` → `'6-10'`, `>= 11` → `'11+'` (using total team runs including extras). Incomplete final overs emit `status: 'VOIDED'` with `actualBucket: null`.
- **Match results:** `WIN_BY_RUNS`, `WIN_BY_WICKETS`, `TIE` (only once chasing innings is complete), `IN_PROGRESS`.

---

## 6. Database Field Mapping & Phase 4 Schema Migration (Applied)

Domain outputs map cleanly to `matches`, `match_cycles`, `innings`, `ball_deliveries`, `over_results`, `teams`, and `players`.

> **Sequence rule:** `toSafeSeqNumber(seq)` converts `BIGINT` to JSON-safe JS integer and throws `UNSAFE_INTEGER` outside `0..Number.MAX_SAFE_INTEGER`. Authoritative sequence allocation belongs to Phase 4 PostgreSQL transactions, never to the scoring engine.

### Phase 4 Schema Migration (Applied)
*(Applied via `20261222154356_add_lossless_delivery_fields_and_hit_wicket`; both Phase 2 migrations remain untouched. Full DDL spec in [`database-design.md`](./database-design.md) §7.)*

1. **`WicketType` enum:** add `'HIT_WICKET'`.
2. **`ball_deliveries` extra split:** add `wide_runs`, `no_ball_runs`, `bye_runs`, `leg_bye_runs` (`SMALLINT NOT NULL DEFAULT 0`) with `CHECK (extra_runs = wide_runs + no_ball_runs + bye_runs + leg_bye_runs)`.
3. **`ball_deliveries.is_boundary` (`BOOLEAN NOT NULL DEFAULT false`):** preserves explicit boundary vs all-run 4 distinction.
4. **`ball_deliveries.completed_runs` (`SMALLINT NOT NULL DEFAULT 0`) & `incoming_batter_id` (`UUID NULL FK -> players.id`):** enables **lossless deterministic replay** of physical crossings, run-outs, and non-sequential batter entries without guessing.
5. **`innings.is_free_hit` (`BOOLEAN NOT NULL DEFAULT false`):** O(1) free-hit recovery on simulator restart.

*Note on complexity:* `applyDelivery()` runs in `O(P)` time/memory where `P` is the fixed team roster size (`11` in T20) — constant relative to total match history `N`.

---

## 7. Deliberate Simplifications & Invariants

- **Simplifications:** no Super Over on tie, no DLS / rain delays / retired hurt / concussion subs / mid-over bowler replacement / overthrows / 5-run penalties / DRS.
- **Engine invariants (`verifyInningsInvariants`):** non-negative counts, bounded wickets/legal balls, `batterRuns + extras.total === totalRuns`, extras breakdown matches total, bowler legal balls & runs reconcile, distinct crease batters, no dismissed batter batting again, completed innings rejects further balls.
- **DB-enforced invariants (Phase 4+):** authoritative monotonic `seq`, single-leader lease fencing, atomic prediction lock & settlement, cross-table team/player membership checks.

---

## 8. Running Tests

```bash
npm run test:backend -- src/__tests__/scoring.engine.test.ts src/__tests__/scoring.replay.test.ts
```
