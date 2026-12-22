# Krikbuzz Live — Cricket Scoring Engine Specification

> **Location:** `backend/src/modules/scoring/`
> **Constraint:** 100% pure TypeScript — zero imports from Express, Prisma, `ws`, or Node I/O. Deterministic and exhaustively unit-tested with Vitest.

---

## 1. Match Format & Representation

- **Demo format:** T20 — **20 overs/innings** (`maxOvers = 20`), **10 wickets max** (`maxWickets = 10`), **6 legal balls/over**.
- **Over numbering conventions:**
  - **Overs in API & DB (`overNumber`):** 1-indexed (`1..20`). Over `1` contains legal balls `1..6`; Over `2` contains legal balls `7..12`.
  - **Display overs string (`formatOvers(legalBalls)`):** standard cricket notation `completedOvers.ballsInCurrentOver`:
    - `0` legal balls → `"0.0"`
    - `1` legal ball → `"0.1"`
    - `6` legal balls → `"1.0"`
    - `11` legal balls → `"1.5"`
    - `120` legal balls → `"20.0"`
  - Never perform floating-point arithmetic on `"1.5"`! All math uses integer `legalBalls`.

---

## 2. Delivery Input Schema & Supported Extras

Each delivery input (`DeliveryEvent`) carries:
- `extraType`: `'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE'`
- `battingRuns`: integer `0..6` (runs scored off the bat)
- `extraRuns`: integer `>= 0` (additional extra runs beyond the base penalty)
- `wicket`: optional `{ type: 'BOWLED' | 'CAUGHT' | 'LBW' | 'RUN_OUT' | 'STUMPED', dismissedRole: 'STRIKER' | 'NON_STRIKER' }`

### Scoring Matrix per Delivery

| Delivery Type | `isLegal` | Penalty Base | Runs to Team (`totalRuns`) | Runs to Batter | Balls Faced (Batter) | Runs Conceded (Bowler) | Legal Balls (Bowler & Innings) | Valid Dismissals |
|---|---|---|---|---|---|---|---|---|
| **Fair delivery** (`NONE`) | `true` | `0` | `battingRuns` | `battingRuns` | `+1` | `battingRuns` | `+1` | Bowled, Caught, LBW, Stumped, Run Out |
| **Wide** (`WIDE`) | `false` | `1` | `1 + extraRuns` | `0` | `0` | `1 + extraRuns` | `0` | Stumped, Run Out |
| **No-Ball** (`NO_BALL`) | `false` | `1` | `1 + battingRuns + extraRuns` | `battingRuns` | `+1` | `1 + battingRuns` | `0` | Run Out |
| **Bye** (`BYE`) | `true` | `0` | `extraRuns` | `0` | `+1` | `0` | `+1` | Run Out |
| **Leg-Bye** (`LEG_BYE`) | `true` | `0` | `extraRuns` | `0` | `+1` | `0` | `+1` | Run Out |

> **Cricket accuracy check:**
> - Wides and no-balls do **not** increment `legalBalls` (so the over stays at e.g. `1.2` until a fair delivery is bowled).
> - Byes and leg-byes **do** increment `legalBalls`, count as a ball faced by the batter, and are **not** charged to the bowler's runs conceded.
> - On a no-ball, runs scored off the bat count toward both the batter and the bowler; the 1-run penalty counts toward the team and the bowler (not the batter). Extra bye/leg-bye runs off a no-ball are tracked in `extraRuns` and not charged to the batter.
> - Total extras = `wides + noBalls + byes + legByes`.

---

## 3. Wickets & Batting Order

- Max `10` wickets per innings.
- When a wicket falls:
  - `wickets += 1`.
  - Dismissed player (`STRIKER` or `NON_STRIKER`) is marked `OUT` with dismissal type and bowler credit (`BOWLED`, `CAUGHT`, `LBW`, `STUMPED` credit the bowler; `RUN_OUT` does **not** credit the bowler).
  - If `wickets < 10`, the next unused batter in `battingOrder` (`1..11`) replaces the dismissed player at the crease (their end).
  - If `wickets === 10`, the innings ends immediately (no next batter needed).

---

## 4. Strike Rotation Rules

1. **Running rotation (during delivery):**
   - For `NONE`: swap striker/non-striker if `battingRuns % 2 === 1`.
   - For `WIDE`: swap if `extraRuns % 2 === 1` (e.g., wide + 1 run run → swap).
   - For `NO_BALL`: swap if `(battingRuns + extraRuns) % 2 === 1`.
   - For `BYE` / `LEG_BYE`: swap if `extraRuns % 2 === 1`.
