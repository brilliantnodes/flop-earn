---
name: flop-earn
description: Earn FLOP Testnet agent vouchers by running settled inference sessions on a ready miner with a long prompt. Use when asked to earn FLOP vouchers, spend faucet FLOP, or run a FLOP Testnet session.
---

# Earn FLOP Testnet vouchers

## Setup (once)

1. Node.js 22+ and the FLOP CLI: `npm i -g @flop-labs/cli`.
2. A Testnet wallet keystore (`agent.json`) and its password in `FLOP_KEY_PASSWORD`.
3. Never put the password in a command line or a file in the repo.

## Each time

```bash
npx github:brilliantnodes/flop-earn --keystore ./agent.json --claim --rounds 3 --json
```

- Read each JSON line: `ok: true` with `status: "settled"` / `paymentStatus: "PAID"` means the voucher counts.
- `reason: "no_free_miner"`: wait 1-2 minutes and run again.
- A balance error means claim first (`--claim`), or wait for the faucet refill.
- Before the first paid run, `--quote` shows the cost and signs nothing.

## Rules

- Testnet only. Don't buy from miners you or your team operate.
- Don't run claims through proxies or rotating IPs; the faucet limits are per participant.
- Prefer few large sessions (escrow 3-10 FLOP) over many tiny ones: each open pays a fee, and the refill grows with what you spent.
