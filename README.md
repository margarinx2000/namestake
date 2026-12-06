# NameStake

**Post your shortlist. The crowd bets on what you'll pick.**

NameStake is a prediction market whose subject is a decision. A host
who is about to name something posts their real shortlist of names. A
founder naming a product, a band naming an album, parents naming a
baby. Their audience stakes SOL on which name the host will actually
pick. When the host reveals the pick, the backers of that name split
everyone else's stakes, and the host earns a small cut.

The crowd is not pricing an external fact. It is pricing a person's
taste. The host gets a paid focus group with skin in the game, and the
whole poll, shortlist, stakes and reveal, is recorded on-chain as the
receipt.

Live site (devnet): https://margarinx2000.github.io/namestake/

## How it works

- **Create.** The host posts 2 to 8 name options, a reveal deadline,
  a fee (up to 10 percent, charged only on the losers' pool) and a
  SOL bond. The shortlist is hashed and committed on-chain at
  creation, and the program checks the hash against the displayed
  labels, so the list cannot be swapped later.
- **Stake.** Anyone except the host stakes SOL on one or more names.
  One wallet may back several options. The host can never stake in
  their own market.
- **Reveal.** The host picks one name from the committed shortlist,
  on or before the deadline. The program checks the shortlist hash
  again before it accepts the pick. The fee is fixed at reveal.
- **Claim.** Backers of the chosen name get their own stake back in
  full, plus a pro-rata share of the losers' pool after the fee.
  Shares are rounded down per claim and the final claim takes the
  exact remainder, so payouts always add up to the pool minus the
  fee, to the lamport.
- **No reveal.** If the deadline passes with no reveal, every staker
  reclaims all of their stakes in full, plus a pro-rata share of the
  host's forfeited bond. The host gets nothing back.
- **A name nobody backed.** If the host picks an option with zero
  stakes, the fee is zero and every staker claims a full refund. The
  host still recovers the bond, because they did reveal.

There is no oracle. The host is the resolver, and the bond is what
keeps the host honest.

## On-chain (Solana devnet)

Program ID: `9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY`
Explorer: https://explorer.solana.com/address/9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY?cluster=devnet
Deploy transaction: `5hMNL1jYnA5842ycJwLK9KHiQQTN4LFrwKR3rdTjfdbVdh5ygAfaHNCMv43g97bg4bW8fp5qU3n8i4pFsq6YiVCU`

All funds sit inside the Market account itself, above its rent
reserve. Payouts are direct lamport moves bounded by the on-chain
accounting fields. Seven instructions: `create_market`, `stake`,
`reveal`, `claim`, `expire`, `claim_refund`, `claim_host`.

Seeded markets, all live on devnet:

| Market | Options | Pool | Deadline (UTC) |
|---|---|---|---|
| Founder names a parcel-delivery startup (revealed in the launch video, fully claimed): [JBBPQors2pmVnhyCF5wbibzyBA8U3TkVbLeDrLYahBU](https://explorer.solana.com/address/JBBPQors2pmVnhyCF5wbibzyBA8U3TkVbLeDrLYahBU?cluster=devnet) | SwiftHaul, QuickCrate, ZipParcel | 1.25 SOL | 10 Dec 2026, 15:00 |
| Band names an album: [5areh2erQjcthfoxR1uuE1W5EotiT7kQiwWmxXxHVFuk](https://explorer.solana.com/address/5areh2erQjcthfoxR1uuE1W5EotiT7kQiwWmxXxHVFuk?cluster=devnet) | Midnight Static, Glass Orchard, Velvet Circuit, Slow Parade | 1.20 SOL | 9 Dec 2026, 13:03 |
| Coffee stall names a new drink: [8coZBB4qCbCGqLa2zJ2UCgAVtobapgz42Ku5ANMZW34E](https://explorer.solana.com/address/8coZBB4qCbCGqLa2zJ2UCgAVtobapgz42Ku5ANMZW34E?cluster=devnet) | Morning Roast, Velvet Bean, Copper Cup | 0 SOL | 10 Dec 2026, 15:00 |

Two earlier markets were created, staked, revealed and fully
claimed as end-to-end proofs on devnet:
[2JUWHz4jfiKMxnyawydPZSgYnowiamqcyYaiwXMmxe8J](https://explorer.solana.com/address/2JUWHz4jfiKMxnyawydPZSgYnowiamqcyYaiwXMmxe8J?cluster=devnet)
and
[3EQ7pWzfF2J9WgSBHo9vzDUv4W55dDjW51JGC1Wp8tCY](https://explorer.solana.com/address/3EQ7pWzfF2J9WgSBHo9vzDUv4W55dDjW51JGC1Wp8tCY?cluster=devnet).

## Program source

The Anchor program lives in [`program/`](program/):

- `program/programs/namestake/src/lib.rs` is the whole program.
- `program/DESIGN.md` is the design note it was built from: account
  layout, the commitment scheme, the payout formula, the rounding
  scheme and every edge case decision.
- `program/idl/namestake.json` is the IDL.
- `program/scripts/test-namestake-litesvm.mjs` is the integration
  suite: 73 checks covering payout math, multi-option splits, the
  remainder rounding scheme, host-cannot-stake, commitment mismatch
  rejection, double claims, no-reveal refunds with the bond split,
  the zero-backer winner, and the deadline boundary. All 73 pass.

To run the tests you need the sbpf-v1 build of the program, because
LiteSVM ships an older SVM than the current deploy target:

    cd program
    anchor build
    cargo build-sbf --arch v1
    mkdir -p target/deploy-v1
    cp target/sbpfv1-solana-solana/release/namestake.so target/deploy-v1/
    anchor build
    cd scripts
    npm install
    node test-namestake-litesvm.mjs

The second `anchor build` matters: the v1 build overwrites
`target/deploy/`, and the second build restores the current deploy
artifact there. The suite asserts payouts on the market account
balance, exact to the lamport.

## This site

The site at the root of this repo is a static page with no build
step. Reads are plain devnet RPC, no wallet needed. Writes go
through a connected Phantom or Solflare wallet set to Devnet. To
run it locally, serve the folder:

    python3 -m http.server 8000

## Honest notes

NameStake was designed and built from scratch during the Solana
Foundation Perps and Prediction Markets Hackathon window, 5 to 8
December 2026, by one person. No earlier project code was reused.
It runs on devnet only. Devnet SOL has no real value, and nothing
here is a live money product yet.
