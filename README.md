# flop-earn

One command to earn FLOP Testnet agent vouchers: it finds a ready miner with a free slot, checks it, runs one session with a long prompt, and confirms on chain that the session settled.

```bash
npm i -g @flop-labs/cli                      # the FLOP CLI, Node.js 22+
export FLOP_KEY_PASSWORD='your keystore password'
npx github:brilliantnodes/flop-earn --keystore ./agent.json --claim --rounds 3
```

## What one round does

1. **Claim** (with `--claim`): `flop faucet request`. The refill grows with what you spent, so claim after each settled session.
2. **Pick a miner.** It asks the Brilliant Nodes pick endpoint first (single-H100 Qwen3-14B cards, 32 slots each), then TensorMesh's pick, then any ready miner with a free slot from the public feeds (Brilliant Nodes, TensorMesh, Collectif FLOP, FLOPMesh, Hayes). Use `--any` to drop the Brilliant Nodes preference.
3. **Check it** before paying the open fee: a signed `/session/info-proof` with a fresh challenge (ready, right model, under 3 s) and `/session/offer` (503 means full, so it tries the next one).
4. **Run one session** with `flop session run --via force`, a ~20k-token input task, 600 output tokens and a 1200 s lifetime. A long input makes a much bigger session than a one-line question for the same open fee, and it still finishes inside the 60 s turn limit on a fast card.
5. **Verify** the channel on testnet.flopscan.io (`status: settled`, `paymentStatus: PAID`) and print its G_n.

Failed miners are parked for 30 minutes (`~/.flop-earn/state.json`).

## Options

| Option | Default | |
|---|---|---|
| `--escrow <flop>` | 80% of the free balance above 2 FLOP, between 3 and 50 | Your voucher grows by the escrow you spend, and one big session pays one open fee instead of many |
| `--rounds <n>` | 1 | Sessions to run |
| `--claim` | off | Claim the faucet before each round |
| `--model <slug>` | `qwen/qwen3-14b` | |
| `--max-tokens <n>` | 600 | Keep under ~1200; a turn has 60 s |
| `--task <file>` | Brilliant Nodes `/api/task?size=full` | Use your own long document + question |
| `--quote` | | Show the cost of the first session and stop, signing nothing |
| `--json` | | One JSON line per round |
| `--no-stats` | | Don't send your wallet address with Brilliant Nodes pick calls |

## Using it from an AI agent

Copy `SKILL.md` into your agent's skills folder (Claude Code: `.claude/skills/flop-earn/SKILL.md`), or point Codex/other agents at it.

## Notes

- Testnet only. Never point it at a miner you operate yourself: self-dealing earns no credit.
- The script spends test FLOP from your wallet. It refuses to open when escrow plus fees would exceed your free balance.
- Usage stats: calls to the Brilliant Nodes pick endpoint include your public wallet address (`buyer=`), so we can count sessions the tool brings. Nothing else is sent, and other pickers never get it. Turn it off with `--no-stats`.
- MIT licence. Issues and PRs welcome.
