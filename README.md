# NameStake

**Post your shortlist. The crowd bets on what you'll pick.**

NameStake is a prediction market whose subject is a *decision*. A host
who is about to name something — a founder naming a product, a band
naming an album, parents naming a baby — posts their real shortlist of
2–8 names. Their audience stakes SOL on which name the host will
actually pick. At the reveal, backers of the chosen name split everyone
else's stakes, and the host earns a small cut.

The crowd is not pricing an external fact; it is pricing a person's
taste. The host gets a paid, skin-in-the-game focus group as the
by-product, with the whole poll — shortlist, stakes, reveal — recorded
on-chain as the receipt.

## How it works

- **Create.** The host posts the shortlist, a reveal deadline, a fee
  (up to 10%, charged *only* on the losers' pool), and a SOL bond.
  The shortlist is hash-committed on-chain at creation and verified
  against the displayed labels, so it cannot be changed afterwards.
- **Stake.** Anyone except the host stakes SOL on one or more names.
  A wallet may back several options.
- **Reveal.** The host picks one name from the committed shortlist, on
  or before the deadline. The fee is fixed at reveal.
- **Claim.** Backers of the chosen name get their stake back in full
  plus a pro-rata share of the net losers' pool. Per-claim shares are
  floored, and the final claim takes the exact remainder, so payouts
  always total the pool minus the fee, to the lamport.
- **No reveal?** After the deadline, every staker reclaims all stakes
  in full *plus* a pro-rata share of the host's forfeited bond.
- **Zero-backer winner.** If the host picks a name nobody backed, the
  fee is zero and every staker claims a full refund instead.

## On-chain

- Program (Solana devnet):
  `9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY`
- All funds sit in the Market PDA itself, above its rent reserve;
  payouts are direct lamport moves bounded by on-chain accounting.
- 7 instructions: `create_market`, `stake`, `reveal`, `claim`,
  `expire`, `claim_refund`, `claim_host`.
- The Anchor program and its LiteSVM integration suite (73/73 checks:
  payout math, remainder rounding, host-cannot-stake, commitment
  mismatch, double-claim/refund, no-reveal bond split, zero-backer
  winner, deadline boundary) live in the hackathon workspace.

## This site

Static site, no build step. Reads are plain devnet RPC (no wallet
needed); writes go through a connected Phantom/Solflare wallet
(switch it to Devnet). Open `index.html` or serve the folder:

    python3 -m http.server 8000

Built from zero during the Solana Foundation Perps & Prediction
Markets Hackathon (submission deadline 9 Dec 2026). Devnet only —
stakes on this deployment are devnet SOL with no real value.
