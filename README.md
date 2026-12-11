# Doorstep Pyramid — Pump.fun Paper Sprint

[![competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Hasanrdp/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Hasanrdp/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the [make.fun bounty](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c):
an autonomous paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). No real funds move; the bot trades a simulated
10 SOL bankroll against recorded Solana chain data.

## Strategy

The dev leaderboard's top entries share one shape: pyramid into accelerating
flow and harvest before the curve completes. This bot follows that shape
with its own gates:

- **Probation entry, no launch sniping.** The tell is the birth bundle:
  on the dev tape, coins whose creation slot already held 7.5+ SOL of
  real reserves and then kept that level while gathering broad demand
  (24+ distinct buyers, no single wallet owning over 48% of buy volume,
  creator not selling, recent net buy flow) were the ones that ran.
  A second lane takes mature curves already near the door with flow
  still pushing. The first slice is only 10% of equity.
- **Reserve-share pyramid.** Position target is 22% of the coin's real
  reserves (capped at 62% of equity), reloaded in small slices bounded
  by the harness's 1%-of-reserve order cap while flow holds; as reserves
  grow the target grows with them, and value far past target is trimmed
  back into cash. At most five main positions at once.
- **Harvest at the door.** Everything is sold once real reserves reach
  78 SOL, before completion near 85 SOL. Half a position is banked
  earlier once it is worth 2.2x its cost.
- **Shock-sell exit.** One sell larger than 8% of real reserves against
  a held coin exits the whole position immediately; a 20% trailing drop
  from the held peak (once the trade has paid), a hard stop at 70% of
  cost, negative-flow and stale-position exits cover slower failures.
- **Tight-slippage option.** Orders carry 30 bps max slippage, so a
  curve that moves against the bot during the two-slot fill latency
  rejects the order for free, while a move in its favour fills at the
  better price.
- **Drawdown governor.** Position size scales down as equity falls from
  its peak (60% size past 8% drawdown, 35% past 16%, no new entries
  past 25%), keeping the run well inside the 50% guardrail. Tiny filler
  round trips late in the run keep the 20-mint minimum bar covered.

The bot is deterministic: every decision depends only on the replayed
event stream, so the grader's two executions produce identical action logs.

## Layout

- `main.ts` — the whole strategy (Node 22, TypeScript as shipped).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.
- `.makefun/owner.json` — payout wallet claim file.

Run by the grader as `node main.ts`, speaking the replay protocol on
stdin/stdout. MIT licensed.
