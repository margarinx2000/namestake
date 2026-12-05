# NameStake — Design

One line: a host who is about to name something posts their real
shortlist of names; the crowd stakes SOL on which name the host will
pick; the host reveals the pick and the winners split the losers'
stakes. The host is the resolver. There is no oracle.

Program ID (devnet, not yet deployed — Day 2):
`9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY`
Keypair: `~/workspace/solana-hackathon/build/keys/namestake-program.json`
(mode 600).

## Accounts

All money lives **inside the Market account itself** (a program-owned
PDA), stacked on top of its rent-exempt reserve. Payouts are direct
lamport moves out of that account. The accounting fields below
guarantee payouts never touch the rent reserve: total payouts across
every path sum to exactly (stakes + bond), which is exactly the
non-rent balance.

**Market** — PDA, seeds `["market", host, market_id (u64 LE)]`.
One host can run many markets (distinct `market_id`s).

| Field | Meaning |
|---|---|
| `host` | Creator and resolver. Only key that can reveal or take the fee. |
| `market_id` | Host-chosen id, part of the PDA seeds. |
| `commitment` | SHA-256 of the canonical shortlist (see below). |
| `options` | The 2-8 display labels (each 1-32 bytes). Stored so any UI can render the market without trusting the host. |
| `fee_bps` | Host fee in basis points, capped at 1000 (10%). Applies to the losers' pool only. |
| `reveal_deadline` | Longstop, unix seconds. Boundary rules below. |
| `bond_lamports` | Host bond, forfeited to stakers if the host never reveals. Must be > 0. |
| `total_pool` | Sum of all stakes. |
| `option_totals[8]` | Sum of stakes per option index. |
| `status` | 0 = Open, 1 = Revealed, 2 = Expired. |
| `winning_option` | Set at reveal (255 = none yet). |
| `fee_amount` | Fixed at reveal: `floor(losers_pool * fee_bps / 10_000)`; 0 if the winning option has no backers. |
| `winners_claimed_stake`, `winnings_paid` | Settlement progress for the winner-claim rounding scheme. |
| `refunded_stake`, `bond_paid` | Refund progress for the bond-split rounding scheme. |
| `host_settled` | Host has taken fee + bond (or the zero-stake bond return). |

**Position** — PDA, seeds `["position", market, staker]`. One per
staker per market. `amounts[8]` is the stake per option (a wallet may
back several options), `total` their sum, `claimed` / `refunded` are
the double-claim guards for the two payout paths.

## The commitment

Canonical shortlist encoding: for each option, in order, a u32
little-endian byte-length prefix followed by the option's UTF-8 bytes.
The commitment is the SHA-256 of the concatenation.

`create_market` **verifies** `hash(labels) == commitment` at creation,
so the displayed list is bound to the commitment from day one (a host
cannot post one list and commit to another). `reveal` re-presents the
full shortlist and the program verifies the hash again before
accepting the pick. The list itself is public — the crowd must see
the names to stake on them — the commitment exists to make the list
tamper-evident and the reveal self-proving, not to hide it.

## Instructions and rules

- **create_market** — validates 2-8 non-empty labels (<= 32 bytes),
  fee <= 1000 bps, deadline in the future, bond > 0, commitment match.
  Moves the bond from the host into the market account.
- **stake(option_index, amount)** — Open markets only, strictly
  before the deadline, amount > 0. The **host cannot stake** in their
  own market (key check against `market.host`). Stakes accumulate in
  the staker's Position and in the market totals.
- **reveal(options, winning_index)** — host only, market Open, at or
  before the deadline. Verifies the shortlist hash, records the
  winner, fixes `fee_amount`.
- **claim** — after a reveal; see payout formula. One claim per
  Position, ever.
- **expire** — permissionless; flips an Open market to Expired once
  the deadline has passed. Optional: `claim_refund` performs the same
  transition itself.
- **claim_refund** — after expiry (no reveal); see refund rules.
- **claim_host** — after a reveal: fee + bond. After an expiry with
  **zero stakes**: bond only (there is nobody to forfeit it to). In
  every other state it fails — after a no-reveal expiry with stakes
  present, the bond belongs to the stakers.

## Payout formula (revealed market)

Let `W` = total stakes on the winning option, `L` = total stakes on
all other options (the losers' pool), `F` = `fee_amount`.

- The fee is charged **only on the losers' pool**: `F = floor(L *
  fee_bps / 10_000)`. A winner never pays a fee on their own returned
  stake, and if everyone backed the winner (`L = 0`) the fee is 0.
- A winning staker with `s` staked on the winning option receives:
  `s + floor(s * (L - F) / W)` — their stake back in full, plus a
  pro-rata share of the net losers' pool.
- Losing stakes are not claimable (`NothingToClaim`).

## Rounding scheme

Per-claim shares use floor division, which can strand a few lamports
of rounding dust. Instead of stranding it, the **final** winner claim
(the one that makes cumulative claimed winner stake equal `W`) is
paid the exact remainder: `(L - F) - winnings_paid_so_far`. The same
scheme applies to the bond split in refunds. Consequences:

- Total winner payouts always equal `pool - F` to the lamport.
- No claim can be bricked by an earlier claim: every non-final share
  is a floor of a true pro-rata share, so the vault always holds at
  least what the remaining claims are owed.
- After all claims and the host settlement, the market account holds
  exactly its rent reserve and nothing else (asserted in tests).

## Refund rules (no reveal by the deadline)

Once `now > reveal_deadline` and the market is still Open, it is
Expired and:

- Every staker reclaims **all** their stakes in full via
  `claim_refund`, plus a share of the forfeited bond proportional to
  their stake: `floor(my_total * bond / total_pool)`, with the final
  refund taking the exact bond remainder (same rounding scheme).
- The host **cannot** reclaim the bond or any fee in this path.
- One exception: if the market received **zero stakes**, there is no
  one to forfeit the bond to, so `claim_host` returns the bond to the
  host. The bond is never simply burned or stranded while a
  rightful owner exists.

## Edge cases, decided and implemented

- **Zero-backer winner.** The host reveals an option nobody staked
  on. There is no redistribution to make, so `claim` switches to a
  full-refund mode: every staker withdraws all their stakes, the fee
  is 0, and the host still recovers the bond via `claim_host` (they
  did reveal). Nobody loses money to a name nobody picked.
- **Single staker / all stakes on the winner.** Losers' pool is 0,
  fee is 0, winners receive exactly their stakes back.
- **Deadline boundary.** Staking requires `now < deadline`; reveal
  requires `now <= deadline` (the host keeps the full final second);
  refunds require `now > deadline`. At exactly `now == deadline`:
  staking is closed, reveal still works, refunds are not yet open.
- **Double claims.** `claimed` / `refunded` flags on the Position;
  a second claim or refund fails with `AlreadyClaimed` /
  `AlreadyRefunded`. Host settlement is likewise once-only.
- **Zero-stake option in the middle of the list** contributes nothing
  and affects nothing; only a zero-stake *winning* option triggers
  the refund mode above.

## Tests

`scripts/test-namestake-litesvm.mjs` — LiteSVM integration suite
against the compiled sbpf-v1 program: **73/73 checks pass** (see the
build log entry for the scenario list). Run with:

    cd scripts && node test-namestake-litesvm.mjs

(`solana-test-validator` cannot run in this sandbox — io_uring — so
LiteSVM is the test venue, same as the Ballast build.)