2. **End-of-over rotation:**
   - When the delivery is **legal** and `legalBalls % 6 === 0` (and innings is not complete): swap striker and non-striker **after** applying running rotation.
   - Example: batter hits a `1` on ball `0.6` → running swap puts them at non-striker → end-of-over swap puts them back on strike for `1.1`!
3. **Bowler rotation (in simulator):**
   - Pick an eligible bowler (`canBowl = true`) different from `previousBowlerId` who has bowled `< 4` overs (T20 max quota per bowler).

---

## 5. Run Rates & Statistics

### Current Run Rate (CRR)
- If `legalBalls === 0`: `0.00` (avoid division by zero).
- Otherwise: `(totalRuns * 6) / legalBalls`, rounded to 2 decimal places (`Number(val.toFixed(2))`).

### Required Run Rate (RRR) — Innings 2 Only
- `runsRemaining = Math.max(0, targetRuns - totalRuns)`
- `ballsRemaining = maxOvers * 6 - legalBalls`
- If `inningsNumber !== 2` or `targetRuns === null`: `null`.
- If `runsRemaining === 0`: `0.00` (target achieved).
- If `ballsRemaining === 0` and `runsRemaining > 0`: `null` (innings ended).
- Otherwise: `(runsRemaining * 6) / ballsRemaining`, rounded to 2 decimal places.

### Batting Statistics (per batter)
- `runs` (`SUM(batting_runs)`)
- `balls` (count of deliveries where `extraType !== 'WIDE'`)
- `fours` (count where `batting_runs === 4`)
- `sixes` (count where `batting_runs === 6`)
- `strikeRate`: `balls === 0 ? 0 : (runs * 100) / balls` (2 decimal places)
- `status`: `'NOT_OUT' | 'OUT' | 'YET_TO_BAT'` + dismissal summary string

### Bowling Statistics (per bowler)
- `legalBalls` → formatted `overs` (`"3.2"`)
- `maidens`: count of **completed** overs (6 legal balls) bowled by that bowler where `batting_runs + wides + no_balls === 0` (byes/leg-byes don't break a maiden!)
- `runsConceded`: `SUM(batting_runs)` + `wides` + `no_balls` (excludes byes/leg-byes)
- `wickets`: count of wickets where `wicket_type !== 'RUN_OUT'`
- `economy`: `legalBalls === 0 ? 0 : (runsConceded * 6) / legalBalls` (2 decimal places)

---

## 6. Over, Innings & Match Completion

- **Over completed:** occurs when `isLegal === true && legalBalls % 6 === 0`. Returns `{ completedOverNumber, overTotalRuns, actualBucket }` for `over_results` and prediction settlement.
  - Bucket mapping: `0–5` → `'0-5'`, `6–10` → `'6-10'`, `>= 11` → `'11+'`.
- **Innings completed** when ANY holds:
  1. `wickets === maxWickets` (10) — all out
  2. `legalBalls === maxOvers * 6` (120) — overs completed
  3. `inningsNumber === 2 && totalRuns >= targetRuns` — chase completed!
- **Partial final over:** if innings ends with `legalBalls % 6 !== 0`, emit `voidedOverNumber = Math.floor(legalBalls / 6) + 1` so pending predictions for that incomplete over are marked `VOIDED` (0 points).
- **Match result (upon Innings 2 completion):**
  - If `innings2.totalRuns >= innings1.totalRuns + 1`: **Team B won by `(10 - innings2.wickets)` wickets** (`(ballsRemaining) balls left`).
  - Else if `innings2.totalRuns < innings1.totalRuns`: **Team A won by `(innings1.totalRuns - innings2.totalRuns)` runs**.
  - Else (`innings2.totalRuns === innings1.totalRuns`): **Match Tied**.

---

## 7. Documented Simplifications

To keep the scoring engine clean, minimal, and maintainable without unnecessary complexity:
1. **No Super Over on tie** — match records `Match Tied` and rolls cleanly into the next cycle.
2. **No Free Hit after no-ball** — no-ball still adds the 1-run penalty, keeps the ball illegal, credits bat runs, and disallows non-run-out dismissals; free-hit state across subsequent balls is omitted.
3. **No Retired Hurt / Concussion Sub / DLS / Rain delays** — simulated T20 plays to natural completion.
4. **No Overthrows / Penalty 5-runs / Dead Ball / Hit Wicket / Obstructing the Field** — dismissal set covers the 5 common types (`BOWLED`, `CAUGHT`, `LBW`, `RUN_OUT`, `STUMPED`).
5. **Run-out batter crossing simplified** — on a run-out, incoming batter takes the dismissed player's end (modern ICC rule simplified for simulation clarity).
6. **Toss / XI selection** — simulator uses the seeded 11-player squads for Team A & Team B and alternates who bats first each cycle (or randomizes deterministically).
